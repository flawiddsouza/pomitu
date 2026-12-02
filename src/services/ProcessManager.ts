import crossSpawn from 'cross-spawn'
import { execFileSync, spawn as nodeSpawn } from 'node:child_process'
import { parse } from 'shell-quote'
import * as fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
    getProcessLogOutFilePath,
    getProcessLogErrorFilePath,
    pidIsRunning,
    getFileNameFriendlyName,
} from '../helpers.js'
import { PidManager, type PidFile } from './PidManager.js'
import { LogManager } from './LogManager.js'
import { getAppEnvironment } from './Environment.js'
import type { AppConfig, Config } from './ConfigManager.js'

export interface ProcessInfo {
    name: string
    pid: number
    isRunning: boolean
}

export interface StartOptions {
    clearLogs?: boolean
}

// src/services and dist/services are both two levels below the package root.
// scripts/build-launcher.ts lists the platforms it is built for.
const launcherPath = fileURLToPath(new URL(
    `../../dist/launcher/${process.platform}-${process.arch}/pomitu-runner${process.platform === 'win32' ? '.exe' : ''}`,
    import.meta.url,
))

// cross-spawn's parsing step, which its types leave out. On Windows it resolves the
// command on the given PATH, and wraps .cmd and .bat files in cmd.exe with escaping.
interface ParsedCommand {
    command: string
    args: string[]
    file?: string
    options: { windowsVerbatimArguments?: boolean }
}
const parseCommand = (crossSpawn as unknown as {
    _parse(command: string, args: string[], options: object): ParsedCommand
})._parse

function prepareLauncher(): void {
    if (!fs.existsSync(launcherPath)) {
        throw new Error(`pomitu has no launcher for ${process.platform}-${process.arch}, expected at ${launcherPath}`)
    }
    // npm packs files without their execute permission when it runs on Windows
    if (process.platform !== 'win32' && (fs.statSync(launcherPath).mode & 0o111) === 0) {
        try {
            fs.chmodSync(launcherPath, 0o755)
        } catch (error: unknown) {
            throw new Error(`the launcher isn't executable and pomitu can't change that (${(error as Error).message}). Run: chmod +x "${launcherPath}"`)
        }
    }
}

function killProcess(pid: number): Promise<void> {
    return new Promise((resolve, reject) => {
        if (process.platform === 'win32') {
            const killer = nodeSpawn('taskkill', ['/F', '/T', '/PID', String(pid)])
            killer.on('close', (code) => code === 0 ? resolve() : reject(new Error(`taskkill exited with ${code}`)))
            killer.on('error', reject)
        } else {
            try {
                // The launcher's logger leads a process group that the app is in
                process.kill(-pid)
                resolve()
            } catch (err) {
                reject(err)
            }
        }
    })
}

export class ProcessManager {
    private pidManager = new PidManager()
    private logManager = new LogManager()

    // Starts the app in the background, where it keeps running after pomitu exits.
    // Returns its pid.
    async startApp(app: AppConfig, options: StartOptions = {}): Promise<number> {
        if (this.getRunningPid(app.name) !== null) {
            throw new Error(`${app.name} is already running`)
        }

        if (!fs.existsSync(app.cwd)) {
            throw new Error(`Directory ${app.cwd} does not exist`)
        }

        const run = parse(app.run) as string[]
        if (!run.length) {
            throw new Error(`Invalid run command for ${app.name}: ${app.run}`)
        }

        const fileNameFriendAppName = getFileNameFriendlyName(app.name)

        if (options.clearLogs) {
            this.logManager.clearAppLogs(fileNameFriendAppName)
        }

        return this.spawnProcess(app, run)
    }

    // Stops the app if running, then starts it. Returns its new pid.
    async restartApp(app: AppConfig): Promise<number> {
        if (await this.stopApp(app.name)) {
            // Give the stopped app a moment to release ports and files
            await new Promise(resolve => setTimeout(resolve, 500))
        }
        return this.startApp(app)
    }

    // Returns whether a running app was stopped
    async stopApp(name: string): Promise<boolean> {
        const fileNameFriendlyName = getFileNameFriendlyName(name)
        const pid = this.getRunningPid(name)

        if (pid === null) {
            this.pidManager.removePid(fileNameFriendlyName)
            return false
        }

        // On Windows the kill ends the logger before it can say why the app exited.
        // On Linux and macOS the logger still writes how the app exited, after this.
        try {
            this.logManager.writeEvent(fileNameFriendlyName, 'stopping')
        } catch {
            // A log line pomitu can't write is no reason to keep the app running
        }
        await killProcess(pid)
        this.pidManager.removePid(fileNameFriendlyName)
        return true
    }

    // Stops running apps that are not in the config. Returns their names.
    // One app failing to stop doesn't keep the others running.
    async stopAppsNotIn(config: Config): Promise<string[]> {
        const configNames = new Set(config.apps.map(app => getFileNameFriendlyName(app.name)))
        const stoppedApps: string[] = []
        const failures: string[] = []
        for (const proc of this.listRunningProcesses()) {
            if (!proc.isRunning || configNames.has(proc.name)) continue
            try {
                if (await this.stopApp(proc.name)) {
                    stoppedApps.push(proc.name)
                }
            } catch (error: unknown) {
                failures.push(`${proc.name} (${(error as Error).message})`)
            }
        }
        if (failures.length > 0) {
            const stopped = stoppedApps.length > 0 ? `. Stopped: ${stoppedApps.join(', ')}` : ''
            throw new Error(`Could not stop apps no longer in the config: ${failures.join(', ')}${stopped}`)
        }
        return stoppedApps
    }

    getRunningPid(name: string): number | null {
        const [info] = this.checkPidFiles([getFileNameFriendlyName(name)])
        return info?.isRunning ? info.pid : null
    }

    listRunningProcesses(): ProcessInfo[] {
        return this.checkPidFiles(this.pidManager.getAllPidFiles().map(pidFile => pidFile.replace('.pid', '')))
    }

    // An app runs while its logger holds its pid file. Its pid alone can't tell,
    // since the OS gives a pid to a new process once the old one is gone.
    private checkPidFiles(appNames: string[]): ProcessInfo[] {
        const files = appNames
            .map(name => ({ name, file: this.pidManager.getPid(name) }))
            .filter((entry): entry is { name: string, file: PidFile } => entry.file !== null)
        const locked = files.filter(entry => entry.file.locked)
        const held = this.pidFilesHeld(locked.map(entry => this.pidManager.getPidFilePath(entry.name)))
        const heldByName = new Map(locked.map((entry, i) => [entry.name, held[i]]))
        return files.map(({ name, file }) => ({
            name,
            pid: file.pid,
            // A pid file from a pomitu version before the lock can only be checked
            // by its pid, which may belong to another process by now
            isRunning: file.locked ? heldByName.get(name) === true : pidIsRunning(file.pid),
        }))
    }

    private pidFilesHeld(paths: string[]): boolean[] {
        if (paths.length === 0) {
            return []
        }
        if (process.platform === 'win32') {
            // The logger lets others only read its pid file, see launcher/process_windows.go
            return paths.map(path => {
                try {
                    fs.closeSync(fs.openSync(path, 'r+'))
                    return false
                } catch (error: unknown) {
                    return (error as NodeJS.ErrnoException).code === 'EBUSY'
                }
            })
        }
        // Node can't test a flock lock
        prepareLauncher()
        const output = execFileSync(launcherPath, ['--held', ...paths], { encoding: 'utf-8' })
        return output.split('\n').slice(0, paths.length).map(line => line === '1')
    }

    private async spawnProcess(app: AppConfig, command: string[]): Promise<number> {
        const fileNameFriendAppName = getFileNameFriendlyName(app.name)
        const env = await getAppEnvironment(app)
        const stdoutPath = getProcessLogOutFilePath(fileNameFriendAppName)
        const stderrPath = getProcessLogErrorFilePath(fileNameFriendAppName)

        // The launcher looks the program up itself on Linux and macOS
        let program = { file: command[0], args: command, verbatim: false }
        if (process.platform === 'win32') {
            const parsed = parseCommand(command[0], command.slice(1), { cwd: app.cwd, env })
            const verbatim = parsed.options.windowsVerbatimArguments === true
            program = {
                // cmd.exe when the command needs it, otherwise the resolved program
                file: verbatim ? parsed.command : (parsed.file ?? parsed.command),
                args: [parsed.command, ...parsed.args],
                verbatim,
            }
        }
        return this.launch(app, {
            ...program,
            cwd: app.cwd,
            env: Object.entries(env).map(([name, value]) => `${name}=${value}`),
            stdout: stdoutPath,
            stderr: stderrPath,
            pidFile: this.pidManager.getPidFilePath(fileNameFriendAppName),
        })
    }

    // The launcher starts the app under a logger that puts the time on each log
    // line, and reports the logger's pid. It is needed on Windows anyway, since Node
    // can't start a process there that both outlives it and has a hidden console.
    private launch(app: AppConfig, request: object): Promise<number> {
        try {
            prepareLauncher()
        } catch (error: unknown) {
            return Promise.reject(new Error(`Error starting ${app.name}: ${(error as Error).message}`))
        }
        return new Promise((resolve, reject) => {
            const launcher = nodeSpawn(launcherPath, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
            let output = ''
            let errorOutput = ''
            launcher.stdout.on('data', (data) => output += data)
            launcher.stderr.on('data', (data) => errorOutput += data)
            launcher.on('error', (error) => reject(new Error(`Error starting ${app.name}: could not run ${launcherPath}: ${error.message}`)))
            launcher.on('close', (code) => {
                const pid = Number(output)
                if (code === 0 && Number.isInteger(pid) && pid > 0) {
                    resolve(pid)
                } else {
                    reject(new Error(`Error starting ${app.name}: ${errorOutput.trim() || `launcher exited with ${code}`}`))
                }
            })
            // If the launcher dies before reading the request, 'close' reports it
            launcher.stdin.on('error', () => {})
            launcher.stdin.end(JSON.stringify(request))
        })
    }
}

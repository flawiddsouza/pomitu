import * as fs from 'node:fs'
import { getPomituPidsDirectory } from '../helpers.js'
import * as path from 'node:path'

export interface PidFile {
    pid: number
    // Whether the logger that wrote it holds a lock on it while it runs. Pid files
    // from pomitu versions before the lock hold only the pid.
    locked: boolean
}

// The launcher's logger writes each app's pid file, see launcher/main.go
export class PidManager {
    private pidsDirectory: string

    constructor() {
        this.pidsDirectory = getPomituPidsDirectory()
    }

    getPid(appName: string): PidFile | null {
        let content: string
        try {
            content = fs.readFileSync(this.getPidFilePath(appName), 'utf-8')
        } catch {
            return null
        }
        // Empty while a logger is still writing it
        const match = /^(\d+)( locked)?\s*$/.exec(content)
        return match ? { pid: Number(match[1]), locked: match[2] !== undefined } : null
    }

    // Leaves the file when it can't be removed, such as on Windows while a stopped
    // logger is still exiting. Nothing holds it after that, so it reads as stopped.
    removePid(appName: string): void {
        try {
            fs.rmSync(this.getPidFilePath(appName), { force: true })
        } catch {
            // See above
        }
    }

    getAllPidFiles(): string[] {
        if (!fs.existsSync(this.pidsDirectory)) {
            return []
        }

        return fs.readdirSync(this.pidsDirectory).filter(file => file.endsWith('.pid'))
    }

    getPidFilePath(appName: string): string {
        return path.join(this.pidsDirectory, `${appName}.pid`)
    }
}

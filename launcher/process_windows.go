package main

import (
	"os"
	"strings"
	"syscall"
)

const (
	createNoWindow         = 0x08000000
	createBreakawayFromJob = 0x01000000
)

// Ways to start the logger, in order of preference. The first leaves any job
// pomitu runs in, so that whatever closes that job can't take the app down with
// it. A job that doesn't allow leaving it refuses that start, so the second stays
// in it.
func loggerAttrs() []*syscall.SysProcAttr {
	return []*syscall.SysProcAttr{
		{CreationFlags: createNoWindow | createBreakawayFromJob},
		{CreationFlags: createNoWindow},
	}
}

// The app shares the logger's hidden console and its job
func appAttrs(req request) *syscall.SysProcAttr {
	attrs := &syscall.SysProcAttr{}
	if req.Verbatim {
		attrs.CmdLine = strings.Join(req.Args, " ")
	}
	return attrs
}

// pomitu resolves the program on Windows already
func resolveProgram(req request) (string, error) {
	return req.File, nil
}

// taskkill /F ends the logger without a signal, so nothing to do
func keepRunningOnStop() {}

const errorSharingViolation syscall.Errno = 32

// Windows' lock is the share mode: others may read the file but not open it for
// writing or delete it while the logger has it open. Node checks a pid file by
// opening it for writing, since starting this program to check takes too long
// for a TUI that checks every second.
func lockPidFile(path string) (*os.File, error) {
	name, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	var handle syscall.Handle
	err = retryLock(func() (bool, error) {
		var err error
		handle, err = syscall.CreateFile(name, syscall.GENERIC_WRITE, syscall.FILE_SHARE_READ, nil,
			syscall.CREATE_ALWAYS, syscall.FILE_ATTRIBUTE_NORMAL, 0)
		return err == errorSharingViolation, err
	})
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(handle), path), nil
}

func pidFileIsHeld(path string) bool {
	name, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return false
	}
	handle, err := syscall.CreateFile(name, syscall.GENERIC_WRITE,
		syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE|syscall.FILE_SHARE_DELETE, nil,
		syscall.OPEN_EXISTING, syscall.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		return err == errorSharingViolation
	}
	syscall.CloseHandle(handle)
	return false
}

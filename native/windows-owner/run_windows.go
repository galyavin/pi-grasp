//go:build windows && amd64

package main

import (
	"io"
	"os"
	"runtime"
	"sort"
	"strings"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"
)

var openJob = kernel.NewProc("OpenJobObjectW")
var queryJob = kernel.NewProc("QueryInformationJobObject")
var terminateJob = kernel.NewProc("TerminateJobObject")
var resumeThread = kernel.NewProc("ResumeThread")
var initAttributes = kernel.NewProc("InitializeProcThreadAttributeList")
var updateAttributes = kernel.NewProc("UpdateProcThreadAttribute")
var deleteAttributes = kernel.NewProc("DeleteProcThreadAttributeList")

type jobAccounting struct {
	UserTime, KernelTime, PeriodUserTime, PeriodKernelTime           int64
	PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses uint32
}
type startupEx struct {
	syscall.StartupInfo
	Attributes uintptr
}

func duplicate(f *os.File) (syscall.Handle, error) {
	current, _ := syscall.GetCurrentProcess()
	var h syscall.Handle
	e := syscall.DuplicateHandle(current, syscall.Handle(f.Fd()), current, &h, 0, true, syscall.DUPLICATE_SAME_ACCESS)
	return h, e
}
func windowsCommand(r runRequest) ([]uint16, []uint16, error) {
	parts := make([]string, 0, len(r.Args)+1)
	for _, v := range append([]string{r.Executable}, r.Args...) {
		parts = append(parts, syscall.EscapeArg(v))
	}
	cmd, e := syscall.UTF16FromString(strings.Join(parts, " "))
	if e != nil || len(cmd) > 32767 {
		return nil, nil, fail("INVALID_REQUEST")
	}
	keys := make([]string, 0, len(r.Env))
	for k := range r.Env {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return strings.ToUpper(keys[i]) < strings.ToUpper(keys[j]) })
	var env strings.Builder
	for _, k := range keys {
		env.WriteString(k)
		env.WriteByte('=')
		env.WriteString(r.Env[k])
		env.WriteByte(0)
	}
	env.WriteByte(0)
	if len(keys) == 0 {
		env.WriteByte(0)
	}
	block := utf16.Encode([]rune(env.String()))
	return cmd, block, nil
}

// Only the native owner can emit protocol messages. Child stderr never
// inherits the protocol fd; stdout is relayed without decoding or framing.
func runOwned(r runRequest, input []byte, control *runControls, stdout, stderr *os.File) (resultCode int, resultError error) {
	if err := attachHelper(r.JobID); err != nil {
		return 1, err
	}
	name, _ := syscall.UTF16PtrFromString(`Local\PiGrasp-work-` + r.JobID)
	// The workload never inherits a handle to its Job.
	j, _, _ := openJob.Call(0x1f003f, 0, uintptr(unsafe.Pointer(name)))
	if j == 0 {
		return 1, fail("RUN_START")
	}
	job := syscall.Handle(j)
	defer syscall.CloseHandle(job)
	reporter := &runReporter{w: stderr}
	processCreated := false
	defer func() {
		if !processCreated {
			// Setup failures/cancellation before creation still observe this
			// exact empty Job. Later-registered defers have closed all setup
			// pipes/handles; no relay goroutines or child ever owned them.
			observeSettlement(jobOps(job, 0), nil, reporter.diagnostic, 20*time.Millisecond, true)
			if resultError != nil {
				reporter.diagnostic(resultError)
			}
			resultError = reporter.settled(nil)
		}
	}()
	select {
	case e := <-control.cancel:
		return 1, e
	default:
	}
	cmd, env, e := windowsCommand(r)
	if e != nil {
		return 1, e
	}
	read, write, e := os.Pipe()
	if e != nil {
		return 1, fail("RUN_START")
	}
	defer read.Close()
	defer write.Close()
	outRead, outWrite, e := os.Pipe()
	if e != nil {
		return 1, fail("RUN_START")
	}
	defer outRead.Close()
	defer outWrite.Close()
	errRead, errWrite, e := os.Pipe()
	if e != nil {
		return 1, fail("RUN_START")
	}
	defer errRead.Close()
	defer errWrite.Close()
	files := []*os.File{read, outWrite, errWrite}
	handles := make([]syscall.Handle, 0, 3)
	for _, f := range files {
		h, e := duplicate(f)
		if e != nil {
			for _, h := range handles {
				syscall.CloseHandle(h)
			}
			return 1, fail("RUN_START")
		}
		handles = append(handles, h)
	}
	defer func() {
		for _, h := range handles {
			syscall.CloseHandle(h)
		}
	}()
	var size uintptr
	initAttributes.Call(0, 2, 0, uintptr(unsafe.Pointer(&size)))
	if size == 0 || size > 65536 {
		return 1, fail("RUN_START")
	}
	attributes := make([]byte, size)
	ptr := uintptr(unsafe.Pointer(&attributes[0]))
	ok, _, _ := initAttributes.Call(ptr, 2, 0, uintptr(unsafe.Pointer(&size)))
	if ok == 0 {
		return 1, fail("RUN_START")
	}
	jobs := []syscall.Handle{job}
	defer func() {
		deleteAttributes.Call(ptr)
		runtime.KeepAlive(attributes)
		runtime.KeepAlive(handles)
		runtime.KeepAlive(jobs)
	}()
	ok, _, _ = updateAttributes.Call(ptr, 0, 0x20002, uintptr(unsafe.Pointer(&handles[0])), uintptr(len(handles))*unsafe.Sizeof(handles[0]), 0, 0) // HANDLE_LIST
	if ok == 0 {
		return 1, fail("RUN_START")
	}
	// Windows 10+: assignment during CreateProcess removes the otherwise
	// unowned crash window between suspended creation and explicit assignment.
	// The primary thread stays suspended until creation/assignment succeeds.
	// Unsupported/nested-job policy failures stop here; no legacy fallback.
	ok, _, _ = updateAttributes.Call(ptr, 0, 0x2000d, uintptr(unsafe.Pointer(&jobs[0])), unsafe.Sizeof(jobs[0]), 0, 0) // PROC_THREAD_ATTRIBUTE_JOB_LIST
	if ok == 0 {
		return 1, fail("RUN_START")
	}
	si := startupEx{StartupInfo: syscall.StartupInfo{Cb: uint32(unsafe.Sizeof(startupEx{})), Flags: syscall.STARTF_USESTDHANDLES, StdInput: handles[0], StdOutput: handles[1], StdErr: handles[2]}, Attributes: ptr}
	exe, _ := syscall.UTF16PtrFromString(r.Executable)
	cwd, _ := syscall.UTF16PtrFromString(r.Cwd)
	var pi syscall.ProcessInformation
	// CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT
	e = syscall.CreateProcess(exe, &cmd[0], nil, nil, true, 0x4|0x400|0x80000|0x08000000, &env[0], cwd, &si.StartupInfo, &pi)
	runtime.KeepAlive(attributes)
	runtime.KeepAlive(handles)
	runtime.KeepAlive(jobs)
	if e != nil {
		return 1, fail("RUN_START")
	}
	processCreated = true
	defer syscall.CloseHandle(pi.Process)
	defer syscall.CloseHandle(pi.Thread)
	// All helper-side copies of child handles must close before pipe joining.
	read.Close()
	outWrite.Close()
	errWrite.Close()
	for i, h := range handles {
		syscall.CloseHandle(h)
		handles[i] = 0
	}
	var startErr error
	outputDone := make(chan error, 2)
	go func() {
		_, e := io.Copy(stdout, outRead)
		outRead.Close()
		if e != nil {
			control.stop(fail("RUN_SETTLEMENT"))
		}
		outputDone <- e
	}()
	go func() {
		e := reporter.relayStderr(errRead)
		errRead.Close()
		if e != nil {
			control.stop(fail("RUN_SETTLEMENT"))
		}
		outputDone <- e
	}()
	inputDone := make(chan struct{})
	go func() { defer close(inputDone); writeInputs(write, input, control) }()
	if startErr == nil {
		resumed, _, _ := resumeThread.Call(uintptr(pi.Thread))
		if resumed == 0xffffffff {
			startErr = fail("RUN_START")
		}
	}
	code, e := observeSettlement(jobOps(job, pi.Process), control.cancel, reporter.diagnostic, 20*time.Millisecond, startErr != nil)
	// observeSettlement only returns after native zero and leader-code evidence;
	// it never closes custody to manufacture completion on an unknown error.
	control.stop(nil)
	write.Close()
	<-inputDone
	for range 2 {
		if pipeErr := <-outputDone; pipeErr != nil {
			e = fail("RUN_SETTLEMENT")
		}
	}
	if startErr != nil {
		e = startErr
	}
	if e != nil {
		reporter.diagnostic(e)
	}
	if ackErr := reporter.settled(code); ackErr != nil {
		return 1, fail("RUN_SETTLEMENT")
	}
	if code == nil {
		return 1, nil
	}
	return *code, nil
}

func jobOps(job, leader syscall.Handle) settlementOps {
	ops := settlementOps{
		active: func() (uint32, error) {
			var info jobAccounting
			ok, _, _ := queryJob.Call(uintptr(job), 1, uintptr(unsafe.Pointer(&info)), unsafe.Sizeof(info), 0)
			if ok == 0 {
				return 0, fail("RUN_SETTLEMENT")
			}
			return info.ActiveProcesses, nil
		},
		terminate: func() error {
			ok, _, _ := terminateJob.Call(uintptr(job), 1)
			if ok == 0 {
				return fail("RUN_SETTLEMENT")
			}
			return nil
		},
	}
	if leader != 0 {
		ops.leaderExited = func() (bool, error) {
			w, e := syscall.WaitForSingleObject(leader, 0)
			if e != nil || (w != 0 && w != syscall.WAIT_TIMEOUT) {
				return false, fail("RUN_SETTLEMENT")
			}
			return w == 0, nil
		}
		ops.exitCode = func() (*int, error) {
			w, e := syscall.WaitForSingleObject(leader, 0)
			if e != nil || w != 0 {
				return nil, fail("RUN_SETTLEMENT")
			}
			var code uint32
			if syscall.GetExitCodeProcess(leader, &code) != nil {
				return nil, fail("RUN_SETTLEMENT")
			}
			v := int(code)
			return &v, nil
		}
	}
	return ops
}

var assignJob = kernel.NewProc("AssignProcessToJobObject")

func attachHelper(id string) error {
	name, _ := syscall.UTF16PtrFromString(`Local\PiGrasp-helper-` + id)
	j, _, _ := openJob.Call(0x1, 0, uintptr(unsafe.Pointer(name)))
	if j == 0 {
		return fail("RUN_START")
	}
	// Close this temporary handle before launching anything. The Pi process
	// keeps the sole handle, so its death kills even an unresponsive helper.
	defer syscall.CloseHandle(syscall.Handle(j))
	current, _ := syscall.GetCurrentProcess()
	ok, _, _ := assignJob.Call(j, uintptr(current))
	if ok == 0 {
		return fail("RUN_START")
	}
	return nil
}

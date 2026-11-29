package main

import (
	"crypto/rand"
	"fmt"
	"path/filepath"
	"syscall"
	"unsafe"
)

var advapi = syscall.NewLazyDLL("advapi32.dll")
var convertSD = advapi.NewProc("ConvertStringSecurityDescriptorToSecurityDescriptorW")
var localFree = kernel.NewProc("LocalFree")
var createDirectory = kernel.NewProc("CreateDirectoryW")
var knownFolder = syscall.NewLazyDLL("shell32.dll").NewProc("SHGetKnownFolderPath")
var coFree = syscall.NewLazyDLL("ole32.dll").NewProc("CoTaskMemFree")
var localAppDataID = syscall.GUID{0xf1b32785, 0x6fba, 0x4fcf, [8]byte{0x9d, 0x55, 0x7b, 0x8e, 0x7f, 0x15, 0x70, 0x91}}

func newJobID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	b[6] = b[6]&15 | 64
	b[8] = b[8]&63 | 128
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:]), nil
}

func privateBootstrapTemp() (string, error) {
	current, e := syscall.GetCurrentProcess()
	if e != nil {
		return "", e
	}
	var token syscall.Token
	if e = syscall.OpenProcessToken(current, syscall.TOKEN_QUERY, &token); e != nil {
		return "", e
	}
	defer token.Close()
	user, e := token.GetTokenUser()
	if e != nil {
		return "", e
	}
	sid, e := user.User.Sid.String()
	if e != nil {
		return "", e
	}
	sddl, _ := syscall.UTF16PtrFromString("O:" + sid + "D:P(A;OICI;FA;;;" + sid + ")")
	var sd uintptr
	ok, _, _ := convertSD.Call(uintptr(unsafe.Pointer(sddl)), 1, uintptr(unsafe.Pointer(&sd)), 0)
	if ok == 0 {
		return "", fail("RUN_START")
	}
	defer localFree.Call(sd)
	var folder *uint16
	hr, _, _ := knownFolder.Call(uintptr(unsafe.Pointer(&localAppDataID)), 0, 0, uintptr(unsafe.Pointer(&folder)))
	if int32(hr) < 0 || folder == nil {
		return "", fail("RUN_START")
	}
	defer coFree.Call(uintptr(unsafe.Pointer(folder)))
	units := make([]uint16, 0, 256)
	for i := 0; i < 32768; i++ {
		c := *(*uint16)(unsafe.Add(unsafe.Pointer(folder), uintptr(i)*2))
		if c == 0 {
			break
		}
		units = append(units, c)
	}
	if len(units) == 32768 || len(units) == 0 {
		return "", fail("RUN_START")
	}
	id, e := newJobID()
	if e != nil {
		return "", e
	}
	// Known native account path, never caller TEMP/cwd/project. Protected DACL,
	// owner-only inheritable children, unique non-reused name and exclusive create.
	dir := filepath.Join(syscall.UTF16ToString(units), "pi-grasp-scratch-"+id)
	wide, _ := syscall.UTF16PtrFromString(dir)
	sa := syscall.SecurityAttributes{Length: uint32(unsafe.Sizeof(syscall.SecurityAttributes{})), SecurityDescriptor: sd}
	ok, _, _ = createDirectory.Call(uintptr(unsafe.Pointer(wide)), uintptr(unsafe.Pointer(&sa)))
	if ok == 0 {
		return "", fail("RUN_START")
	}
	return dir, nil
}

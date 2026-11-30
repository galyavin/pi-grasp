#include <errno.h>
#include <string.h>
#include <node_api.h>

#ifdef _WIN32
#include <uv.h>
#include <windows.h>
#include "windows-jobs.h"
#else
#include <sys/file.h>
#endif

// POSIX locks the whole file with flock; Windows locks the byte range [0, 0xffff0000).
static int apply_lock(int fd, int mode) {
#ifdef _WIN32
    HANDLE file = (HANDLE)uv_get_osfhandle(fd);
    if (file == INVALID_HANDLE_VALUE) return EBADF;
    OVERLAPPED offset = {0};
    const DWORD length = 0xffff0000;
    if (mode == 2) {
        if (UnlockFileEx(file, 0, length, 0, &offset) || GetLastError() == ERROR_NOT_LOCKED) return 0;
    } else {
        DWORD flags = LOCKFILE_FAIL_IMMEDIATELY;
        if (mode == 1) flags |= LOCKFILE_EXCLUSIVE_LOCK;
        if (LockFileEx(file, flags, 0, length, 0, &offset)) return 0;
    }
    return GetLastError() == ERROR_LOCK_VIOLATION ? EAGAIN : EIO;
#else
    const int operation = mode == 2 ? LOCK_UN : (mode == 0 ? LOCK_SH : LOCK_EX) | LOCK_NB;
    int result;
    do { result = flock(fd, operation); } while (result == -1 && errno == EINTR);
    return result == 0 ? 0 : errno;
#endif
}

static napi_value flock_sync(napi_env env, napi_callback_info info) {
    napi_value args[2], result;
    size_t argc = 2;
    int32_t fd;
    char flag[5];
    size_t length;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 2 ||
        napi_get_value_int32(env, args[0], &fd) != napi_ok || fd < 0 ||
        napi_get_value_string_utf8(env, args[1], flag, sizeof(flag), &length) != napi_ok) {
        napi_throw_type_error(env, NULL, "Expected a file descriptor and a lock mode");
        return NULL;
    }
    int mode;
    if (length == 4 && strcmp(flag, "shnb") == 0) mode = 0;
    else if (length == 4 && strcmp(flag, "exnb") == 0) mode = 1;
    else if (length == 2 && strcmp(flag, "un") == 0) mode = 2;
    else {
        napi_throw_type_error(env, NULL, "Invalid lock mode");
        return NULL;
    }
    const int error = apply_lock(fd, mode);
    if (error) {
        napi_throw_error(env, error == EAGAIN || error == EWOULDBLOCK ? "EAGAIN" : "ERR_FILE_LOCK", strerror(error));
        return NULL;
    }
    if (napi_get_undefined(env, &result) != napi_ok) return NULL;
    return result;
}

NAPI_MODULE_INIT() {
    napi_value lock;
    if (napi_create_function(env, "flockSync", NAPI_AUTO_LENGTH, flock_sync, NULL, &lock) != napi_ok ||
        napi_set_named_property(env, exports, "flockSync", lock) != napi_ok) return NULL;
#ifdef _WIN32
    if (export_job_functions(env, exports) != napi_ok) return NULL;
#endif
    return exports;
}

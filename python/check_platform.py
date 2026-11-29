"""Preflight the pinned wheel set before creating or changing a virtualenv."""
import ctypes
import json
import os
import platform
import sys
import sysconfig


def platform_error():
    if sys.maxsize <= 2**32 or sysconfig.get_config_var("Py_GIL_DISABLED"):
        return "PDF/OCR requires standard 64-bit CPython (not a free-threaded build)."
    if platform.python_implementation() != "CPython" or not (3, 12) <= sys.version_info[:2] <= (3, 14):
        return "PDF/OCR requires CPython 3.12–3.14 with venv support."
    machine = platform.machine().lower()
    system = platform.system()
    if system == "Darwin":
        if machine != "arm64" or int(platform.mac_ver()[0].split(".")[0]) < 14:
            return "The pinned PDF/OCR wheels require macOS 14+ on Apple Silicon; Intel Mac is unsupported."
    elif system == "Linux":
        libc, version = platform.libc_ver()
        if machine not in ("x86_64", "aarch64") or libc != "glibc" or tuple(map(int, version.split(".")[:2])) < (2, 28):
            return "PDF/OCR requires Linux x86-64/ARM64 with glibc 2.28+ (not musl/Alpine)."
    elif system == "Windows":
        if machine not in ("amd64", "x86_64"):
            return "The complete pinned PDF/OCR wheel set requires Windows x86-64 Python."
    else:
        return "PDF/OCR is supported on macOS Apple Silicon, Linux glibc x86-64/ARM64, and Windows x86-64."
    return None


def linux_library_error():
    if platform.system() != "Linux":
        return None
    missing = []
    for name in ("libGL.so.1", "libgthread-2.0.so.0", "libxcb.so.1"):
        try:
            ctypes.CDLL(name)
        except OSError:
            missing.append(name)
    if missing:
        return (
            f"PDF/OCR needs Linux system libraries ({', '.join(missing)} missing). "
            "On Debian 12, install libgl1, libglib2.0-0 and libxcb1, then rerun setup."
        )
    return None


if __name__ == "__main__":
    error = platform_error() or linux_library_error()
    if error:
        print(error, file=sys.stderr)
        sys.exit(1)
    import venv  # Fail before setup on Python installations without venv.
    print(json.dumps({"executable": os.path.realpath(getattr(sys, "_base_executable", sys.executable))}))

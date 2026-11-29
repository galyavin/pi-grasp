// Included by the Windows lock binding. Job handles stay in the Pi process.
static HANDLE job_arg(napi_env env, napi_callback_info info) {
    napi_value arg;
    size_t argc = 1;
    uint64_t bits;
    bool exact;
    if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1 ||
        napi_get_value_bigint_uint64(env, arg, &bits, &exact) != napi_ok || !exact || bits == 0) {
        napi_throw_type_error(env, NULL, "Expected an owned Job handle");
        return NULL;
    }
    return (HANDLE)(uintptr_t)bits;
}

static napi_value create_job(napi_env env, napi_callback_info info) {
    napi_value arg, result;
    size_t argc = 1, length;
    char16_t name[128];
    if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1 ||
        napi_get_value_string_utf16(env, arg, name, 128, &length) != napi_ok || length == 0 || length >= 127) {
        napi_throw_type_error(env, NULL, "Expected a private Job name");
        return NULL;
    }
    HANDLE job = CreateJobObjectW(NULL, (const wchar_t *)name);
    if (job == NULL || GetLastError() == ERROR_ALREADY_EXISTS) {
        if (job != NULL) CloseHandle(job);
        napi_throw_error(env, NULL, "Unable to create a fresh owned Job");
        return NULL;
    }
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits)) ||
        napi_create_bigint_uint64(env, (uintptr_t)job, &result) != napi_ok) {
        CloseHandle(job);
        napi_throw_error(env, NULL, "Unable to establish Job ownership");
        return NULL;
    }
    return result;
}

static napi_value retire_job(napi_env env, napi_callback_info info) {
    HANDLE job = job_arg(env, info);
    if (job == NULL) return NULL;
    napi_value result;
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting;
    if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &accounting, sizeof(accounting), NULL) ||
        (accounting.ActiveProcesses != 0 && !TerminateJobObject(job, 1))) {
        napi_throw_error(env, NULL, "Unable to observe or terminate the owned Job");
        return NULL;
    }
    if (napi_get_boolean(env, accounting.ActiveProcesses == 0, &result) != napi_ok) return NULL;
    return result;
}

static napi_value close_job(napi_env env, napi_callback_info info) {
    HANDLE job = job_arg(env, info);
    if (job == NULL) return NULL;
    if (!CloseHandle(job)) {
        napi_throw_error(env, NULL, "Unable to close the owned Job handle");
        return NULL;
    }
    napi_value result;
    if (napi_get_undefined(env, &result) != napi_ok) return NULL;
    return result;
}

static napi_status export_job_functions(napi_env env, napi_value exports) {
    const napi_property_descriptor functions[] = {
        { .utf8name = "createJob", .method = create_job },
        { .utf8name = "retireJob", .method = retire_job },
        { .utf8name = "closeJob", .method = close_job },
    };
    return napi_define_properties(env, exports, sizeof(functions) / sizeof(functions[0]), functions);
}

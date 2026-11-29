import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { nativeLocks } from "./native-locks.js";
import { packageRoot } from "./runtime-paths.js";
function bundledPath() {
    return join(packageRoot(), "native", "prebuilds", "pi-grasp-owner-win32-x64.exe");
}
export function bundledNativeHelper() {
    if (process.platform !== "win32" || process.arch !== "x64")
        return undefined;
    const path = bundledPath();
    return existsSync(path) ? path : undefined;
}
export function normalizeWindowsEnvironment(env) {
    const normalized = Object.create(null);
    for (const [key, value] of Object.entries(env)) {
        if (value !== undefined)
            normalized[key.toUpperCase()] = value;
    }
    return normalized;
}
function sameHelper(left, right) {
    if (left === right)
        return true;
    const options = { bigint: true, throwIfNoEntry: false };
    const supplied = statSync(left, options), bundled = statSync(right, options);
    return !!supplied && !!bundled && supplied.ino !== 0n &&
        supplied.dev === bundled.dev && supplied.ino === bundled.ino;
}
export function prepareBundledJobs(helper, jobId) {
    // An explicit SDK helper keeps its ABI. An alias of our executable uses ours.
    const bundled = bundledNativeHelper();
    if (!bundled || !sameHelper(helper, bundled))
        return undefined;
    const { createJob, retireJob, closeJob } = nativeLocks();
    if (!createJob || !retireJob || !closeJob)
        throw new Error("Bundled Windows Job ownership is unavailable");
    const lifetime = createJob(`Local\\PiGrasp-helper-${jobId}`);
    let workload;
    try {
        workload = createJob(`Local\\PiGrasp-work-${jobId}`);
    }
    catch (error) {
        closeJob(lifetime);
        throw error;
    }
    return {
        async settle() {
            // Called after the helper closes. No process can start a new workload
            // in these private Jobs. Keep handles and retry on unknown cleanup.
            while (true) {
                try {
                    if (retireJob(lifetime) && retireJob(workload))
                        break;
                }
                catch { /* Retry the same retained handles. */ }
                await delay(100);
            }
            closeJob(workload);
            closeJob(lifetime);
        },
    };
}

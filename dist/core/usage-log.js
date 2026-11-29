import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
/** The one operator-facing sentence when a record could not be written safely. It names no provider and says nothing about cost. */
export const USAGE_UNAVAILABLE = "usage records are unavailable";
const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
const ours = (stat) => uid === undefined || stat.uid === uid;
// O_NONBLOCK: a FIFO planted at the name must fail the open (ENXIO) or the isFile check, never block this process; no effect on a regular file.
// macOS: O_NOFOLLOW_ANY (0x20000000; Node does not export it) refuses a link in any component, so the open itself cannot pass
// through a directory swapped for a link; path checks alone cannot exclude a swap timed around them. It is EINVAL with O_NOFOLLOW.
export const NOFOLLOW = process.platform === "darwin" ? 0x20000000 : (constants.O_NOFOLLOW ?? 0);
const FLAGS = constants.O_WRONLY | constants.O_APPEND | NOFOLLOW | (constants.O_NONBLOCK ?? 0);
/**
 * The log directory and its parent (the host data folder in a managed layout) must be plain directories we own, and the
 * directory must still resolve to the path fixed when the log was bound. lstat does not follow a link, so a symlinked
 * component fails the walk; the resolved-path comparison catches a swap above the walk.
 */
function checkDirectory(dir, expected) {
    for (const path of [dirname(dir), dir]) {
        const stat = lstatSync(path);
        if (!stat.isDirectory() || !ours(stat))
            throw new Error("usage log directory is not a plain directory we own");
    }
    if (realpathSync(dir) !== expected)
        throw new Error("usage log directory moved");
}
/** Create on first use (O_EXCL, so a link planted at the name is never followed into), else open the existing file; O_NOFOLLOW both times. */
function openLog(file) {
    try {
        return openSync(file, FLAGS | constants.O_CREAT | constants.O_EXCL, 0o600);
    }
    catch (error) {
        if (error.code !== "EEXIST")
            throw error;
        return openSync(file, FLAGS);
    }
}
/**
 * Guards host usage appends against link traversal. Node has no openat, so each append checks the
 * directory chain, opens the resolved path with O_NOFOLLOW_ANY on macOS (else O_NOFOLLOW), requires a regular file we own with a single link, and checks again after the open that
 * the directory is unchanged and the open descriptor is the file now at the path (same dev and ino). Failed guards
 * stop the append before writing. Guard and write failures report usage records as unavailable.
 * Residue: on macOS, nothing beyond files a Task could already write, because the open refuses a link in any component of the resolved path (O_NOFOLLOW_ANY);
 * elsewhere, a directory component swapped for a link and back again, timed around the checks, is not excluded and can let an append reach a regular file at the link's target.
 */
export class UsageLog {
    file;
    onNotice;
    expected;
    healthy = true;
    constructor(file, onNotice) {
        this.file = file;
        this.onNotice = onNotice;
        // Bound once: the resolved directory every later append must still resolve to.
        try {
            mkdirSync(dirname(file), { recursive: true });
            this.expected = realpathSync(dirname(file));
        }
        catch { /* no expected directory: every append fails closed */ }
    }
    append(records) {
        if (records.length === 0)
            return;
        const dir = dirname(this.file);
        let fd;
        try {
            if (this.expected === undefined)
                throw new Error("usage log directory was not bound");
            checkDirectory(dir, this.expected);
            const file = join(this.expected, basename(this.file)); // the resolved path: O_NOFOLLOW_ANY refuses any link in it
            fd = openLog(file);
            const opened = fstatSync(fd);
            // nlink must be 1: a hard link planted at the name would pass the checks above and write into an outside file we own.
            if (!opened.isFile() || !ours(opened) || opened.nlink !== 1)
                throw new Error("usage log is not a lone regular file we own");
            checkDirectory(dir, this.expected);
            const named = lstatSync(file);
            if (named.dev !== opened.dev || named.ino !== opened.ino || named.nlink !== 1)
                throw new Error("usage log changed during open");
            const bytes = Buffer.from(records.map((record) => JSON.stringify(record) + "\n").join(""));
            if (writeSync(fd, bytes) !== bytes.length)
                throw new Error("usage log write was short");
            this.settle(true);
        }
        catch {
            this.settle(false);
        } // host observability must not break research
        finally {
            if (fd !== undefined)
                try {
                    closeSync(fd);
                }
                catch { /* nothing was written through a link */ }
        }
    }
    /** A callback attached after a failure still hears it: transitions alone would leave it silent. */
    replay() { if (!this.healthy)
        try {
            this.onNotice?.(USAGE_UNAVAILABLE);
        }
        catch { /* display only */ } }
    settle(healthy) {
        if (this.healthy === healthy)
            return;
        this.healthy = healthy;
        try {
            this.onNotice?.(healthy ? null : USAGE_UNAVAILABLE);
        }
        catch { /* display only */ }
    }
}
const logs = new Map();
/** One bound log per path; the latest notice callback wins (each Task registration supplies its own). */
export function usageLogFor(file, onNotice) {
    let log = logs.get(file);
    if (!log)
        logs.set(file, log = new UsageLog(file));
    if (onNotice) {
        log.onNotice = onNotice;
        log.replay();
    }
    return log;
}

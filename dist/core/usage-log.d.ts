/** The one operator-facing sentence when a record could not be written safely. It names no provider and says nothing about cost. */
export declare const USAGE_UNAVAILABLE = "usage records are unavailable";
export declare const NOFOLLOW: number;
/**
 * Guards host usage appends against link traversal. Node has no openat, so each append checks the
 * directory chain, opens the resolved path with O_NOFOLLOW_ANY on macOS (else O_NOFOLLOW), requires a regular file we own with a single link, and checks again after the open that
 * the directory is unchanged and the open descriptor is the file now at the path (same dev and ino). Failed guards
 * stop the append before writing. Guard and write failures report usage records as unavailable.
 * Residue: on macOS, nothing beyond files a Task could already write, because the open refuses a link in any component of the resolved path (O_NOFOLLOW_ANY);
 * elsewhere, a directory component swapped for a link and back again, timed around the checks, is not excluded and can let an append reach a regular file at the link's target.
 */
export declare class UsageLog {
    private readonly file;
    onNotice?: ((note: string | null) => void) | undefined;
    private expected;
    private healthy;
    constructor(file: string, onNotice?: ((note: string | null) => void) | undefined);
    append(records: Record<string, unknown>[]): void;
    /** A callback attached after a failure still hears it: transitions alone would leave it silent. */
    replay(): void;
    private settle;
}
/** One bound log per path; the latest notice callback wins (each Task registration supplies its own). */
export declare function usageLogFor(file: string, onNotice?: (note: string | null) => void): UsageLog;

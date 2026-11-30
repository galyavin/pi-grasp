import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { contains } from "./runtime-paths.js";
/** Host-admitted input only. Workers receive the retained copy, never this path. */
export async function openDocumentFile(path, roots, maxBytes) {
    if (!isAbsolute(path))
        throw new Error("local document file must be an absolute path on the Pi host");
    if (!roots.length)
        throw new Error("local document files are not granted by this host");
    const canonical = await realpath(path);
    let admitted = false;
    for (const root of roots) {
        const base = await realpath(root); // Both sides are realpaths, so equal strings are the only empty relation.
        if (canonical !== base && contains(base, canonical)) {
            admitted = true;
            break;
        }
    }
    if (!admitted)
        throw new Error("local document is outside the host's allowed roots");
    const file = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
        const before = await file.stat();
        if (!before.isFile())
            throw new Error("local document must be a regular file");
        if (before.size > maxBytes)
            throw new Error("document source exceeds byte limit");
        const verify = async () => {
            const after = await file.stat(), current = await stat(canonical);
            if (await realpath(path) !== canonical || before.dev !== current.dev || before.ino !== current.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
                throw new Error("local document changed during capture; retry as a new preparation");
        };
        await verify();
        async function* bytes(signal) {
            let position = 0;
            for (;;) {
                signal.throwIfAborted();
                const buffer = Buffer.alloc(65536);
                const result = await file.read(buffer, 0, buffer.length, position);
                if (!result.bytesRead)
                    break;
                position += result.bytesRead;
                yield buffer.subarray(0, result.bytesRead);
            }
            await verify();
        }
        return { file, canonical, size: before.size, bytes };
    }
    catch (error) {
        await file.close();
        throw error;
    }
}

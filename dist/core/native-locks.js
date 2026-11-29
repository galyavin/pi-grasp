import { createRequire } from "node:module";
import { join } from "node:path";
import { packageRoot } from "./runtime-paths.js";
const require = createRequire(import.meta.url);
const { platform, arch } = process;
let binding;
export function nativeLockPath() {
    const musl = platform === "linux" && !process.report.getReport().header.glibcVersionRuntime;
    return join(packageRoot(), "native", "prebuilds", `${platform}-${arch}${musl ? "-musl" : ""}.node`);
}
export function nativeLocks() {
    try {
        return binding ??= require(nativeLockPath());
    }
    catch (cause) {
        throw new Error(`Native file locking is unavailable on ${platform}/${arch}. This installation can still use web research.`, { cause });
    }
}

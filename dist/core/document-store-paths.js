import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { canonicalPath, installationIdentity, packageRoot } from "./runtime-paths.js";
function dataDirectory() {
    if (process.platform === "darwin")
        return join(homedir(), "Library", "Application Support");
    if (process.platform === "win32")
        return process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    const xdg = process.env.XDG_DATA_HOME;
    return xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".local", "share");
}
/** The default retained library for this installation path, in persistent application data. */
export function defaultDocumentStore(root = packageRoot(), data = dataDirectory()) {
    const identity = installationIdentity(root);
    const durable = canonicalPath(resolve(data, "pi-grasp", "research-documents", identity));
    const location = relative(realpathSync(root), durable);
    if (!location || location !== ".." && !location.startsWith(`..${sep}`) && !isAbsolute(location)) {
        throw new Error("Retained document storage must be outside the installed package");
    }
    return durable;
}

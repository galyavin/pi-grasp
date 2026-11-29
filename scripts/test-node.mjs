import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
const files = readdirSync("test").filter(name => name.endsWith(".test.mjs")).sort().map(name => "test/" + name);
const child = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
if (child.error) throw child.error;
process.exitCode = child.status ?? 1;

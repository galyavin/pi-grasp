import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const sdk = process.argv[2];
if (!sdk || process.argv.length > 3) throw new Error("Usage: node scripts/build-native.mjs <unpacked Node 22.19.0 SDK directory>");
const root = resolve(import.meta.dirname, "..");
const headers = join(resolve(sdk), "node-v22.19.0", "include", "node");
const output = join(root, "native", "prebuilds");
const zig = process.env.ZIG || "zig";
const go = process.env.GO || "go";
mkdirSync(output, { recursive: true });
const flags = ["-std=c11", "-O2", "-DNAPI_VERSION=8", "-fvisibility=hidden", "-I", headers, join(root, "native", "locks.c")];
function run(executable, args, options) {
	const result = spawnSync(executable, args, { stdio: "inherit", ...options });
	if (result.error || result.status !== 0) throw result.error ?? new Error(`${executable} exited ${result.status}`);
}
for (const [arch, apple, gnu] of [["arm64", "arm64", "aarch64"], ["x64", "x86_64", "x86_64"]]) {
	run("xcrun", ["clang", ...flags, "-arch", apple, "-mmacosx-version-min=12", "-bundle", "-Wl,-undefined,dynamic_lookup", "-o", join(output, `darwin-${arch}.node`)]);
	run(zig, ["cc", "-target", `${gnu}-linux-gnu.2.28`, ...flags, "-shared", "-fPIC", "-s", "-o", join(output, `linux-${arch}.node`)]);
}
const scratch = mkdtempSync(join(tmpdir(), "pi-grasp-native-"));
try {
	const addon = join(scratch, "win32-x64.node");
	run(zig, ["cc", "-target", "x86_64-windows-gnu", ...flags, "-shared", "-s", join(resolve(sdk), "win-x64", "node.lib"), "-o", addon]);
	copyFileSync(addon, join(output, "win32-x64.node"));
} finally { rmSync(scratch, { recursive: true, force: true }); }
run(go, ["build", "-trimpath", "-ldflags=-s -w -buildid=", "-o", join(output, "pi-grasp-owner-win32-x64.exe"), "."], {
	cwd: join(root, "native", "windows-owner"), env: { ...process.env, GOOS: "windows", GOARCH: "amd64", CGO_ENABLED: "0" },
});

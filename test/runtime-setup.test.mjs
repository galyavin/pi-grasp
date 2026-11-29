import assert from "node:assert/strict";
import { test } from "node:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { runtimePaths } from "../dist/core/runtime-paths.js";

const root = resolve(import.meta.dirname, "..");
const installed = runtimePaths();
const python = existsSync(installed.python) ? installed.python : (process.env.PI_GRASP_TEST_PYTHON || process.env.PYTHON || (process.platform === "win32" ? "python.exe" : "python3"));
const probe = spawnSync(python, [join(root, "python/check_platform.py")], { encoding: "utf8" });
if (existsSync(installed.python)) assert.equal(probe.status, 0, probe.stderr);

function fixture() {
	const temp = mkdtempSync(join(tmpdir(), "pi-runtime-test-"));
	const pkg = join(temp, "package"); mkdirSync(pkg);
	for (const part of ["scripts", "dist", "python", "native", "package.json"]) cpSync(join(root, part), join(pkg, part), { recursive: true });
	writeFileSync(join(pkg, "scripts/runtime-readiness.mjs"), `import { existsSync } from "node:fs";
import { runtimePaths } from "../dist/core/runtime-paths.js";
export async function checkDocuments(config) { if (!existsSync(config.pythonExecutable ?? runtimePaths().python)) throw new Error("missing fixture interpreter"); }
`);
	const env = { ...process.env, PI_GRASP_CACHE_DIR: join(temp, "cache"), PI_CODING_AGENT_DIR: join(temp, "profile"), PIP_NO_INDEX: "1", PYTHONDONTWRITEBYTECODE: "1" };
	const run = (script, args = [], extra = {}) => spawnSync(process.execPath, [join(pkg, "scripts", script), ...args], { env: { ...env, ...extra }, encoding: "utf8" });
	const status = () => JSON.parse(run("runtimes.mjs", ["status"]).stdout);
	return { temp, pkg, env, run, status };
}

test("runtime identity is outside the checkout, isolated by checkout and stable across Pi profiles", () => {
	const f = fixture(); const previous = process.env.PI_GRASP_CACHE_DIR;
	try {
		process.env.PI_GRASP_CACHE_DIR = f.env.PI_GRASP_CACHE_DIR;
		const before = runtimePaths(f.pkg);
		assert.notEqual(before.base, runtimePaths(root).base);
		assert.ok(before.base.startsWith(join(realpathSync(f.temp), "cache")));
		assert.equal(existsSync(before.base), false, "path lookup cannot install or create state");
		writeFileSync(join(f.pkg, "python/requirements.txt"), "new fixture identity\n");
		const changed = runtimePaths(f.pkg);
		assert.equal(changed.base, before.base); assert.notEqual(changed.documents, before.documents);
		process.env.PI_GRASP_CACHE_DIR = join(f.pkg, "unsafe-cache");
		assert.throws(() => runtimePaths(f.pkg), /outside the package/);
	} finally {
		if (previous === undefined) delete process.env.PI_GRASP_CACHE_DIR; else process.env.PI_GRASP_CACHE_DIR = previous;
		rmSync(f.temp, { recursive: true, force: true });
	}
});

test("invalid explicit interpreter preserves existing files; rebuild and failed setup are recoverable offline", { skip: probe.status !== 0 ? "compatible Python unavailable" : false }, () => {
	const f = fixture();
	try {
		const basePython = JSON.parse(probe.stdout).executable;
		const requirements = join(f.pkg, "python/requirements.txt");
		writeFileSync(requirements, "# offline empty dependency fixture\n");
		writeFileSync(join(f.pkg, "python/check_runtime.py"), "print('fixture ready')\n");
		const paths = f.status(); mkdirSync(paths.documents, { recursive: true });
		const marker = join(paths.documents, "preserve-before-preflight"); writeFileSync(marker, "owned fixture");
		const invalid = f.run("install-documents.mjs", ["--rebuild"], { PYTHON: process.execPath });
		assert.notEqual(invalid.status, 0); assert.match(invalid.stderr, /No compatible Python/);
		assert.ok(existsSync(marker));
		const rebuilt = f.run("install-documents.mjs", ["--rebuild"], { PYTHON: basePython });
		assert.equal(rebuilt.status, 0, rebuilt.stdout + rebuilt.stderr);
		const working = f.status();
		assert.ok(existsSync(marker)); assert.ok(existsSync(working.python));
		assert.notEqual(working.documents, paths.documents);
		assert.equal(f.status().enabled.documents, true);
		assert.equal(f.run("install-documents.mjs", ["--check"]).status, 0);
		writeFileSync(requirements, "pi-grasp-impossible-fixture==0.0.0\n");
		const failedPaths = f.status();
		const failed = f.run("install-documents.mjs", [], { PYTHON: basePython });
		assert.notEqual(failed.status, 0); assert.equal(existsSync(failedPaths.documents), false);
		assert.ok(existsSync(working.python), "a failed new dependency generation cannot erase the prior generation");
		writeFileSync(requirements, "# offline empty dependency fixture\n");
		assert.equal(f.run("runtimes.mjs", ["restore"]).status, 0);
		const cleaned = f.run("runtimes.mjs", ["clean"]);
		assert.equal(cleaned.status, 0, cleaned.stderr);
		assert.equal(existsSync(working.documents), false);
		assert.match(cleaned.stdout, /Preserved runtime directories/);
	} finally { rmSync(f.temp, { recursive: true, force: true }); }
});

test("platform preflight rejects unsupported Python and wheel platforms before installation", { skip: probe.status !== 0 ? "compatible Python unavailable" : false }, () => {
	const code = `
import sys
from unittest.mock import patch
sys.path.insert(0, ${JSON.stringify(join(root, "python"))})
import check_platform as c
cases = [
 ((3,11), 'Linux', 'x86_64', ('glibc','2.31'), '', False),
 ((3,12), 'Darwin', 'x86_64', ('',''), '14.0', False),
 ((3,12), 'Darwin', 'arm64', ('',''), '13.0', False),
 ((3,12), 'Darwin', 'arm64', ('',''), '14.0', True),
 ((3,14), 'Linux', 'aarch64', ('glibc','2.28'), '', True),
 ((3,14), 'Linux', 'x86_64', ('musl','1.2'), '', False),
 ((3,14), 'Windows', 'ARM64', ('',''), '', False),
 ((3,14), 'Windows', 'AMD64', ('',''), '', True),
 ((3,15), 'Linux', 'x86_64', ('glibc','2.31'), '', False),
]
for version, system, machine, libc, mac, accepted in cases:
 with patch.object(c.sys, 'version_info', version), patch.object(c.platform, 'system', return_value=system), patch.object(c.platform, 'machine', return_value=machine), patch.object(c.platform, 'libc_ver', return_value=libc), patch.object(c.platform, 'mac_ver', return_value=(mac,'','')):
  assert (c.platform_error() is None) == accepted, (version, system, machine)
`;
	const result = spawnSync(python, ["-c", code], { encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
	assert.equal(result.status, 0, result.stderr);
});

test("a killed setup cannot publish and cleanup preserves its writing child", { skip: process.platform === "win32", timeout: 15_000 }, async () => {
	const f = fixture();
	const attempt = join(f.temp, "attempt.txt"), release = join(f.temp, "release"), done = join(f.temp, "child-done");
	const program = join(f.pkg, "scripts", "interrupted-fixture.mjs");
	writeFileSync(program, `
import { candidate, publish, run, setup } from './runtime-setup.mjs';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
await setup(async signal => {
	const current = candidate('chromium');
	if (process.argv[2] === 'interrupt') {
		const script = ${JSON.stringify(`const fs = require('node:fs');
const [attempt, release, done, directory] = process.argv.slice(1);
fs.writeFileSync(attempt, directory);
const timer = setInterval(() => {
	fs.appendFileSync(require('node:path').join(directory, 'still-writing'), 'x');
	if (fs.existsSync(release)) { clearInterval(timer); fs.writeFileSync(done, 'done'); }
}, 20);`)};
		await run(process.execPath, ['-e', script, ${JSON.stringify(attempt)}, ${JSON.stringify(release)}, ${JSON.stringify(done)}, current.path], {signal});
	}
	writeFileSync(join(current.path, 'result'), 'complete');
	publish('chromium', current);
});
`);
	const waitFor = async path => {
		for (let i = 0; i < 250 && !existsSync(path); i++) await new Promise(resolve => setTimeout(resolve, 20));
		assert.ok(existsSync(path), `fixture did not create ${path}`);
	};
	const child = spawn(process.execPath, [program, "interrupt"], { env: f.env, stdio: "ignore" });
	const exited = new Promise(resolve => child.once("exit", resolve));
	try {
		await waitFor(attempt);
		const abandoned = readFileSync(attempt, "utf8");
		child.kill("SIGKILL"); await exited;
		assert.equal(f.status().enabled.chromium, false);
		const retried = spawnSync(process.execPath, [program], { env: f.env, encoding: "utf8" });
		assert.equal(retried.status, 0, retried.stderr);
		const selected = f.status().chromium;
		assert.notEqual(selected, abandoned);
		assert.equal(readFileSync(join(selected, "result"), "utf8"), "complete");
		const cleaned = f.run("runtimes.mjs", ["clean"]);
		assert.equal(cleaned.status, 0, cleaned.stderr);
		assert.equal(existsSync(selected), false);
		assert.ok(existsSync(abandoned));
		writeFileSync(release, "stop"); await waitFor(done);
		assert.ok(existsSync(join(abandoned, "still-writing")));
	} finally {
		writeFileSync(release, "stop");
		if (existsSync(attempt)) await waitFor(done);
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await exited;
		rmSync(f.temp, { recursive: true, force: true });
	}
});

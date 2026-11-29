import { EventEmitter } from "node:events";
import { openSync, closeSync } from "node:fs";
import { nativeLocks } from "../src/native-locks.js";
import { PassThrough, Writable } from "node:stream";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, access, rm, readFile, writeFile, lstat, realpath } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join, dirname, isAbsolute, relative, sep } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DocumentWorker, MAX_PDF_BYTES } from "../src/document-worker.js";
import { DocumentLibrary } from "../src/document-library.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("node:fs", async original => ({ ...await original<typeof import("node:fs")>(), existsSync: () => true }));
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const hostPlatform = process.platform;
const hostPython = process.env.PI_GRASP_TEST_PYTHON ?? (hostPlatform === "win32" ? "python.exe" : "/usr/bin/python3");
const owners: DocumentWorker[] = [], libraries: DocumentLibrary[] = [], roots: string[] = [];
const calls: Array<{ executable: string; args: readonly string[]; options: unknown; child: Helper }> = [];
const creators: typeof calls = [];
let scratchParent: string, autoCreate = true;
const oldLocalAppData = process.env.LOCALAPPDATA;
const receipt = (exitCode: number | null = 0) => JSON.stringify({ op: "settled", activeProcesses: 0, exitCode }) + "\n";
const result = JSON.stringify({ pages: [{ page: 1, text: "owned", method: "text" }], total_pages: 1, warnings: [] });

// A transport mock only: no Windows Job or native helper is exercised here.
// Close models pipes joined, NOT job absence. Only scripted helper receipts
// claim emptiness; raw child output is confined to stdout/stderr envelopes.
class Helper extends EventEmitter {
	pid: number | undefined = 4321;
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();
	control = "";
	readonly stdin = new Writable({ write: (chunk, _encoding, callback) => { this.control += chunk.toString(); callback(); } });
	closed = false;
	kill = vi.fn(() => { this.close(1); return true; });
	close(code = 0) { if (this.closed) return; this.closed = true; this.stdout.end(); this.stderr.end(); this.stdin.destroy(); this.emit("close", code, null); }
	settle(code: number | null = 0) { if (!this.closed) { this.stderr.write(receipt(code)); this.close(code ?? 0); } }
	launch() { return JSON.parse(this.control.split("\n")[0]!); }
}
function worker(extra: Partial<ConstructorParameters<typeof DocumentWorker>[0]> = {}) {
	const owner = new DocumentWorker({ pythonExecutable: "/fixture/bin/python", nativeOwnerHelperPath: "/fixture/bin/native-owner", workerPath: "/fixture/worker/worker.py", timeoutMs: 2000, ...extra });
	owners.push(owner); return owner;
}
async function started(index = 0) { await vi.waitFor(() => expect(calls.length).toBeGreaterThan(index)); return calls[index]!; }
function watch<T>(operation: Promise<T>) { void operation.catch(() => {}); return operation; }
async function stillOwned(owner: DocumentWorker, operation: Promise<unknown>) {
	let finished = false; void operation.finally(() => { finished = true; }).catch(() => {});
	await new Promise(resolve => setTimeout(resolve, 35));
	expect(finished).toBe(false); expect(owner.hasActiveEffect()).toBe(true);
}
beforeEach(async () => {
	Object.defineProperty(process, "platform", { value: "win32", configurable: true });
	scratchParent = await realpath(await mkdtemp(join(tmpdir(), "pi-native-parent-"))); roots.push(scratchParent);
	process.env.LOCALAPPDATA = scratchParent;
	calls.length = 0; creators.length = 0; autoCreate = true;
	vi.mocked(spawn).mockImplementation((executable, args, options) => {
		const child = new Helper();
		const call = { executable, args: args as string[], options, child };
		if (args?.[0] === "--private-scratch") {
			creators.push(call);
			if (autoCreate) void (async () => {
				const path = join(scratchParent, "pi-grasp-scratch-" + randomUUID());
				await mkdir(path, { mode: 0o700 });
				child.stdout.write(JSON.stringify({ version: 1, ok: true, path }) + "\n"); child.close();
			})();
		} else calls.push(call);
		return child as unknown as ReturnType<typeof spawn>;
	});
});
afterEach(async () => {
	// Even failed assertions release all transport doubles and complete pending
	// exact-job joins before any real private store/scratch is removed.
	vi.mocked(spawn).mockImplementation((executable, args, options) => {
		const child = new Helper(); calls.push({ executable, args: args as string[], options, child });
		queueMicrotask(() => child.settle()); return child as unknown as ReturnType<typeof spawn>;
	});
	for (const { child } of creators) child.close(1);
	for (const { child } of calls) child.settle();
	await Promise.all(owners.splice(0).map(owner => owner.stop()));
	await Promise.all(libraries.splice(0).map(library => library.stop()));
	Object.defineProperty(process, "platform", platform);
	if (oldLocalAppData === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = oldLocalAppData;
	await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
	vi.restoreAllMocks();
});

test("Windows requires an explicit absolute helper, never taskkill or ambient sibling discovery", () => {
	expect(() => new DocumentWorker({ pythonExecutable: "/private/python" })).toThrow("nativeOwnerHelperPath");
	expect(() => worker({ nativeOwnerHelperPath: "relative-helper" })).toThrow("absolute");
	expect(spawn).not.toHaveBeenCalled();
});
test("launch and restricted environment travel privately; raw success needs an empty receipt", async () => {
	const owner = worker(), operation = watch(owner.extract(Buffer.from("private bytes")));
	const run = await started();
	expect(run.executable).toBe("/fixture/bin/native-owner"); expect(run.args).toEqual(["--run"]);
	const launch = run.child.launch();
	expect(launch).toMatchObject({ executable: "/fixture/bin/python", args: ["-E", "-s", "-B", "/fixture/worker/worker.py"], input: Buffer.from("private bytes").toString("base64") });
	expect(launch.jobId).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/); expect(isAbsolute(launch.cwd)).toBe(true);
	expect(Buffer.byteLength(run.child.control)).toBeLessThan(2 * 1048576); expect(launch.env.PYTHONNOUSERSITE).toBe("1");
	expect(run.options).toMatchObject({ env: { SYSTEMROOT: process.env.SYSTEMROOT ?? "" } });
	expect(Object.keys((run.options as { env: object }).env)).toEqual(["SYSTEMROOT"]);
	expect(run.child.stdin.writableEnded).toBe(false); // control EOF would cancel
	run.child.stdout.write(result);
	await stillOwned(owner, operation);
	// Split LF framing is accepted; receipt alone still waits for pipes close.
	const final = receipt(); run.child.stderr.write(final.slice(0, 12)); run.child.stderr.write(final.slice(12));
	await stillOwned(owner, operation); run.child.close();
	await expect(operation).resolves.toMatchObject({ text: "owned" });
});
test.each(["crash", "stdout-spoof", "wrapped-stderr-spoof"])("%s cannot settle; exact-job join retains custody", async mode => {
	const owner = worker(), operation = watch(owner.extract(new Uint8Array()));
	const run = await started();
	run.child.stdout.write(mode === "stdout-spoof" ? receipt() : result);
	if (mode === "wrapped-stderr-spoof") run.child.stderr.write(JSON.stringify({ op: "stderr", data: Buffer.from(receipt()).toString("base64") }) + "\n");
	run.child.close(1);
	const joiner = await started(1);
	expect(joiner.executable).toBe(run.executable); expect(joiner.args).toEqual(["--join-job"]);
	expect(joiner.child.launch()).toEqual({ jobId: run.child.launch().jobId });
	await stillOwned(owner, operation);
	joiner.child.close(1); // even join helper close is not settlement
	const retry = await started(2); expect(retry.child.launch()).toEqual(joiner.child.launch());
	await stillOwned(owner, operation); retry.child.settle(null);
	await expect(operation).rejects.toThrow("without a valid empty-job receipt");
});
test.each([
	'{"op":"settled","activeProcesses":1,"exitCode":0}\n',
	'{"op":"settled","activeProcesses":0,"exitCode":"0"}\n',
	'{"op":"settled","activeProcesses":0,"exitCode":-1}\n',
	'{"op":"settled","activeProcesses":1,"activeProcesses":0,"exitCode":0}\n',
	JSON.stringify({ op: "stderr", data: Buffer.alloc(32769).toString("base64") }) + "\n",
	'{"op":"stderr","data":"not base64"}\n',
	'{"op":"stderr","data":"Zh=="}\n',
	'{"op":"settled","activeProcesses":0,"exitCode":0,"extra":true}\n',
	Buffer.from([0xff, 10]), receipt().replace("\n", "\r\n"),
	"not json\n", "x".repeat(131073), receipt() + receipt(), receipt().trimEnd(),
	receipt() + "not json\n",
	receipt() + JSON.stringify({ op: "stderr", data: Buffer.from("late child output").toString("base64") }) + "\n",
	receipt() + JSON.stringify({ version: 1, ok: false, error: { code: "UNKNOWN", message: "not native protocol" } }) + "\n",
])( "malformed/fake helper frame requires exact-job cleanup", async frame => {
	const owner = worker(), operation = watch(owner.extract(new Uint8Array())); const run = await started();
	run.child.stdout.write(result); run.child.stderr.write(frame); run.child.close();
	const joiner = await started(1); await stillOwned(owner, operation); joiner.child.settle();
	await expect(operation).rejects.toThrow("frame");
});
test("caller cancellation and stop send control cancel and wait for empty receipt", async () => {
	for (const stop of [false, true]) {
		const index = calls.length;
		const owner = worker(), controller = new AbortController();
		const operation = watch(owner.extract(new Uint8Array(), { signal: controller.signal }));
		const run = await started(index);
		const stopping = stop ? owner.stop() : undefined;
		if (!stop) controller.abort(new Error("caller cancelled"));
		expect(run.child.control).toContain('{"op":"cancel"}\n');
		await stillOwned(owner, operation); run.child.settle(null);
		await expect(operation).rejects.toThrow(stop ? "stopped" : "caller cancelled"); await stopping;
	}
});
test("deadline and bounded child stdout/stderr cancel without releasing unknown jobs", async () => {
	for (const kind of ["deadline", "stdout", "stderr"] as const) {
		const index = calls.length;
		const owner = worker({ timeoutMs: kind === "deadline" ? 20 : 2000, maxStdoutBytes: 100, maxStderrBytes: 100 });
		const operation = watch(owner.extract(new Uint8Array())); const run = await started(index);
		if (kind === "stdout") run.child.stdout.write("x".repeat(101));
		if (kind === "stderr") run.child.stderr.write(JSON.stringify({ op: "stderr", data: Buffer.alloc(101).toString("base64") }) + "\n");
		await vi.waitFor(() => expect(run.child.control).toContain('"cancel"'));
		await stillOwned(owner, operation); run.child.settle(null);
		await expect(operation).rejects.toThrow(kind === "deadline" ? "deadline" : `${kind} exceeded`);
	}
});
test("a wedged helper is killed after cancel, but only exact-job join settles", async () => {
	const owner = worker({ timeoutMs: 20 }), operation = watch(owner.extract(new Uint8Array()));
	const run = await started();
	await vi.waitFor(() => expect(run.child.control).toContain('"cancel"'));
	await stillOwned(owner, operation);
	await vi.waitFor(() => expect(run.child.kill).toHaveBeenCalled(), { timeout: 1500 });
	const joiner = await started(1); await stillOwned(owner, operation); joiner.child.settle(null);
	await expect(operation).rejects.toThrow("deadline");
});
test("unknown jobs occupy global admission until joined; queued cancellation starts no helper", async () => {
	const owner = worker(), first = watch(owner.extract(new Uint8Array())), second = watch(owner.extract(new Uint8Array()));
	const a = await started(), b = await started(1);
	a.child.close(1); b.child.close(1); const joinA = await started(2), joinB = await started(3);
	const controller = new AbortController(), queued = watch(owner.extract(new Uint8Array(), { signal: controller.signal }));
	await stillOwned(owner, first); expect(calls).toHaveLength(4);
	controller.abort(new Error("cancel queued")); await expect(queued).rejects.toThrow("cancel queued"); expect(calls).toHaveLength(4);
	const next = watch(owner.extract(new Uint8Array()));
	joinA.child.settle(); await expect(first).rejects.toThrow("receipt");
	const run = await started(4); run.child.stdout.write(result); run.child.settle();
	await expect(next).resolves.toMatchObject({ text: "owned" });
	joinB.child.settle(); await expect(second).rejects.toThrow("receipt");
});
test("child failure diagnostics use bounded stderr envelopes only after settlement", async () => {
	const owner = worker(), operation = watch(owner.extract(new Uint8Array())); const run = await started();
	run.child.stderr.write(JSON.stringify({ op: "stderr", data: Buffer.from("parser rejected input").toString("base64") }) + "\n");
	await stillOwned(owner, operation); run.child.settle(17);
	await expect(operation).rejects.toThrow("parser rejected input");
});
const diagnostic = (code: "RUN_START" | "RUN_SETTLEMENT") => JSON.stringify({ version: 1, ok: false, error: { code, message: "Owned native operation diagnostic." } }) + "\n";
test.each(["before-and-after", "after-only", "settlement-failure"] as const)("strict native %s diagnostics retain genuine zero and scratch until pipes join", async sequence => {
	const owner = worker(), operation = watch(owner.extract(Buffer.alloc(1048577, 42))), run = await started();
	const directory = run.child.launch().cwd, code = sequence === "settlement-failure" ? "RUN_SETTLEMENT" : "RUN_START";
	if (sequence !== "after-only") run.child.stderr.write(diagnostic(code));
	run.child.stderr.write(receipt(sequence === "settlement-failure" ? 1 : null) + diagnostic(code));
	await stillOwned(owner, operation); await expect(access(directory)).resolves.toBeUndefined();
	expect(calls).toHaveLength(1); expect(run.child.kill).not.toHaveBeenCalled();
	run.child.close(1); await expect(operation).rejects.toThrow(code);
	expect(calls).toHaveLength(1); await expect(access(directory)).rejects.toThrow();
});
test("temporary native observation failure can recover to zero without cancelling the successful target", async () => {
	const owner = worker(), operation = watch(owner.extract(Buffer.alloc(1048577, 42))), run = await started();
	const directory = run.child.launch().cwd;
	run.child.stderr.write(diagnostic("RUN_SETTLEMENT")); await stillOwned(owner, operation);
	expect(run.child.control).not.toContain('"cancel"'); expect(run.child.kill).not.toHaveBeenCalled();
	run.child.stdout.write(result); run.child.stderr.write(receipt()); await stillOwned(owner, operation);
	await expect(access(directory)).resolves.toBeUndefined(); run.child.close();
	await expect(operation).resolves.toMatchObject({ text: "owned" }); expect(calls).toHaveLength(1); await expect(access(directory)).rejects.toThrow();
});
test("matching target/helper exit two reports actual bounded Python stderr", async () => {
	const owner = worker(), operation = watch(owner.extract(new Uint8Array())), run = await started();
	run.child.stderr.write(JSON.stringify({ op: "stderr", data: Buffer.from("actual Python parser error").toString("base64") }) + "\n");
	run.child.settle(2); await expect(operation).rejects.toThrow("actual Python parser error"); expect(calls).toHaveLength(1);
});
test("helper status must match a non-null target receipt and a pending forced exit one cannot succeed", async () => {
	for (const pending of [false, true]) {
		const index = calls.length, owner = worker(), operation = watch(owner.extract(new Uint8Array())), run = await started(index);
		run.child.stdout.write(result);
		if (pending) run.child.stderr.write(diagnostic("RUN_SETTLEMENT"));
		run.child.stderr.write(receipt(pending ? 1 : 0)); run.child.close(1);
		await expect(operation).rejects.toThrow(pending ? "RUN_SETTLEMENT" : "exit differs"); expect(calls).toHaveLength(index + 1);
	}
});
test("exact-job join retains scratch across a temporary observation error, then zero and pipe closure", async () => {
	const owner = worker(), operation = watch(owner.extract(Buffer.alloc(1048577, 42))), run = await started();
	const directory = run.child.launch().cwd; run.child.close(1); const joiner = await started(1);
	joiner.child.stderr.write(diagnostic("RUN_SETTLEMENT")); await stillOwned(owner, operation);
	expect(joiner.child.kill).not.toHaveBeenCalled();
	joiner.child.stderr.write(receipt(null)); await stillOwned(owner, operation); await expect(access(directory)).resolves.toBeUndefined();
	joiner.child.close(); await expect(operation).rejects.toThrow("without a valid empty-job receipt");
	expect(calls).toHaveLength(2); await expect(access(directory)).rejects.toThrow();
});
test("helper launch error and corrupt join receipt remain unknown until a valid retry", async () => {
	const owner = worker(), operation = watch(owner.extract(new Uint8Array())); const run = await started();
	run.child.emit("error", new Error("helper crashed")); run.child.close(1);
	const joiner = await started(1); joiner.child.stderr.write('{"op":"settled","activeProcesses":2,"exitCode":0}\n'); joiner.child.close(1);
	const retry = await started(2); await stillOwned(owner, operation); retry.child.settle();
	await expect(operation).rejects.toThrow("helper crashed");
});
test("an OS spawn rejection starts no Job and releases finite-input scratch without an impossible join", async () => {
	const owner = worker(), operation = watch(owner.extract(Buffer.alloc(1048577, 42)));
	const run = await started(), directory = run.child.launch().cwd;
	run.child.pid = undefined;
	run.child.emit("error", new Error("helper could not start")); run.child.close(-2);
	await expect(operation).rejects.toThrow("helper could not start");
	expect(calls).toHaveLength(1); expect(owner.hasActiveEffect()).toBe(false);
	await expect(access(directory)).rejects.toThrow();
});
test("retained source and store lock remain owned after crash until native join", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-native-custody-")); roots.push(directory);
	const owner = worker();
	const library = new DocumentLibrary({ directory }, async () => new Response("%PDF-fixture", { headers: { "content-type": "application/pdf" } }), owner); libraries.push(library);
	const preparation = watch(library.prepare({ request_key: "owned", url: "https://example.org/doc" }));
	const run = await started(); const source = run.child.launch().args[run.child.launch().args.indexOf("--file") + 1];
	run.child.close(1); const joiner = await started(1);
	const stopping = library.stop();
	await stillOwned(owner, preparation); expect(library.hasActiveEffect()).toBe(true);
	await expect(access(source)).resolves.toBeUndefined();
	const locks = nativeLocks();
	const fd = openSync(join(directory, ".writer.lock"), "r+");
	try {
		expect(() => locks.flockSync(fd, "exnb")).toThrow(); // Persistent lock-file existence is not custody.
		joiner.child.settle(); await expect(preparation).rejects.toThrow("stopped"); await stopping;
		await expect(access(source)).rejects.toThrow();
		expect(() => locks.flockSync(fd, "exnb")).not.toThrow(); locks.flockSync(fd, "un");
	} finally { closeSync(fd); }
});
test("exact 20MB finite input has full real-Python effect through a private source-only file; cleanup waits for native receipt", async () => {
	const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
	const workerPath = fileURLToPath(new URL("../python/document_worker.py", import.meta.url));
	const owner = worker({ pythonExecutable: hostPython, workerPath, timeoutMs: 10000 });
	const body = Buffer.alloc(MAX_PDF_BYTES, 65); body.write("%PDF-"); body.write("FULL_INPUT_TAIL", MAX_PDF_BYTES - 15);
	const digest = createHash("sha256").update(body).digest("hex");
	const operation = watch(owner.extract(body)); const run = await started(); const launch = run.child.launch();
	const path = launch.args[launch.args.indexOf("--private-input") + 1];
	expect(creators).toHaveLength(1);
	expect(creators[0]!.executable).toBe("/fixture/bin/native-owner");
	expect(creators[0]!.args).toEqual(["--private-scratch"]);
	expect(creators[0]!.child.control).toBe("");
	expect(creators[0]!.options).toMatchObject({ shell: false, env: { SYSTEMROOT: process.env.SYSTEMROOT ?? "" } });
	expect(dirname(launch.cwd)).toBe(scratchParent);
	expect(launch.cwd.slice(scratchParent.length + 1)).toMatch(/^pi-grasp-scratch-/);
	expect(path).toBe(join(launch.cwd, "input.pdf")); expect(launch.input).toBe(""); expect(launch.stdinMode).toBeUndefined();
	expect(Buffer.byteLength(run.child.control)).toBeLessThan(2 * 1048576); expect(run.child.stdin.writableEnded).toBe(false);
	expect(await realpath(launch.cwd)).toBe(launch.cwd);
	const rel = relative(dirname(dirname(workerPath)), launch.cwd); expect(rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)).toBe(true);
	if (hostPlatform !== "win32") { expect((await lstat(launch.cwd)).mode & 0o777).toBe(0o700); expect((await lstat(path)).mode & 0o777).toBe(0o600); }
	expect((await readFile(path)).equals(body)).toBe(true);
	// Real current Python main/private_input consume matching argv/cwd and all
	// bytes. Substitute only PDF decoding, not file admission or input transport.
	const bootstrap = `import sys,runpy,hashlib,types\nworker=sys.argv[1]\nsys.argv=sys.argv[1:]\nclass TextPage:\n def get_text_range(self): return '${MAX_PDF_BYTES}:${digest}'\n def close(self): pass\nclass Page:\n def get_textpage(self): return TextPage()\n def close(self): pass\nclass PdfDocument:\n def __init__(self,data):\n  assert len(data)==${MAX_PDF_BYTES}\n  assert hashlib.sha256(data).hexdigest()==${JSON.stringify(digest)}\n def __len__(self): return 1\n def __getitem__(self,index): return Page()\n def close(self): pass\nsys.modules['pypdfium2']=types.SimpleNamespace(PdfDocument=PdfDocument)\nscope=runpy.run_path(worker)\nraise SystemExit(scope['main']())\n`;
	const python = actual.spawn(launch.executable, ["-I", "-B", "-c", bootstrap, ...launch.args.slice(3)], { cwd: launch.cwd, env: launch.env, stdio: "pipe" });
	const stdout: Buffer[] = [], stderr: Buffer[] = [];
	python.stdout.on("data", chunk => stdout.push(chunk)); python.stderr.on("data", chunk => stderr.push(chunk));
	const closed = new Promise<number | null>((resolve, reject) => { python.once("error", reject); python.once("close", resolve); });
	python.stdin.end(); expect(await closed, Buffer.concat(stderr).toString()).toBe(0);
	run.child.stdout.write(Buffer.concat(stdout)); await stillOwned(owner, operation);
	expect((await readFile(path)).equals(body)).toBe(true); expect(createHash("sha256").update(body).digest("hex")).toBe(digest);
	run.child.stderr.write(receipt()); await stillOwned(owner, operation); await expect(access(path)).resolves.toBeUndefined();
	run.child.close(); await expect(operation).resolves.toMatchObject({ text: `${MAX_PDF_BYTES}:${digest}` });
	await expect(access(launch.cwd)).rejects.toThrow();
});
test.each(["cancel", "invalid", "crash", "wrapped-spoof"])("large finite-input %s keeps unchanged input/scratch across unknown native custody", async mode => {
	const owner = worker(), controller = new AbortController(), body = Buffer.alloc(1048577, 42), operation = watch(owner.extract(body, { signal: controller.signal }));
	const run = await started(), launch = run.child.launch(), path = launch.args[launch.args.indexOf("--private-input") + 1];
	expect((await readFile(path)).equals(body)).toBe(true);
	if (mode === "cancel") controller.abort(new Error("cancel large input"));
	if (mode === "invalid") run.child.stderr.write('{"op":"settled","activeProcesses":0}\n');
	if (mode === "wrapped-spoof") run.child.stderr.write(JSON.stringify({ op: "stderr", data: Buffer.from(receipt()).toString("base64") }) + "\n");
	run.child.close(1); const joiner = await started(1);
	await stillOwned(owner, operation); expect((await readFile(path)).equals(body)).toBe(true); await expect(access(launch.cwd)).resolves.toBeUndefined();
	// Named absence and leader/helper close are still UNKNOWN, even across retry.
	joiner.child.stderr.write(JSON.stringify({ version: 1, ok: false, error: { code: "RUN_SETTLEMENT", message: "Named absence is not proof." } }) + "\n"); joiner.child.close(1);
	const retry = await started(2); expect(retry.child.launch()).toEqual({ jobId: launch.jobId }); await stillOwned(owner, operation); expect((await readFile(path)).equals(body)).toBe(true);
	retry.child.settle(null); await expect(operation).rejects.toThrow(); await expect(access(launch.cwd)).rejects.toThrow(); expect(body.equals(Buffer.alloc(body.length, 42))).toBe(true);
});
test.each(["outside", "wrong-prefix", "extra", "duplicate", "utf8", "crlf", "nonzero", "link", "nonempty", "oversized", "second-frame"])("scratch creator %s never deletes an unowned existing directory", async mode => {
	autoCreate = false;
	const outside = await realpath(await mkdtemp(join(tmpdir(), "pi-unowned-"))); roots.push(outside);
	const candidate = mode === "outside" ? outside : join(scratchParent, (mode === "wrong-prefix" ? "arbitrary-" : "pi-grasp-scratch-") + randomUUID());
	if (candidate !== outside) {
		if (mode === "link") {
			const { symlink } = await import("node:fs/promises"); await symlink(outside, candidate);
		} else await mkdir(candidate);
	}
	if (mode === "nonempty") await mkdir(join(candidate, "not-owned"));
	const owner = worker(), operation = watch(owner.extract(Buffer.alloc(1048577)));
	await vi.waitFor(() => expect(creators).toHaveLength(1));
	const creator = creators[0]!.child;
	let frame = JSON.stringify({ version: 1, ok: true, path: candidate });
	if (mode === "extra") frame = frame.slice(0, -1) + ',"extra":true}';
	if (mode === "duplicate") frame = frame.slice(0, -1) + ',"ok":true}';
	if (mode === "oversized") creator.kill.mockImplementation(() => true);
	creator.stdout.write(mode === "utf8" ? Buffer.from([255, 10]) : frame + (mode === "crlf" ? "\r\n" : "\n"));
	if (mode === "oversized") creator.stdout.write("x".repeat(65537));
	if (mode === "second-frame") creator.stdout.write(frame + "\n");
	creator.close(mode === "nonzero" ? 1 : 0);
	await expect(operation).rejects.toThrow("unconfirmed");
	expect(calls).toHaveLength(0); await expect(access(candidate)).resolves.toBeUndefined(); await expect(access(outside)).resolves.toBeUndefined();
});
test("unavailable or root LocalAppData starts no scratch creator; no temp fallback", async () => {
	for (const local of [undefined, "/"]) {
		if (local === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = local;
		await expect(worker().extract(Buffer.alloc(1048577))).rejects.toThrow();
	}
	expect(creators).toHaveLength(0); expect(calls).toHaveLength(0);
});
test("package and executable parents cannot become native scratch owners", async () => {
	const packagePath = fileURLToPath(new URL("../", import.meta.url));
	process.env.LOCALAPPDATA = packagePath;
	await expect(worker().extract(Buffer.alloc(1048577))).rejects.toThrow("outside package/source/executable");
	process.env.LOCALAPPDATA = scratchParent;
	await expect(worker({ pythonExecutable: join(scratchParent, "python") }).extract(Buffer.alloc(1048577))).rejects.toThrow("outside package/source/executable");
	expect(creators).toHaveLength(0); expect(calls).toHaveLength(0);
});
test("creator cancellation with late exact success cleans known scratch before any worker launch", async () => {
	autoCreate = false;
	const owner = worker(), controller = new AbortController(), operation = watch(owner.extract(Buffer.alloc(1048577), { signal: controller.signal }));
	await vi.waitFor(() => expect(creators).toHaveLength(1)); const creator = creators[0]!.child;
	creator.kill.mockImplementation(() => true); // close/pipes still pending
	const directory = join(scratchParent, "pi-grasp-scratch-" + randomUUID()); await mkdir(directory, { mode: 0o700 });
	controller.abort(new Error("cancel creation")); await stillOwned(owner, operation);
	creator.stdout.write(JSON.stringify({ version: 1, ok: true, path: directory }) + "\n"); creator.close();
	await expect(operation).rejects.toThrow("cancel creation"); expect(calls).toHaveLength(0); await expect(access(directory)).rejects.toThrow();
});
test("creator timeout reports unknown creation and retains unconfirmed empty native scratch", async () => {
	autoCreate = false;
	const owner = worker({ timeoutMs: 100 }), operation = watch(owner.extract(Buffer.alloc(1048577)));
	await vi.waitFor(() => expect(creators).toHaveLength(1));
	const directory = join(scratchParent, "pi-grasp-scratch-" + randomUUID()); await mkdir(directory, { mode: 0o700 });
	await expect(operation).rejects.toThrow("possible empty native scratch retained");
	expect(creators[0]!.child.kill).toHaveBeenCalled(); expect(calls).toHaveLength(0); await expect(access(directory)).resolves.toBeUndefined();
});
test("small finite input stays within the actual native decoded and launch bounds; oversized PDF starts no effect", async () => {
	const owner = worker(), body = Buffer.alloc(1048576, 7), operation = watch(owner.extract(body)); const run = await started();
	expect(Buffer.from(run.child.launch().input, "base64").equals(body)).toBe(true); expect(run.child.launch().args).not.toContain("--private-input"); expect(Buffer.byteLength(run.child.control)).toBeLessThan(2 * 1048576);
	run.child.stdout.write(result); run.child.settle(); await operation;
	await expect(owner.extract(Buffer.alloc(MAX_PDF_BYTES + 1))).rejects.toThrow("byte limit"); expect(calls).toHaveLength(1);
});
test("standardized safe failed-launch errors are recognized but never turn named absence into settlement", async () => {
	const owner = worker(), operation = watch(owner.extract(new Uint8Array())); const run = await started();
	run.child.stderr.write(JSON.stringify({ version: 1, ok: false, error: { code: "RUN_START", message: "Owned process could not start." } }) + "\n"); run.child.close(1);
	const joiner = await started(1); await stillOwned(owner, operation); joiner.child.settle(null); await expect(operation).rejects.toThrow("RUN_START");
});

test("retained-file and layout calls share the helper boundary and private launch", async () => {
	const owner = worker({ layout: { pythonExecutable: "/fixture/bin/layout-python", artifactsPath: "/fixture/models", profile: "fixed" } });
	const source = join(scratchParent, "source.pdf"); await writeFile(source, "%PDF-retained");
	const file = watch(owner.file(source, { operation: "inventory" })); const run = await started();
	const copied = run.child.launch().args[run.child.launch().args.indexOf("--file") + 1];
	expect(copied).not.toBe(source); expect(await readFile(copied, "utf8")).toBe("%PDF-retained");
	run.child.stdout.write(JSON.stringify({ total_pages: 1, warnings: [] })); run.child.settle();
	await expect(file).resolves.toMatchObject({ total_pages: 1 }); await expect(access(copied)).rejects.toThrow();
	const layout = watch(owner.layout(source, 1)); const second = await started(1);
	expect(second.child.launch()).toMatchObject({ executable: "/fixture/bin/layout-python", env: { HF_HUB_OFFLINE: "1", HF_HOME: "/fixture/models" } });
	second.child.stdout.write(JSON.stringify({ page: 1, profile: owner.layoutProfile, coordinate_system: "pdf_canvas_top_left", width: 100, height: 100, blocks: [], reading_order: [], warnings: [] })); second.child.settle();
	await expect(layout).resolves.toMatchObject({ page: 1 });
});

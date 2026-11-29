import { randomUUID } from "node:crypto";
import { constants, mkdirSync, openSync, closeSync, existsSync, fstatSync, lstatSync, writeFileSync, renameSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { readRuntimeSelection, runtimeGeneration, runtimePaths } from "../dist/core/runtime-paths.js";
import { nativeLocks } from "../dist/core/native-locks.js";
import { bundledNativeHelper, normalizeWindowsEnvironment } from "../dist/core/windows-owner.js";

export const paths = runtimePaths();
export const featurePath = name => join(paths.base, `${name}.json`);
export const enabled = name => readRuntimeSelection(paths.base, name);

export function runtimeSettings() {
	const directory = process.env.PI_CODING_AGENT_DIR?.replace(/^~(?=$|[/\\])/, homedir()) || join(homedir(), ".pi", "agent");
	const path = join(directory, "pi-grasp.json");
	try {
		const settings = JSON.parse(readFileSync(path, "utf8"));
		if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error(`Expected a JSON object in ${path}`);
		return settings;
	} catch (error) { if (error.code === "ENOENT") return {}; throw error; }
}

export function candidate(name) {
	const identity = name === "documents" ? paths.documentIdentity : paths.chromiumIdentity;
	const id = randomUUID(), path = runtimeGeneration(paths.base, name, identity, id);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	mkdirSync(path, { mode: 0o700 });
	return { id, identity, path };
}

function writeState(path, value) {
	const next = `${path}.${randomUUID()}.tmp`;
	writeFileSync(next, `${JSON.stringify(value)}\n`, { flag: "wx", mode: 0o600, flush: true });
	renameSync(next, path);
}

export function publish(name, generation, extra = {}) {
	const previous = enabled(name);
	writeFileSync(join(generation.path, ".verified"), "ready\n", { flag: "wx", mode: 0o600, flush: true });
	const state = { ...extra, generations: { ...previous?.generations, [generation.identity]: generation.id } };
	writeState(featurePath(name), state);
}

export function attemptEnvironment(path) {
	const temp = join(path, "tmp");
	mkdirSync(temp, { mode: 0o700 });
	return { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp, PIP_NO_CACHE_DIR: "1" };
}

// Cancellation waits for the command and its POSIX group. A killed coordinator
// cannot publish, and its generation stays reserved even if its child survives.
export async function run(command, args, { cwd = paths.root, env = process.env, signal } = {}) {
	signal?.throwIfAborted();
	if (process.platform === "win32" && signal) {
		const { runNativeOwnedWorker } = await import("../dist/core/document-worker.js");
		const helper = bundledNativeHelper();
		if (!helper) throw new Error("Managed runtime installation requires the bundled Windows x64 owner");
		const windowsEnv = normalizeWindowsEnvironment(env);
		const argsWithEnvironment = { executable: command, args, cwd, env: windowsEnv, input: new Uint8Array() };
		const bounds = { timeoutMs: 600_000, maxStdoutBytes: 12_000_000, maxStderrBytes: 65_536 };
		process.stdout.write(await runNativeOwnedWorker(helper, argsWithEnvironment, bounds, signal));
		return;
	}
	const group = !!signal; // Installer commands own a group. Coordinators already delegate ownership.
	const child = spawn(command, args, { cwd, env, stdio: "inherit", detached: group });
	let failure;
	const terminate = () => {
		if (!child.pid) return;
		try { process.kill(-child.pid, "SIGKILL"); }
		catch (error) { if (error.code !== "ESRCH") failure ??= error; }
	};
	signal?.addEventListener("abort", terminate, { once: true });
	if (signal?.aborted) terminate();
	try {
		const { code, killed } = await new Promise(resolve => {
			child.once("error", error => { failure ??= error; });
			child.once("close", (code, killed) => resolve({ code, killed }));
		});
		if (group && child.pid) {
			for (let attempt = 0;; attempt++) {
				try { process.kill(-child.pid, 0); }
				catch (error) { if (error.code === "ESRCH") break; throw error; }
				if (attempt === 50) throw new Error(`${command} process group did not settle. Its installation attempt remains isolated.`);
				await delay(100);
			}
		}
		signal?.throwIfAborted();
		if (failure || code !== 0) throw new Error(`${command} failed: ${failure?.message || killed || `exit ${code}`}`);
	} finally { signal?.removeEventListener("abort", terminate); }
}

export async function setup(action) {
	const { flockSync } = nativeLocks();
	mkdirSync(paths.cache, { recursive: true, mode: 0o700 });
	const lock = `${paths.base}.setup-lock`;
	const file = openSync(lock, constants.O_CREAT | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0), 0o600);
	const controller = new AbortController();
	const cancel = () => controller.abort(new Error("Runtime setup cancelled"));
	try {
		const actual = fstatSync(file), named = lstatSync(lock);
		if (!actual.isFile() || named.isSymbolicLink() || actual.nlink !== 1 || actual.dev !== named.dev || actual.ino !== named.ino) throw new Error("Invalid runtime setup lock");
		try { flockSync(file, "exnb"); }
		catch (error) { if (error.code === "EAGAIN") throw new Error("Runtime setup or cleanup is already running"); throw error; }
		process.on("SIGINT", cancel);
		process.on("SIGTERM", cancel);
		const ownerPath = join(paths.base, "owner.json");
		const owner = { schema: 1, packageRoot: paths.root };
		mkdirSync(paths.base, { recursive: true, mode: 0o700 });
		if (existsSync(ownerPath)) {
			const existing = JSON.parse(readFileSync(ownerPath, "utf8"));
			if (existing.schema !== owner.schema || existing.packageRoot !== owner.packageRoot) throw new Error(`Runtime cache ownership mismatch: ${paths.base}`);
		} else writeState(ownerPath, owner);
		return await action(controller.signal);
	} finally {
		process.off("SIGINT", cancel);
		process.off("SIGTERM", cancel);
		closeSync(file);
	}
}

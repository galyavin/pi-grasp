import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex").slice(0, 24);

export function canonicalPath(path: string): string {
	let ancestor = path;
	while (!existsSync(ancestor)) {
		const parent = dirname(ancestor);
		if (parent === ancestor) throw new Error(`Cannot resolve runtime cache location: ${path}`);
		ancestor = parent;
	}
	return resolve(realpathSync(ancestor), relative(ancestor, path));
}

export function packageRoot(): string {
	const here = dirname(fileURLToPath(import.meta.url));
	return [resolve(here, ".."), resolve(here, "../..")].find(root =>
		existsSync(join(root, "python", "requirements.txt")))!;
}

export function installationIdentity(root = packageRoot()) {
	return digest(`${realpathSync(root)}\0${process.platform}\0${process.arch}`);
}

export type RuntimeFeature = "documents" | "chromium";
export interface RuntimeSelection { python?: string; generations?: Record<string, string> }

export function readRuntimeSelection(base: string, feature: RuntimeFeature): RuntimeSelection | undefined {
	try {
		const state = JSON.parse(readFileSync(join(base, `${feature}.json`), "utf8"));
		if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error(`Invalid ${feature} selection`);
		return state;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

export function runtimeGeneration(base: string, feature: RuntimeFeature, identity: string, generation: string) {
	return join(base, feature, "generations", identity, generation);
}

function selectedRuntime(base: string, feature: RuntimeFeature, identity: string) {
	const generation = readRuntimeSelection(base, feature)?.generations?.[identity];
	if (generation === undefined) return join(base, feature, identity); // Not installed: callers test this path's existence.
	if (typeof generation !== "string" || !/^[a-f0-9-]{36}$/.test(generation)) throw new Error(`Invalid ${feature} generation`);
	const directory = runtimeGeneration(base, feature, identity, generation);
	if (!existsSync(join(directory, ".verified"))) throw new Error(`${feature} generation is incomplete. Run npm run install:${feature}`);
	return directory;
}

export function runtimePython(directory: string) {
	return join(directory, process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
}

/** True when path is root itself or lies beneath it. */
export function contains(root: string, path: string): boolean {
	const rel = relative(root, path);
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Per-checkout ownership; independent of Pi profile, npm dependencies and git clean. */
export function runtimePaths(root = packageRoot()) {
	root = realpathSync(root);
	const override = process.env.PI_GRASP_CACHE_DIR;
	if (override && !isAbsolute(override)) throw new Error("PI_GRASP_CACHE_DIR must be an absolute path");
	const userCache = process.platform === "darwin" ? join(homedir(), "Library", "Caches")
		: process.platform === "win32" ? (process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"))
		: (process.env.XDG_CACHE_HOME || join(homedir(), ".cache"));
	const cache = canonicalPath(resolve(override || join(userCache, "pi-grasp")));
	if (contains(root, cache)) {
		throw new Error("The runtime cache must be outside the package directory so Pi updates cannot erase it");
	}
	const base = join(cache, installationIdentity(root));
	const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	const documentIdentity = digest(readFileSync(join(root, "python", "requirements.txt")));
	const chromiumIdentity = String(manifest.dependencies.playwright);
	return {
		root, cache, base, documentIdentity, chromiumIdentity,
		get documents() { return selectedRuntime(base, "documents", documentIdentity); },
		get python() { return runtimePython(this.documents); },
		get chromium() { return selectedRuntime(base, "chromium", chromiumIdentity); },
		worker: join(root, "python", "document_worker.py"),
	};
}

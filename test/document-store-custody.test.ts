import { afterEach, expect, test, vi } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile, lstat } from "node:fs/promises";
import { closeSync, openSync } from "node:fs";
import { nativeLocks, nativeLockPath } from "../src/native-locks.js";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DocumentLibrary } from "../src/document-library.js";
import type { DocumentEmbeddingClient } from "../src/document-embedding.js";
import type { RetainedPdfRequest, RetainedPdfResult } from "../src/document-worker.js";
import type { DocumentLayoutPage } from "../src/document-layout.js";

const roots: string[] = [], libraries: DocumentLibrary[] = [];
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const native = nativeLocks();
const nativePath = nativeLockPath();
const gates: Array<() => void> = [];
function barrier() {
	let enter!: () => void, release!: () => void;
	const entered = new Promise<void>(resolve => { enter = resolve; });
	const ready = new Promise<void>(resolve => { release = resolve; });
	gates.push(release);
	return { entered, release, async hold(signal?: AbortSignal) {
		enter();
		if (!signal) return ready;
		signal.throwIfAborted();
		await new Promise<void>((resolve, reject) => {
			const abort = () => reject(signal.reason);
			signal.addEventListener("abort", abort, { once: true });
			void ready.then(() => { signal.removeEventListener("abort", abort); resolve(); });
		});
	} };
}
afterEach(async () => {
	gates.splice(0).forEach(release => release());
	await Promise.all(libraries.splice(0).map(library => library.stop()));
	await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
async function fixture() {
	const directory = await mkdtemp(join(tmpdir(), "pi-store-custody-")); roots.push(directory);
	const text = "Immutable qualification and evidence";
	const fetch = vi.fn(async (url: string) => new Response(url.endsWith("pdf") ? "%PDF-fixture" : text, { headers: { "content-type": url.endsWith("pdf") ? "application/pdf" : "text/plain" } }));
	const worker = {
		layoutProfile: "layout-fixture",
		file: vi.fn(async (path: string, request: RetainedPdfRequest, _signal?: AbortSignal): Promise<RetainedPdfResult> => {
			expect(await readFile(path, "utf8")).toBe("%PDF-fixture");
			if (request.operation === "inventory") return { total_pages: 1, warnings: [] };
			if (request.operation === "render") return { total_pages: 1, warnings: [], image: { page: 1, width: 1, height: 1, data: "AAAA", mimeType: "image/png" } };
			return { total_pages: 1, page: 1, text, start: 0, end: text.length, total_chars: text.length, revision: hash(text), method: request.operation === "ocr" ? "ocr" : "text", warnings: [] };
		}),
		layout: vi.fn(async (path: string, page: number, _signal?: AbortSignal): Promise<DocumentLayoutPage> => {
			expect(await readFile(path, "utf8")).toBe("%PDF-fixture");
			return { page, width: 10, height: 10, profile: "layout-fixture", coordinate_system: "pdf_canvas_top_left", blocks: [{ id: "body", kind: "paragraph", text, provenance: "native", related_ids: [] }], warnings: [] };
		}),
	};
	const embedding: DocumentEmbeddingClient = {
		profile: "embedding-fixture", dimensions: 2,
		embedText: vi.fn(async (texts: string[], _kind: "document" | "query", _signal?: AbortSignal) => texts.map(() => [0, 1])),
		embedImage: vi.fn(async () => [0, 1]),
	};
	function construct() {
		const library = new DocumentLibrary({ directory }, fetch, worker, embedding); libraries.push(library); return library;
	}
	const library = construct();
	const receipt = await library.prepare({ request_key: "ready", url: "https://example.org/ready", views: ["text", "semantic"] });
	return { directory, library, construct, fetch, worker, embedding, text, id: receipt.source_id as string };
}
async function readyWork(f: Awaited<ReturnType<typeof fixture>>) {
	// Same registration is also independent of its long writer/query work.
	const results = await Promise.all([
		f.library.read({ source_id: f.id }), f.construct().read({ source_id: f.id }), f.construct().read({ source_id: f.id }),
		f.construct().search({ source_ids: [f.id], query: "qualification", mode: "literal" }),
		f.library.prepare({ action: "inspect" }),
	]);
	expect(results[0]).toMatchObject({ details: { text: f.text, anchor: { revision: hash(f.text) } } });
	expect(results[3]).toMatchObject({ results: [expect.objectContaining({ anchor: expect.objectContaining({ revision: hash(f.text) }) })] });
	expect(results[4]).toMatchObject({ sources: expect.arrayContaining([expect.objectContaining({ source_id: f.id })]) });
}
for (const effect of ["acquisition", "ocr", "layout", "document encoding", "query encoding"] as const) {
	test(`committed reads, literal search and inventory finish before unrelated ${effect} barrier`, async () => {
		const f = await fixture(), gate = barrier();
		let operation: Promise<unknown>;
		if (effect === "acquisition") {
			f.fetch.mockImplementationOnce(async () => { await gate.hold(); return new Response("different source", { headers: { "content-type": "text/plain" } }); });
			operation = f.library.prepare({ request_key: "other", url: "https://example.org/other" });
		} else if (effect === "query encoding" || effect === "document encoding") {
			vi.mocked(f.embedding.embedText).mockImplementationOnce(async (texts, _kind, signal) => { await gate.hold(signal); return texts.map(() => [0, 1]); });
			operation = effect === "query encoding" ? f.library.search({ source_ids: [f.id], query: "question", mode: "semantic" }) : f.library.prepare({ request_key: "other", url: "https://example.org/pdf", views: ["semantic"] });
		} else {
			const pdf = await f.library.prepare({ request_key: "pdf", url: "https://example.org/pdf" });
			if (effect === "ocr") {
				const original = f.worker.file.getMockImplementation()!;
				f.worker.file.mockImplementationOnce(async (path, request, signal) => { await gate.hold(signal); return original(path, request, signal); });
			} else {
				const original = f.worker.layout.getMockImplementation()!;
				f.worker.layout.mockImplementationOnce(async (path, page, signal) => { await gate.hold(signal); return original(path, page, signal); });
			}
			operation = f.library.prepare({ request_key: "other", source_id: pdf.source_id as string, views: [effect === "ocr" ? "ocr" : "structure"] });
		}
		await gate.entered;
		const calls = [f.fetch.mock.calls.length, f.worker.file.mock.calls.length, f.worker.layout.mock.calls.length];
		await readyWork(f);
		expect([f.fetch.mock.calls.length, f.worker.file.mock.calls.length, f.worker.layout.mock.calls.length]).toEqual(calls);
		gate.release(); await operation;
	});
}

test("writer waits abortably across registrations without recording keys/effects; cancellation is local", async () => {
	const f = await fixture(), gate = barrier();
	f.fetch.mockImplementationOnce(async () => { await gate.hold(); return new Response("other", { headers: { "content-type": "text/plain" } }); });
	const holder = f.library.prepare({ request_key: "holder", url: "https://example.org/other" }); await gate.entered;
	const saved = await readFile(join(f.directory, "catalog.json")), calls = f.fetch.mock.calls.length;
	const queuedLibrary = f.construct(), controller = new AbortController();
	const queued = queuedLibrary.prepare({ request_key: "cancelled", url: "https://example.org/cancelled" }, controller.signal);
	controller.abort(new Error("only queued registration cancelled"));
	await expect(queued).rejects.toThrow("only queued registration cancelled");
	expect(await readFile(join(f.directory, "catalog.json"))).toEqual(saved); expect(f.fetch).toHaveBeenCalledTimes(calls);
	await queuedLibrary.stop(); expect(f.library.hasActiveEffect()).toBe(true); await readyWork(f);
	const next = f.construct().prepare({ request_key: "next", url: "https://example.org/next" });
	gate.release(); await holder; expect(await next).toMatchObject({ status: "complete" });
	expect((await f.construct().prepare({ action: "inspect" })).preparations).not.toContain("cancelled");
});

interface LibraryInternals {
	readOwned(name: string, control?: boolean): Promise<string>;
	publish(name: string, content: string | Uint8Array): Promise<void>;
	custody(name: string, mode: string, signal: AbortSignal, deadline: number, opportunistic?: boolean): Promise<(() => Promise<void>) | undefined>;
}
const internals = (library: DocumentLibrary) => library as unknown as LibraryInternals;
for (const pathKind of ["fragment", "layout", "vector", "original"] as const) {
	test(`release protects delayed ${pathKind} file access until its reader settles`, async () => {
		const f = await fixture();
		const pdf = await f.library.prepare({ request_key: "pdf", url: "https://example.org/pdf", views: ["text", "semantic"] });
		await f.library.prepare({ request_key: "layout", source_id: pdf.source_id as string, views: ["structure"] });
		const id = pdf.source_id as string;
		const manifest = JSON.parse(await readFile(join(f.directory, "catalog.json"), "utf8"));
		const source = manifest.sources[id], reader = f.construct(), gate = barrier();
		let protectedFile: string, read: Promise<unknown>;
		if (pathKind === "original") {
			protectedFile = source.file;
			const original = f.worker.file.getMockImplementation()!;
			f.worker.file.mockImplementationOnce(async (path, request, signal) => { await gate.hold(signal); return original(path, request, signal); });
			read = reader.read({ source_id: id, include_images: true });
		} else {
			protectedFile = pathKind === "fragment" ? source.pages["text-1"].fragments[0].file : pathKind === "vector" ? source.pages["text-1"].vectors["embedding-fixture"][0].file : Object.keys(source.layouts)[0] + ".layout";
			const original = internals(reader).readOwned.bind(reader);
			internals(reader).readOwned = async (name, control) => { if (name === protectedFile) await gate.hold(); return original(name, control); };
			read = pathKind === "vector" ? reader.search({ source_ids: [id], query: "qualification", mode: "semantic" }) : reader.read({ source_id: id, ...(pathKind === "layout" ? { metadata: "full" as const } : {}) });
		}
		await gate.entered;
		let released = false; const release = f.construct().prepare({ action: "release", source_id: id }).then(result => { released = true; return result; });
		await readyWork(f); expect(released).toBe(false);
		expect(await readFile(join(f.directory, protectedFile))).not.toHaveLength(0);
		gate.release(); await read; expect(await release).toMatchObject({ status: "released" });
		await expect(readFile(join(f.directory, protectedFile))).rejects.toMatchObject({ code: "ENOENT" });
		await expect(f.construct().read({ source_id: id })).rejects.toThrow("released source");
	});
}

test("publication leaves an old catalogue snapshot coherent; pinned orphans remain physical quota", async () => {
	const f = await fixture(), reader = f.construct(), gate = barrier();
	const original = internals(reader).readOwned.bind(reader);
	internals(reader).readOwned = async (name, control) => { const bytes = await original(name, control); if (name === "catalog.json") await gate.hold(); return bytes; };
	const inventory = reader.prepare({ action: "inspect" }); await gate.entered;
	const orphan = `${"f".repeat(64)}.vector`; await writeFile(join(f.directory, orphan), "retained pinned orphan");
	await f.library.prepare({ request_key: "published", url: "https://example.org/pdf" });
	expect(await readFile(join(f.directory, orphan), "utf8")).toBe("retained pinned orphan");
	const observation = await f.construct().prepare({ action: "inspect" });
	let physical = 0; for (const name of await readdir(f.directory)) physical += (await lstat(join(f.directory, name))).size;
	expect(observation.bytes).toBe(physical);
	gate.release(); const old = await inventory; expect(old.sources).toHaveLength(1); expect(old.preparations).toEqual(["ready"]);
	await f.library.prepare({ action: "resume", request_key: "ready" }); await expect(readFile(join(f.directory, orphan))).rejects.toMatchObject({ code: "ENOENT" });
});

test("pinned orphan bytes can refuse a writer without losing earlier evidence or claiming reclaimed capacity", async () => {
	const f = await fixture(), reader = f.construct(), gate = barrier();
	const original = internals(reader).readOwned.bind(reader);
	internals(reader).readOwned = async (name, control) => { const bytes = await original(name, control); if (name === "catalog.json") await gate.hold(); return bytes; };
	const read = reader.read({ source_id: f.id }); await gate.entered;
	const initial = (await f.construct().prepare({ action: "inspect" })).bytes as number;
	const orphan = `${"e".repeat(64)}.vector`; await writeFile(join(f.directory, orphan), "p".repeat(10_000));
	const bounded = new DocumentLibrary({ directory: f.directory, maxBytes: initial + 5000, maxSourceBytes: 1000 }, f.fetch, f.worker); libraries.push(bounded);
	await expect(bounded.prepare({ request_key: "quota-refused", url: "https://example.org/other" })).rejects.toThrow("document_storage_limit");
	expect(f.fetch).toHaveBeenCalledTimes(1);
	expect((await f.construct().prepare({ action: "inspect" })).bytes).toBe(initial + 10_000);
	expect(await readFile(join(f.directory, orphan), "utf8")).toHaveLength(10_000);
	gate.release(); expect((await read).details.text).toBe(f.text);
	await f.library.prepare({ action: "resume", request_key: "ready" });
	await expect(readFile(join(f.directory, orphan))).rejects.toMatchObject({ code: "ENOENT" });
	expect((await f.construct().read({ source_id: f.id })).details.text).toBe(f.text);
});

test("query cancellation is registration-local and index eviction joins the querying reader", async () => {
	const f = await fixture(), query = barrier(), controller = new AbortController();
	vi.mocked(f.embedding.embedText).mockImplementationOnce(async (texts, _kind, signal) => { await query.hold(signal); return texts.map(() => [0, 1]); });
	const reader = f.construct(), searching = reader.search({ source_ids: [f.id], query: "qualification", mode: "semantic" }, controller.signal);
	await query.entered;
	let evicted = false;
	const eviction = f.library.prepare({ action: "evict_index", source_id: f.id }).then(result => { evicted = true; return result; });
	await readyWork(f); expect(evicted).toBe(false);
	controller.abort(new Error("query registration cancelled")); await expect(searching).rejects.toThrow("query registration cancelled");
	expect(await eviction).toMatchObject({ status: "index_evicted", retained_evidence: true });
	expect((await f.construct().read({ source_id: f.id })).details.text).toBe(f.text);
	expect((await f.construct().search({ source_ids: [f.id], query: "qualification", mode: "literal" })).results).toHaveLength(1);
});

test("an immutable filename cannot replace bytes visible to readers", async () => {
	const f = await fixture(), catalog = JSON.parse(await readFile(join(f.directory, "catalog.json"), "utf8"));
	const name = catalog.sources[f.id].pages["text-1"].fragments[0].file;
	// Exercise actual publication inside writer custody, not an unowned test write.
	const original = internals(f.library).publish.bind(f.library);
	internals(f.library).publish = async (file, bytes) => { if (file === "catalog.json") await original(name, "changed evidence"); return original(file, bytes); };
	await expect(f.library.prepare({ request_key: "collision", source_id: f.id })).rejects.toThrow("immutable document evidence collision");
	expect(await readFile(join(f.directory, name), "utf8")).toBe(f.text);
	expect((await f.construct().read({ source_id: f.id })).details.anchor).toMatchObject({ revision: hash(f.text) });
});

test("failed custody cleanup is not quiescent and Stop retries owned cleanup", async () => {
	const f = await fixture(), original = internals(f.library).custody.bind(f.library); let failed = false;
	internals(f.library).custody = async (...args) => {
		const release = await original(...args);
		return release && (async () => { if (!failed) { failed = true; throw new Error("injected unlock failure"); } await release(); });
	};
	await expect(f.library.read({ source_id: f.id })).rejects.toThrow("injected unlock failure");
	expect(f.library.hasActiveEffect()).toBe(true);
	await expect(f.library.read({ source_id: f.id })).rejects.toThrow("cleanup failed");
	await f.library.stop(); expect(f.library.hasActiveEffect()).toBe(false);
	expect((await f.construct().read({ source_id: f.id })).details.text).toBe(f.text);
});

test("a real reclamation deletion failure retains exclusive custody through failed Stop and explicit retry", async () => {
	const f = await fixture(), manifest = JSON.parse(await readFile(join(f.directory, "catalog.json"), "utf8"));
	const vector = manifest.sources[f.id].pages["text-1"].vectors["embedding-fixture"][0].file;
	const path = join(f.directory, vector); await rm(path); await mkdir(path, { mode: 0o700 });
	await expect(f.library.prepare({ action: "release", source_id: f.id })).rejects.toThrow();
	expect(f.library.hasActiveEffect()).toBe(true);
	const fd = openSync(join(f.directory, ".evidence.lock"), "r+");
	try { expect(() => native.flockSync(fd, "shnb")).toThrow(); } finally { closeSync(fd); }
	await expect(f.library.stop()).rejects.toThrow(); expect(f.library.hasActiveEffect()).toBe(true);
	await rm(path, { recursive: true }); await f.library.stop(); expect(f.library.hasActiveEffect()).toBe(false);
	await expect(f.construct().read({ source_id: f.id })).rejects.toThrow("released source");
});

test("admission has a finite deadline without raw busy/ENOENT or effects", async () => {
	const f = await fixture(), fd = openSync(join(f.directory, ".writer.lock"), "r+"); native.flockSync(fd, "exnb");
	const clock = vi.spyOn(Date, "now"); clock.mockReturnValueOnce(1).mockReturnValue(60_002);
	try { await expect(f.library.prepare({ request_key: "deadline", url: "https://example.org/deadline" })).rejects.toThrow("document_store_admission_timeout"); }
	finally { clock.mockRestore(); closeSync(fd); }
	expect(f.fetch).toHaveBeenCalledTimes(1);
});

test("independent same-process and cross-process shared opens protect persistent native lock identity", async () => {
	const f = await fixture(), path = join(f.directory, ".evidence.lock"), a = openSync(path, "a+"), b = openSync(path, "a+");
	const script = `const fs=require('node:fs'),native=require(${JSON.stringify(nativePath)});const fd=fs.openSync(process.argv[1],'r+');try{native.flockSync(fd,process.argv[2]);console.log('acquired')}catch(e){console.log(e.code);process.exitCode=2}fs.closeSync(fd)`;
	try {
		native.flockSync(a, "shnb"); native.flockSync(b, "shnb");
		expect(spawnSync(process.execPath, ["-e", script, path, "shnb"], { encoding: "utf8" }).status).toBe(0);
		expect(spawnSync(process.execPath, ["-e", script, path, "exnb"], { encoding: "utf8" }).status).toBe(2);
		const c = openSync(path, "r+"); try { expect(() => native.flockSync(c, "exnb")).toThrow(); } finally { closeSync(c); }
	} finally { closeSync(a); closeSync(b); }
	const info = await lstat(path), exclusive = openSync(path, "r+"); try { native.flockSync(exclusive, "exnb"); } finally { closeSync(exclusive); }
	expect((await lstat(path)).ino).toBe(info.ino);
});

test.skipIf(process.platform === "win32")("explicit inherited open-description custody survives parent close until descendant close (not automatic worker inheritance)", async () => {
	const f = await fixture(), path = join(f.directory, ".evidence.lock"), fd = openSync(path, "a+"); native.flockSync(fd, "shnb");
	const child = spawn(process.execPath, ["-e", "process.stdout.write('ready\\n');process.stdin.resume();process.stdin.on('end',()=>process.exit(0))"], { stdio: ["pipe", "pipe", "pipe", fd] });
	try {
		await new Promise<void>((resolve, reject) => { child.stdout.once("data", () => resolve()); child.once("error", reject); });
		closeSync(fd);
		const other = openSync(path, "r+"); try { expect(() => native.flockSync(other, "exnb")).toThrow(); } finally { closeSync(other); }
		const exit = new Promise<void>(resolve => child.once("exit", () => resolve())); child.stdin.end(); await exit;
		const unlocked = openSync(path, "r+"); try { native.flockSync(unlocked, "exnb"); } finally { closeSync(unlocked); }
	} finally { if (child.exitCode === null) { const exit = new Promise<void>(resolve => child.once("exit", () => resolve())); child.kill("SIGKILL"); await exit; } }
});

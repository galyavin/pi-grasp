import { createServer, type Server, type ServerResponse } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import { createLocalEmbeddingClient } from "../src/document-embedding.js";
import { DocumentLibrary } from "../src/document-library.js";
import { documentTools } from "../src/document-tools.js";

const servers: Server[] = [], libraries: DocumentLibrary[] = [], roots: string[] = [];
const vector = Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0);
afterEach(async () => {
	await Promise.all(libraries.splice(0).map(async library => { await library.stop(); expect(library.hasActiveEffect()).toBe(false); }));
	await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) => {
		server.close(error => error ? reject(error) : resolve()); server.closeAllConnections();
	})));
	await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
	vi.restoreAllMocks();
});

// Control deadline signals, not inference or fetch: real loopback HTTP still
// owns the pending response/body and observes cancellation. No wall-clock wait
// or installed/native latency claim is made by these fixture tests.
function deadlines() {
	const budgets: { ms: number; controller: AbortController }[] = [];
	vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
		const controller = new AbortController(); budgets.push({ ms, controller }); return controller.signal;
	});
	return { budgets, expireThrough(ms: number) {
		for (const budget of budgets) if (budget.ms <= ms) budget.controller.abort(new DOMException("fixture deadline", "TimeoutError"));
	} };
}
async function encoder() {
	const calls: { input: unknown[]; response: ServerResponse; closed: boolean; finish: () => void }[] = [];
	const server = createServer(async (request, response) => {
		const parts: Buffer[] = []; for await (const chunk of request) parts.push(chunk);
		const { input } = JSON.parse(Buffer.concat(parts).toString("utf8")) as { input: unknown[] };
		// Deliver headers and an incomplete body immediately. Neither is a vector.
		response.writeHead(200, { "content-type": "application/json", connection: "close" }); response.write('{"data":');
		const call = { input, response, closed: false, finish: () => response.end(JSON.stringify(input.map((_, index) => ({ index, embedding: vector }))) + "}") };
		response.on("close", () => { call.closed = true; }); calls.push(call);
	}); servers.push(server);
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	const endpoint = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
	return { endpoint, profile: "fixed-weights-runtime-projection", calls, async next(index: number) {
		await vi.waitFor(() => expect(calls.length).toBeGreaterThan(index)); return calls[index]!;
	} };
}

test("default page vision survives the text deadline but completes only after a valid response body", async () => {
	const clock = deadlines(), e = await encoder(), client = createLocalEmbeddingClient(e);
	let complete = false;
	const image = client.embedImage("aGVsbG8=").then(result => { complete = true; return result; });
	const call = await e.next(0);
	expect(clock.budgets.map(b => b.ms)).toEqual([120_000]);
	expect(call.input).toEqual([{ content: [{ type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } }] }]);
	clock.expireThrough(30_000); expect(complete).toBe(false); expect(call.closed).toBe(false);
	call.finish(); expect(await image).toEqual(vector); expect(complete).toBe(true);
	const text = client.embedText(["query"], "query"), rejected = expect(text).rejects.toMatchObject({ name: "TimeoutError" });
	const textCall = await e.next(1); expect(clock.budgets.map(b => b.ms)).toEqual([120_000, 30_000]);
	clock.expireThrough(30_000); await rejected; await vi.waitFor(() => expect(textCall.closed).toBe(true));
});

test.each(["image deadline", "caller cancellation"])("%s aborts pending image HTTP without producing a vector", async reason => {
	const clock = deadlines(), e = await encoder(), client = createLocalEmbeddingClient(e), caller = new AbortController();
	const operation = client.embedImage("aGVsbG8=", caller.signal), rejected = expect(operation).rejects.toMatchObject({ name: reason === "image deadline" ? "TimeoutError" : "AbortError" });
	const call = await e.next(0);
	if (reason === "image deadline") clock.expireThrough(120_000); else caller.abort();
	await rejected; await vi.waitFor(() => expect(call.closed).toBe(true));
});

test("explicit budgets remain frozen for text and image without changing vector identity", async () => {
	const clock = deadlines(), e = await encoder(), configuration = { ...e, timeoutMs: 15_000 };
	const client = createLocalEmbeddingClient(configuration); configuration.timeoutMs = 120_000;
	expect(client.profile).toBe(createLocalEmbeddingClient(e).profile);
	for (const kind of ["text", "image"] as const) {
		const operation = kind === "text" ? client.embedText(["document"], "document") : client.embedImage("aGVsbG8=");
		const rejected = expect(operation).rejects.toMatchObject({ name: "TimeoutError" });
		const call = await e.next(kind === "text" ? 0 : 1);
		expect(clock.budgets.at(-1)?.ms).toBe(15_000); clock.expireThrough(15_000); await rejected;
		await vi.waitFor(() => expect(call.closed).toBe(true));
	}
	for (const timeoutMs of [0, -1, 1.5, 120_001, NaN, Infinity]) expect(() => createLocalEmbeddingClient({ ...e, timeoutMs })).toThrow("timeout");
});

async function preparationFixture(timeoutMs?: number) {
	const clock = deadlines(), e = await encoder(), root = await mkdtemp(join(tmpdir(), "pi-image-budget-")); roots.push(root);
	const file = join(root, "one-page.pdf"), original = "%PDF-one-page-fixture", text = "RED SQUARE with retained evidence";
	await writeFile(file, original);
	const worker = { file: vi.fn(async (_file: string, request: { operation: string }) => {
		if (request.operation === "inventory") return { total_pages: 1, warnings: [] };
		if (request.operation === "render") return { total_pages: 1, warnings: [], image: { page: 1, width: 1, height: 1, data: "aGVsbG8=", mimeType: "image/png" as const } };
		return { total_pages: 1, warnings: [], page: 1, method: "text" as const, text, start: 0, end: text.length, total_chars: text.length, revision: createHash("sha256").update(text).digest("hex") };
	}) };
	const directory = join(root, "store");
	const library = new DocumentLibrary({ directory, localRoots: [root], allowedViews: ["text", "semantic", "visual"] },
		async () => { throw new Error("no remote acquisition allowed"); }, worker, createLocalEmbeddingClient({ ...e, timeoutMs })); libraries.push(library);
	const tool = documentTools(() => library).find(tool => tool.name === "document_prepare")!;
	const prepare = () => tool.execute("fixture", { request_key: "visual", file, pages: [1], views: ["text", "semantic", "visual"] }, undefined, undefined, undefined!);
	return { clock, e, library, directory, original, prepare };
}

test("document_prepare retains truthful missing visual coverage until slow image completion; retrieval is visual, not lexical", async () => {
	const f = await preparationFixture();
	let complete = false;
	const preparing = f.prepare().then(result => { complete = true; return result; });
	(await f.e.next(0)).finish(); // semantic text completed before image work
	const image = await f.e.next(1);
	expect(f.clock.budgets.map(b => b.ms)).toEqual([60_000, 30_000, 120_000]);
	f.clock.expireThrough(30_000);
	expect(complete).toBe(false);
	expect(await f.library.prepare({ action: "inspect" })).toMatchObject({ sources: [{ coverage: { semantic_blocks: 1, visual_pages: 0 } }] });
	image.finish(); const result = (await preparing).details;
	expect(result).toMatchObject({ status: "complete", coverage: { native_complete_pages: 1, semantic_blocks: 1, visual_pages: 1 }, available_coverage: { visual: { document_complete: true } } });
	const source_id = result.source_id as string;
	const searching = f.library.search({ source_ids: [source_id], query: "red square", mode: "visual", lexical_fallback: false });
	(await f.e.next(2)).finish(); const found = await searching;
	expect(f.clock.budgets.at(-1)?.ms).toBe(30_000);
	expect(found).toMatchObject({ retrieval_methods: ["visual"], results: [{ source_id }] });
	const read = await f.library.read({ source_id, pages: [1] }); expect(read.details.text).toContain("RED SQUARE");
	const catalogue = JSON.parse(await readFile(join(f.directory, "catalog.json"), "utf8")) as { sources: Record<string, { file: string }> };
	expect(await readFile(join(f.directory, catalogue.sources[source_id]!.file), "utf8")).toBe(f.original);
	await f.library.stop(); expect(f.library.hasActiveEffect()).toBe(false);
});

test("Stop joins pending visual preparation and cancels its HTTP body without committing visual coverage", async () => {
	const f = await preparationFixture(), preparing = f.prepare(), rejected = expect(preparing).rejects.toThrow("document library stopped");
	(await f.e.next(0)).finish(); const image = await f.e.next(1);
	expect(f.library.hasActiveEffect()).toBe(true);
	await f.library.stop(); await rejected; expect(f.library.hasActiveEffect()).toBe(false);
	await vi.waitFor(() => expect(image.closed).toBe(true));
	const catalogue = JSON.parse(await readFile(join(f.directory, "catalog.json"), "utf8")) as { sources: Record<string, { visual: Record<string, unknown> }> };
	expect(Object.values(catalogue.sources)).toHaveLength(1);
	expect(Object.values(catalogue.sources)[0]!.visual).toEqual({});
});

test("an enclosing preparation deadline still ends image work with truthful resumable coverage", async () => {
	const f = await preparationFixture(), preparing = f.prepare();
	(await f.e.next(0)).finish(); const image = await f.e.next(1);
	// The 120s client budget does not override the unchanged 60s work budget.
	f.clock.expireThrough(60_000); const result = (await preparing).details;
	expect(result).toMatchObject({ status: "more", resume: { action: "resume", request_key: "visual" }, coverage: { native_complete_pages: 1, semantic_blocks: 1, visual_pages: 0 } });
	await vi.waitFor(() => expect(image.closed).toBe(true));
	const resume = f.library.prepare({ action: "resume", request_key: "visual" });
	(await f.e.next(2)).finish(); expect(await resume).toMatchObject({ status: "complete", coverage: { visual_pages: 1 } });
});

test("an explicit shorter image budget still blocks preparation until explicit retry", async () => {
	const f = await preparationFixture(30_000), preparing = f.prepare();
	(await f.e.next(0)).finish(); const image = await f.e.next(1);
	f.clock.expireThrough(30_000); const result = (await preparing).details;
	expect(result).toMatchObject({ status: "blocked", coverage: { native_complete_pages: 1, semantic_blocks: 1, visual_pages: 0 }, errors: [{ unit: "visual_dependency" }, { unit: "visual-1" }] });
	await vi.waitFor(() => expect(image.closed).toBe(true));
	expect((await f.library.prepare({ action: "resume", request_key: "visual" })).status).toBe("blocked");
	expect(f.e.calls).toHaveLength(2);
	const retry = f.library.prepare({ action: "resume", request_key: "visual", retry_failed: true });
	(await f.e.next(2)).finish(); expect(await retry).toMatchObject({ status: "complete", coverage: { visual_pages: 1 } });
});

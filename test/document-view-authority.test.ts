import { createServer, type Server } from "node:http";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { DocumentLibrary } from "../src/document-library.js";
import { createLocalEmbeddingClient } from "../src/document-embedding.js";
import { registerSearchTools, type ResearchOwner } from "../src/host.js";
import type { DocumentView } from "../src/document-embedding.js";

const libraries: DocumentLibrary[] = [], owners: ResearchOwner[] = [], servers: Server[] = [], roots: string[] = [];
afterEach(async () => {
	await Promise.all(owners.splice(0).map(o => o.shutdown()));
	await Promise.all(libraries.splice(0).map(o => o.stop()));
	await Promise.all(servers.splice(0).map(s => new Promise<void>((resolve, reject) => { s.close(error => error ? reject(error) : resolve()); s.closeAllConnections(); })));
	await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
async function encoder() {
	const requests: { input: unknown[] }[] = [];
	const server = createServer(async (request, response) => {
		const parts: Buffer[] = []; for await (const chunk of request) parts.push(chunk);
		const body = JSON.parse(Buffer.concat(parts).toString("utf8")); requests.push(body);
		response.writeHead(200, { "content-type": "application/json", connection: "close" });
		response.end(JSON.stringify({ data: body.input.map((_: unknown, index: number) => ({ index, embedding: Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0) })) }));
	}); servers.push(server);
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	return { endpoint: `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`, profile: "fixed-encoder", requests };
}
async function fixture() {
	const directory = await mkdtemp(join(tmpdir(), "pi-view-grants-")); roots.push(directory);
	const e = await encoder();
	const text = "Evidence with qualifications", revision = createHash("sha256").update(text).digest("hex");
	const fetch = vi.fn(async () => new Response("%PDF-fixture", { headers: { "content-type": "application/pdf" } }));
	const worker = { file: vi.fn(async (_file: string, request: { operation: string }) => {
		if (request.operation === "inventory") return { total_pages: 1, warnings: [] };
		if (request.operation === "render") return { total_pages: 1, warnings: [], image: { page: 1, width: 1, height: 1, data: "aGVsbG8=", mimeType: "image/png" as const } };
		return { total_pages: 1, warnings: [], page: 1, text, start: 0, end: text.length, total_chars: text.length, revision, method: "text" as const };
	}) };
	const construct = (allowedViews?: readonly DocumentView[]) => {
		const library = new DocumentLibrary({ directory, allowedViews }, fetch, worker, createLocalEmbeddingClient({ ...e, allowedViews })); libraries.push(library); return library;
	};
	return { directory, e, worker, fetch, construct };
}

test("frozen preparation authority denies before acquisition/render/encoder, with no saved executable policy", async () => {
	const f = await fixture(), allowed: DocumentView[] = ["text", "ocr", "structure", "semantic"];
	const library = f.construct(allowed); allowed.push("visual");
	await expect(library.prepare({ request_key: "new", url: "https://example.org/doc", views: ["visual"] })).rejects.toThrow("frozen host grant");
	expect(f.fetch).not.toHaveBeenCalled(); expect(f.worker.file).not.toHaveBeenCalled(); expect(f.e.requests).toHaveLength(0);
	await expect(readFile(join(f.directory, "catalog.json"))).rejects.toThrow();
	const source = await library.prepare({ request_key: "text", url: "https://example.org/doc", views: ["semantic"] });
	expect(source.status).toBe("complete"); expect(f.e.requests).toHaveLength(1);
	expect((await library.search({ source_ids: [source.source_id as string], query: "Evidence", mode: "semantic" })).results).toHaveLength(1);
});
test("saved-key resume uses recorded allowed views, not new-call defaults", async () => {
	const f = await fixture(), library = f.construct(["visual"]);
	const source = await library.prepare({ request_key: "visual-only", url: "https://example.org/doc", views: ["visual"] });
	expect(source.status).toBe("complete"); const calls = f.worker.file.mock.calls.length, requests = f.e.requests.length;
	expect((await library.prepare({ action: "resume", request_key: "visual-only" })).status).toBe("complete");
	expect(f.worker.file).toHaveBeenCalledTimes(calls); expect(f.e.requests).toHaveLength(requests);
	expect((await library.search({ source_ids: [source.source_id as string], query: "diagram", mode: "visual" })).results).toHaveLength(1);
	expect(f.e.requests).toHaveLength(requests + 1);
});
test("completed saved visual preparations and cached visual vectors cannot bypass a narrower current grant", async () => {
	const f = await fixture(), seed = f.construct();
	const source = await seed.prepare({ request_key: "saved-visual", url: "https://example.org/doc", views: ["visual", "semantic"] });
	expect(source.status).toBe("complete");
	await seed.stop();
	const before = await readFile(join(f.directory, "catalog.json"), "utf8"), catalog = JSON.parse(before);
	const vector = Object.values(catalog.sources[source.source_id as string].visual)[0] as Record<string, string>;
	await writeFile(join(f.directory, vector["1"]!), "not a vector: must never be read when denied");
	const calls = f.worker.file.mock.calls.length, requests = f.e.requests.length;
	const library = f.construct(["text", "semantic", "ocr", "structure"]);
	for (const input of [
		{ request_key: "saved-visual" },
		{ action: "resume" as const, request_key: "saved-visual", retry_failed: true },
		{ action: "resume" as const, request_key: "saved-visual", views: ["text" as const] },
	]) await expect(library.prepare(input)).rejects.toThrow("visual");
	await expect(library.search({ query: "diagram", source_ids: [source.source_id as string], mode: "visual", lexical_fallback: true })).rejects.toThrow("visual");
	expect(f.worker.file).toHaveBeenCalledTimes(calls); expect(f.e.requests).toHaveLength(requests);
	expect(await readFile(join(f.directory, "catalog.json"), "utf8")).toBe(before);
	// Original evidence images are not visual embedding authority.
	expect((await library.read({ source_id: source.source_id as string, include_images: true })).images).toHaveLength(1);
	expect(f.e.requests).toHaveLength(requests);
});
test("visual retrieval with lexical fallback never consumes an ungranted semantic vector cache", async () => {
	const f = await fixture(); const source = await f.construct().prepare({ request_key: "both", url: "https://example.org/doc", views: ["semantic", "visual"] });
	const catalog = JSON.parse(await readFile(join(f.directory, "catalog.json"), "utf8"));
	const page = catalog.sources[source.source_id as string].pages["text-1"], blocks = Object.values(page.vectors)[0] as Array<{ file: string }>;
	await writeFile(join(f.directory, blocks[0]!.file), "ungranted semantic cache must not be consumed");
	const result = await f.construct(["visual", "text"]).search({ source_ids: [source.source_id as string], query: "diagram", mode: "visual", lexical_fallback: true });
	expect(result.results).toHaveLength(1); expect(result.retrieval_methods).toEqual(["visual"]);
});
test("saved blocked preparations cannot reacquire or render under a narrower grant", async () => {
	const f = await fixture(); f.fetch.mockRejectedValueOnce(new Error("network failed"));
	const blocked = await f.construct().prepare({ request_key: "blocked", url: "https://example.org/doc", views: ["visual"] });
	expect(blocked.status).toBe("blocked");
	await expect(f.construct(["text"]).prepare({ action: "resume", request_key: "blocked", retry_failed: true })).rejects.toThrow("visual");
	expect(f.fetch).toHaveBeenCalledTimes(1); expect(f.worker.file).not.toHaveBeenCalled(); expect(f.e.requests).toHaveLength(0);
});
test("semantic denial covers saved vectors, hybrid defaults and lexical fallback without endpoint effects", async () => {
	const f = await fixture();
	const source = await f.construct().prepare({ request_key: "semantic", url: "https://example.org/doc", views: ["semantic"] });
	const library = f.construct(["text", "ocr", "structure"]), requests = f.e.requests.length;
	await expect(library.prepare({ request_key: "semantic" })).rejects.toThrow("semantic");
	for (const mode of [undefined, "semantic", "hybrid"] as const) await expect(library.search({ source_ids: [source.source_id as string], query: "Evidence", mode, lexical_fallback: true })).rejects.toThrow("semantic");
	expect(f.e.requests).toHaveLength(requests);
	expect((await library.search({ source_ids: [source.source_id as string], query: "Evidence", mode: "literal" })).results).toHaveLength(1);
	expect((await library.read({ source_id: source.source_id as string })).details.text).toContain("qualifications");
});
test("unsupported saved views and oversized catalogues stay non-executable without endpoint effects", async () => {
	const f = await fixture();
	await f.construct().prepare({ request_key: "saved", url: "https://example.org/doc", views: ["text"] });
	const path = join(f.directory, "catalog.json"), catalog = JSON.parse(await readFile(path, "utf8"));
	catalog.preparations.saved.views = ["unsupported-view"];
	const raw = JSON.stringify(catalog); await writeFile(path, raw);
	const library = f.construct();
	await expect(library.prepare({ action: "resume", request_key: "saved", retry_failed: true })).rejects.toThrow("invalid document views");
	expect(await readFile(path, "utf8")).toBe(raw); expect(f.e.requests).toHaveLength(0);
	const calls = f.worker.file.mock.calls.length;
	const handle = await open(path, "r+"); try { await handle.truncate(16_000_001); } finally { await handle.close(); }
	await expect(library.prepare({ action: "resume", request_key: "saved" })).rejects.toThrow("authority-check byte bound");
	expect(f.worker.file).toHaveBeenCalledTimes(calls); expect(f.fetch).toHaveBeenCalledTimes(1); expect(f.e.requests).toHaveLength(0);
});
test("endpoint client rejects typed images before HTTP; defaults retain actual image capability", async () => {
	const e = await encoder(), allowed: DocumentView[] = ["semantic"];
	const restricted = createLocalEmbeddingClient({ ...e, allowedViews: allowed }); allowed.push("visual");
	await expect(restricted.embedImage("aGVsbG8=")).rejects.toThrow("visual"); expect(e.requests).toHaveLength(0);
	await restricted.embedText(["text"], "document"); expect(e.requests[0]?.input).toEqual(["title: none | text: text"]);
	await createLocalEmbeddingClient(e).embedImage("aGVsbG8=");
	expect(e.requests[1]?.input).toEqual([{ content: [{ type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } }] }]);
	const visualOnly = createLocalEmbeddingClient({ ...e, allowedViews: ["visual"] });
	expect(() => visualOnly.embedText(["doc"], "document")).toThrow("semantic");
	await visualOnly.embedText(["diagram"], "query"); expect(e.requests).toHaveLength(3);
});
test("a narrower endpoint grant also denies cached visual retrieval without disabling text reads", async () => {
	const f = await fixture(); const source = await f.construct().prepare({ request_key: "cached", url: "https://example.org/doc", views: ["visual"] });
	const requests = f.e.requests.length, tools = new Map<string, ToolDefinition<any, any>>();
	const owner = registerSearchTools({ registerTool: (tool: ToolDefinition<any, any>) => tools.set(tool.name, tool), on: () => {} } as unknown as ExtensionAPI,
		{ search: { credentials: {} }, documentLibrary: { directory: f.directory, embedding: { ...f.e, allowedViews: ["semantic"] } } }); owners.push(owner);
	const call = (name: string, input: unknown) => tools.get(name)!.execute("test", input, undefined, undefined, undefined!);
	await expect(call("document_search", { query: "diagram", source_ids: [source.source_id], mode: "visual" })).rejects.toThrow("visual");
	await expect(call("document_prepare", { request_key: "cached" })).rejects.toThrow("visual");
	expect((await call("document_read", { source_id: source.source_id })).details.text).toContain("Evidence"); expect(f.e.requests).toHaveLength(requests);
});
test("ordinary Pi on mocked Windows can prepare/read local text without a document helper", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pi-standalone-text-")); roots.push(directory);
	const file = join(directory, "plain.txt"); await writeFile(file, "ordinary Pi remains independently usable");
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
	Object.defineProperty(process, "platform", { value: "win32", configurable: true });
	vi.stubEnv("PI_GRASP_DOCUMENT_STORE_DIR", join(directory, "store")); vi.stubEnv("PI_GRASP_DOCUMENT_ROOTS", directory);
	vi.stubEnv("PI_GRASP_EMBEDDING_URL", ""); vi.stubEnv("PI_GRASP_NATIVE_OWNER_HELPER_PATH", ""); vi.stubEnv("PI_GRASP_LAYOUT_PYTHON", "");
	try {
		const tools = new Map<string, ToolDefinition<any, any>>();
		const owner = registerSearchTools({ registerTool: (tool: ToolDefinition<any, any>) => tools.set(tool.name, tool), on: () => {} } as unknown as ExtensionAPI); owners.push(owner);
		const call = (name: string, input: unknown) => tools.get(name)!.execute("standalone", input, undefined, undefined, undefined!);
		const prepared = await call("document_prepare", { request_key: "text", file }); expect(prepared.details.status).toBe("complete");
		expect((await call("document_read", { source_id: prepared.details.source_id })).details.text).toContain("independently usable");
		expect((await call("document_search", { source_ids: [prepared.details.source_id], query: "ordinary", mode: "literal" })).details.results).toHaveLength(1);
		await owner.shutdown(); expect(owner.isQuiescent()).toBe(true);
	} finally { Object.defineProperty(process, "platform", platform); vi.unstubAllEnvs(); }
});
test("registered tools freeze library grants and deny saved-key/visual/hybrid bypass without root proxy", async () => {
	const f = await fixture(); const source = await f.construct().prepare({ request_key: "saved", url: "https://example.org/doc", views: ["visual", "semantic"] });
	const requests = f.e.requests.length;
	const tools = new Map<string, ToolDefinition<any, any>>(), allowedViews: DocumentView[] = ["text", "ocr", "structure"];
	const owner = registerSearchTools({ registerTool: (tool: ToolDefinition<any, any>) => tools.set(tool.name, tool), on: () => {} } as unknown as ExtensionAPI,
		{ search: { credentials: {} }, documentLibrary: { directory: f.directory, allowedViews, embedding: f.e } }); owners.push(owner);
	allowedViews.push("visual", "semantic");
	const call = (name: string, input: unknown) => tools.get(name)!.execute("test", input, undefined, undefined, undefined!);
	await expect(call("document_prepare", { action: "resume", request_key: "saved" })).rejects.toThrow("frozen host grant");
	await expect(call("document_search", { query: "diagram", source_ids: [source.source_id], mode: "visual", lexical_fallback: true })).rejects.toThrow("visual");
	await expect(call("document_search", { query: "text", source_ids: [source.source_id] })).rejects.toThrow("semantic");
	expect((await call("document_search", { query: "Evidence", source_ids: [source.source_id], mode: "literal" })).details.results).toHaveLength(1);
	expect((await call("web_read", { source_id: source.source_id })).details.text).toContain("Evidence");
	expect(f.e.requests).toHaveLength(requests);
	await owner.shutdown(); expect(owner.isQuiescent()).toBe(true);
});

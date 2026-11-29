import { afterEach, expect, test, vi } from "vitest";
import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { DocumentLibrary } from "../src/document-library.js";
import { documentTools, readRetainedDocument } from "../src/document-tools.js";
import { Check } from "typebox/value";
import { openDocumentFile } from "../src/document-input.js";

const directories: string[] = [], owners: DocumentLibrary[] = [];
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
afterEach(async () => { await Promise.all(owners.splice(0).map(o => o.stop())); await Promise.all(directories.splice(0).map(d => rm(d, { recursive: true, force: true }))); });
async function fixture(total = 100, scan = false, body?: string) {
	const directory = await mkdtemp(join(tmpdir(), "pi-document-workflow-")); directories.push(directory);
	const input = join(directory, "books"); await mkdir(input); const file = join(input, "Research book.pdf"); await writeFile(file, "%PDF-test-v1");
	const fetch = vi.fn(async () => new Response("%PDF-test-v1", { headers: { "content-type": "application/pdf" } }));
	const worker = { file: vi.fn(async (_path: string, request: any) => {
		if (request.operation === "inventory") return { total_pages: total, warnings: [], outline: [] };
		if (request.operation === "render") return { total_pages: total, warnings: [], image: { page: request.page, width: 2, height: 2, data: "aW1hZ2U=", mimeType: "image/png" as const } };
		const text = scan && request.operation === "text" ? "" : body ?? `Page ${request.page}: meaningful evidence and its qualification.`, start = request.offset ?? 0;
		return { total_pages: total, warnings: [], page: request.page, method: request.operation === "ocr" ? "ocr" as const : "text" as const, text: text.slice(start), start, end: text.length, total_chars: text.length, revision: hash(text) };
	}) };
	const embedding = { profile: "test-profile", dimensions: 2, embedText: vi.fn(async (texts: string[]) => texts.map(() => [1, 0])), embedImage: vi.fn(async () => [0, 1]) };
	const construct = (grants = [input]) => { const library = new DocumentLibrary({ directory: join(directory, "store"), localRoots: grants }, fetch, worker, embedding); owners.push(library); return library; };
	return { directory, input, file, fetch, worker, embedding, library: construct(), construct };
}
test("late-page local preparation reads only its target and is reused after input move/restart", async () => {
	const f = await fixture(457);
	const first = await f.library.prepare({ request_key: "late", file: f.file, pages: [450], views: ["text"] });
	expect(first).toMatchObject({ status: "complete", requested_scope: { pages: [450] }, total_pages: 457, origins: [{ kind: "file", location: f.file }] });
	expect(f.worker.file.mock.calls.map(([, r]) => r.operation === "inventory" ? "inventory" : r.page)).toEqual(["inventory", 450]); expect(f.fetch).not.toHaveBeenCalled();
	const read = await f.library.read({ source_id: first.source_id as string, pages: [450] });
	await rename(f.file, join(f.input, "Moved.pdf")); await f.library.stop();
	const restarted = f.construct();
	const found = await restarted.prepare({ action: "inspect", filter: "Research book" }); expect(found.sources).toHaveLength(1);
	expect((await restarted.read({ source_id: first.source_id as string, anchor: read.details.anchor as any })).details.text).toContain("Page 450");
	expect((await restarted.prepare({ action: "resume", request_key: "late" })).status).toBe("complete"); expect(f.worker.file).toHaveBeenCalledTimes(2);
});
// This integration fixture durably prepares 100 pages; allow the library work window.
test("semantic coverage survives restart and differs from full native extraction and a completed scan", async () => {
	const f = await fixture(); const source = await f.library.prepare({ request_key: "all-text", file: f.file, max_units: 256 });
	const indexed = await f.library.prepare({ request_key: "one-semantic", source_id: source.source_id as string, pages: [90], views: ["semantic"] });
	expect(indexed).toMatchObject({ status: "complete", requested_scope: { pages: [90] }, available_coverage: { text: { document_complete: true }, semantic: { profile: "test-profile", text: { document_complete: false, complete: { ranges: [[90, 90]] }, missing: { ranges: [[1, 89], [91, 100]] } } } } });
	await f.library.stop(); const restarted = f.construct(); const result = await restarted.search({ source_ids: [source.source_id as string], query: "paraphrased idea", mode: "semantic" });
	expect(result.search_scan).toMatchObject({ complete: true }); expect(result.retrieval_methods).toEqual(["semantic"]);
	expect(result.searched_coverage).toMatchObject([{ visited_pages: { semantic: { ranges: [[90, 90]] } }, available_coverage: { semantic: { text: { document_complete: false, complete: { count: 1 } } } } }]);
	const calls = f.embedding.embedText.mock.calls.length;
	await restarted.prepare({ action: "evict_index", source_id: source.source_id as string });
	expect((await restarted.read({ source_id: source.source_id as string, pages: [90] })).details.text).toContain("Page 90");
	expect((await restarted.prepare({ action: "inspect" })).sources).toMatchObject([{ available_coverage: { semantic: { text: { missing: { count: 100 } } } } }]); expect(f.embedding.embedText).toHaveBeenCalledTimes(calls);
}, 60_000);
test("scoped resumption keeps its target and visual/semantic work does not widen it", async () => {
	const f = await fixture(); const first = await f.library.prepare({ request_key: "scope", file: f.file, pages: [90, 91], views: ["semantic", "visual"], max_units: 1 });
	expect(first.status).toBe("more");
	await expect(f.library.prepare({ action: "resume", request_key: "scope", file: f.file, pages: [1], views: ["semantic", "visual"] })).rejects.toThrow("different preparation");
	for (const field of ["file", "url", "source_id"] as const) await expect(f.library.prepare({ action: "resume", request_key: "scope", [field]: "" })).rejects.toThrow("different preparation");
	const replay = await f.library.prepare({ action: "resume", request_key: "scope", file: f.file, pages: [91, 90], views: ["visual", "semantic"], max_units: 1 });
	expect(replay.requested_scope).toEqual({ pages: [90, 91] });
	const last = await f.construct().prepare({ action: "resume", request_key: "scope", max_units: 128 }); expect(last.status).toBe("complete");
	expect(new Set(f.worker.file.mock.calls.filter(([, r]) => r.operation !== "inventory").map(([, r]) => r.page))).toEqual(new Set([90, 91]));
	expect(last.available_coverage).toMatchObject({ visual: { complete: { ranges: [[90, 91]] }, missing: { count: 98 } } });
});
test("page reads use prepared OCR across all selected pages; anchors keep empty native revisions", async () => {
	const f = await fixture(3, true); const first = await f.library.prepare({ request_key: "scan", file: f.file, pages: [2, 3], views: ["ocr"] });
	const source_id = first.source_id as string;
	const result = await f.library.read({ source_id, pages: [2, 3] }); expect(result.details).toMatchObject({ method: "ocr", text: "Page 2: meaningful evidence and its qualification.", additional_pages: [{ method: "ocr", text: "Page 3: meaningful evidence and its qualification." }] });
	const native = await f.library.read({ source_id, pages: [2], text_method: "text" }); expect(native.details.text).toBe("");
	expect((await f.library.read({ source_id, anchor: native.details.anchor as any })).details).toMatchObject({ method: "text", text: "" });
	await expect(f.library.read({ source_id, anchor: native.details.anchor as any, text_method: "ocr" })).rejects.toThrow("exact revision");
	const calls = f.worker.file.mock.calls.length; await f.library.read({ source_id, pages: [2], text_method: "ocr" }); expect(f.worker.file).toHaveBeenCalledTimes(calls);
});
test("capture, reuse and duplicate origins preserve bytes/version identity and existing citations", async () => {
	const f = await fixture(1); const a = await f.library.prepare({ request_key: "file-a", file: f.file }); const anchor = (await f.library.read({ source_id: a.source_id as string })).details.anchor as any;
	const publicSource = await f.library.prepare({ request_key: "url-a", url: "https://example.org/book.pdf" }); expect(publicSource.source_id).toBe(a.source_id);
	expect(publicSource.origins).toHaveLength(2);
	await writeFile(f.file, "%PDF-test-v2"); const b = await f.library.prepare({ request_key: "file-b", file: f.file }); expect(b.source_id).not.toBe(a.source_id);
	const reuse = await f.library.prepare({ action: "resume", request_key: "file-a" }); expect(reuse.source_id).toBe(a.source_id);
	expect((await f.library.read({ source_id: a.source_id as string, anchor })).details.anchor).toEqual(anchor);
	const listing = await f.library.prepare({ action: "inspect", filter: "Research", limit: 1 }); expect(listing.matched_sources).toBe(2); expect(listing.sources).toHaveLength(1);
	const second = await f.library.prepare(listing.next as any); expect(second.sources).toHaveLength(1); expect((second.sources as any[])[0].source_id).not.toBe((listing.sources as any[])[0].source_id);
});
test("old URL-only catalogues retain their IDs, preparation signatures and anchors", async () => {
	const f = await fixture(1); const a = await f.library.prepare({ request_key: "old", url: "https://example.org/book.pdf" }); const read = await f.library.read({ source_id: a.source_id as string });
	const path = join(f.directory, "store", "catalog.json"), catalog = JSON.parse(await readFile(path, "utf8"));
	// Pin the pre-local-input URL signature, including its original property order.
	expect(catalog.preparations.old.signature).toBe("6639bb93ef98d37fe74a5d116615afeaa68ffc9a2d5e3f5856c789ff1216ef29");
	delete catalog.sources[a.source_id as string].origins; await writeFile(path, JSON.stringify(catalog));
	const restarted = f.construct(); expect((await restarted.prepare({ action: "resume", request_key: "old", url: "https://example.org/book.pdf", views: ["text"] })).source_id).toBe(a.source_id);
	expect((await restarted.read({ source_id: a.source_id as string, anchor: read.details.anchor as any })).details.text).toEqual(read.details.text); expect(f.fetch).toHaveBeenCalledTimes(1);
});
test.each(["txt", "html"])("local %s uses the same page bounds and preserves a blocked request's scope", async extension => {
	const f = await fixture(); const file = join(f.input, `one-page.${extension}`);
	await writeFile(file, extension === "html" ? "<html><body><p>Useful evidence and its qualification.</p></body></html>" : "Useful evidence and its qualification.");
	const prepared = await f.library.prepare({ request_key: "one-page", file, pages: [1] });
	expect(prepared).toMatchObject({ status: "complete", total_pages: 1, requested_scope: { pages: [1] } });
	expect((await f.library.read({ source_id: prepared.source_id as string, pages: [1] })).details.text).toContain("qualification");
	const blocked = await f.library.prepare({ request_key: "outside", file, pages: [2] });
	expect(blocked).toMatchObject({ status: "blocked", requested_scope: { pages: [2] }, errors: [{ unit: "preparation", reason: "preparation page outside retained source" }] });
	expect(await f.library.prepare({ action: "resume", request_key: "outside" })).toMatchObject({ status: "blocked", requested_scope: { pages: [2] } });
	expect(f.worker.file).not.toHaveBeenCalled(); expect(f.fetch).not.toHaveBeenCalled();
});
test("local admission rejects missing grants, out-of-root symlinks and files changed while capturing", async () => {
	const f = await fixture(1); const blocked = await f.construct([]).prepare({ request_key: "denied", file: f.file }); expect(blocked.status).toBe("blocked"); expect(JSON.stringify(blocked.errors)).toContain("not granted");
	const outside = join(f.directory, "outside.txt"); await writeFile(outside, "outside"); const link = join(f.input, "link.txt"); await symlink(outside, link);
	await expect(openDocumentFile(link, [f.input], 1000)).rejects.toThrow("outside");
	const opened = await openDocumentFile(f.file, [f.input], 1000); try { await writeFile(f.file, "%PDF-changed-later"); await expect((async () => { for await (const _chunk of opened.bytes(new AbortController().signal)) {} })()).rejects.toThrow("changed during capture"); } finally { await opened.file.close(); }
	expect(f.fetch).not.toHaveBeenCalled();
});
test("document reader and compatibility adapter share image capability disclosure", async () => {
	const f = await fixture(1); const source = await f.library.prepare({ request_key: "images", file: f.file }); const input = { source_id: source.source_id as string, pages: [1], include_images: true };
	const tool = documentTools(() => f.library).find(t => t.name === "document_read")!;
	const context = { model: { input: ["text"] } };
	const direct = await tool.execute("read", input, undefined, undefined, context as any);
	const legacy = await readRetainedDocument(f.library, input, undefined, context); expect(direct).toEqual(legacy); expect(direct.details.visual).toMatchObject({ omitted_pages: [{ reason: "model_does_not_advertise_image_input" }] });
	const image = await readRetainedDocument(f.library, input, undefined, { model: { input: ["text", "image"] } }); expect(image.content.some(c => c.type === "image")).toBe(true); expect(f.worker.file.mock.calls.filter(([, r]) => r.operation === "render")).toHaveLength(1);
});

test("public native read inputs reuse exact evidence across restart and eviction; release invalidates them", async () => {
	const f = await fixture(1), source = await f.library.prepare({ request_key: "canonical", file: f.file });
	let library = f.library;
	const tools = documentTools(() => library), search = tools.find(t => t.name === "document_search")!, read = tools.find(t => t.name === "document_read")!;
	const found = await search.execute("search", { query: "qualification", source_ids: [source.source_id as string], mode: "literal" }, undefined, undefined, undefined!);
	const hit = (found.details.results as any[])[0];
	expect(hit.read).toEqual({ anchor: hit.anchor }); expect(hit.read.source_id).toBeUndefined();
	expect(Check(JSON.parse(JSON.stringify(read.parameters)), hit.read)).toBe(true);
	const first = await read.execute("read", hit.read, undefined, undefined, undefined!);
	expect(first.details.text).toContain("qualification");
	await expect(read.execute("mismatch", { ...hit.read, source_id: `src_${"a".repeat(64)}` }, undefined, undefined, undefined!)).rejects.toThrow("same retained source");
	await expect(read.execute("missing", {}, undefined, undefined, undefined!)).rejects.toThrow("anchor or source_id");
	await library.stop(); library = f.construct();
	await library.prepare({ action: "evict_index", source_id: source.source_id as string });
	expect((await read.execute("restart", hit.read, undefined, undefined, undefined!)).details.anchor).toEqual(first.details.anchor);
	await library.prepare({ action: "release", source_id: source.source_id as string });
	await expect(read.execute("released", hit.read, undefined, undefined, undefined!)).rejects.toThrow();
	expect(f.fetch).not.toHaveBeenCalled(); expect(f.worker.file).toHaveBeenCalledTimes(2);
});

test("public continuations advance without copied page context and stop at the explicit end", async () => {
	const f = await fixture(1, false, "x".repeat(1600)), source = await f.library.prepare({ request_key: "continuation", file: f.file });
	const tool = documentTools(() => f.library).find(t => t.name === "document_read")!;
	const call = async (input: any) => {
		expect(Check(JSON.parse(JSON.stringify(tool.parameters)), input)).toBe(true);
		const result = await tool.execute("read", input, undefined, undefined, undefined!);
		expect(JSON.parse(result.content[0]!.text)).toEqual(result.details);
		return result.details;
	};
	const first = await call({ source_id: source.source_id, context: "page", max_chars: 500, end_offset: 600 });
	expect(first.anchor).toMatchObject({ start: 0, end: 500 });
	expect(first.next_read).toEqual({ anchor: expect.objectContaining({ start: 500 }), max_chars: 500, end_offset: 600 });
	expect(first.next_anchor).toBeUndefined();
	const final = await call(first.next_read);
	expect(final.anchor).toMatchObject({ start: 500, end: 600 }); expect(final.text).toHaveLength(100); expect(final.next_read).toBeUndefined();
	// Finishing this range must not imply that the retained page ended here.
	const tail = await call({ anchor: { ...(final.anchor as any), start: 600, end: undefined }, max_chars: 500 });
	expect(tail.anchor).toMatchObject({ start: 600, end: 1100 }); expect(tail.next_read).toBeDefined();
	expect(f.fetch).not.toHaveBeenCalled(); expect(f.worker.file).toHaveBeenCalledTimes(2);
});

test("additional-page continuations select their own page and get the same per-call budget", async () => {
	const f = await fixture(2, false, "x".repeat(400)), source = await f.library.prepare({ request_key: "additional", file: f.file });
	const tool = documentTools(() => f.library).find(t => t.name === "document_read")!;
	const first = await tool.execute("pages", { source_id: source.source_id as string, pages: [1, 2], max_chars: 500, end_offset: 200 }, undefined, undefined, undefined!);
	const additional = (first.details.additional_pages as any[])[0];
	expect(additional.text).toHaveLength(300);
	expect(additional.next_read).toEqual({ anchor: expect.objectContaining({ page: 2, start: 300 }), max_chars: 500 });
	const last = await tool.execute("tail", additional.next_read, undefined, undefined, undefined!);
	expect(last.details.anchor).toMatchObject({ page: 2, start: 300, end: 400 }); expect(last.details.next_read).toBeUndefined();
});

test("retrieval labels describe the returned ranking stream through missing indexes, fallback and eviction", async () => {
	const f = await fixture(1), source = await f.library.prepare({ request_key: "text", file: f.file });
	const search = documentTools(() => f.library).find(t => t.name === "document_search")!;
	const call = async (mode: "hybrid" | "semantic" | "visual", lexical_fallback?: boolean) => (await search.execute("search", { query: "meaningful", source_ids: [source.source_id as string], mode, ...(lexical_fallback ? { lexical_fallback } : {}) }, undefined, undefined, undefined!)).details;
	expect((await call("hybrid")).retrieval_methods).toEqual(["lexical"]);
	const missing = await call("semantic"); expect(missing.retrieval_methods).toEqual([]); expect(missing.results).toEqual([]); expect(missing.mode).toBe("semantic");
	await f.library.prepare({ request_key: "semantic", source_id: source.source_id as string, views: ["semantic"] });
	const hybrid = await call("hybrid"); expect(hybrid.retrieval_methods).toEqual(["lexical", "semantic"]); expect((hybrid.results as any[])[0].retrieval).toBeUndefined();
	// Visual retrieval must not consume unrelated semantic caches, even with
	// lexical fallback. Scan evidence reports only vectors actually visited.
	const visualMissing = await call("visual", true); expect(visualMissing.retrieval_methods).toEqual(["lexical"]); expect(visualMissing.results).toMatchObject([{ retrieval: "lexical" }]);
	expect(visualMissing.searched_coverage).toMatchObject([{ visited_pages: { semantic: { count: 0 }, visual: { count: 0 } } }]);
	await f.library.prepare({ request_key: "visual", source_id: source.source_id as string, views: ["visual"] });
	const visual = await call("visual", true); expect(visual.retrieval_methods).toEqual(["visual"]); expect((visual.results as any[])[0]).toMatchObject({ read: { source_id: source.source_id, pages: [1], include_images: true } }); expect((visual.results as any[])[0].retrieval).toBeUndefined();
	f.embedding.embedText.mockRejectedValueOnce(new Error("model stopped"));
	const fallback = await call("hybrid"); expect(fallback).toMatchObject({ mode: "hybrid", retrieval_methods: ["lexical"], fallback: "lexical", embedding_error: "model stopped" });
	await f.library.prepare({ action: "evict_index", source_id: source.source_id as string });
	expect((await call("hybrid")).retrieval_methods).toEqual(["lexical"]); expect((await call("semantic")).retrieval_methods).toEqual([]);
	expect(f.fetch).not.toHaveBeenCalled();
});

test("indexed and fallback hits share a limit, preserve their read actions, and keep the primary on a lexical query limit", async () => {
	const body = "Rollover index. " + "Retirement policy background. ".repeat(34) + "The rollover provision applies only after 90 days.";
	const f = await fixture(91, false, body);
	const source = await f.library.prepare({ request_key: "text", file: f.file, pages: [90, 91] });
	const source_ids = [source.source_id as string], query = "rollover provision";
	await f.library.prepare({ request_key: "one-indexed-page", source_id: source_ids[0], pages: [90], views: ["semantic", "visual"] });
	const hybrid = await f.library.search({ source_ids, query });
	expect(hybrid.results).toEqual(expect.arrayContaining([expect.objectContaining({ page: 91, preview: expect.stringContaining("only after 90 days") })]));
	for (const mode of ["semantic", "visual"] as const) {
		const primary = await f.library.search({ source_ids, query, mode });
		expect(primary.results).toMatchObject([{ page: 90 }]);
		const partial = await f.library.search({ source_ids, query, mode, lexical_fallback: true, limit: 2 });
		expect(partial.results).toMatchObject([
			{ page: 90, retrieval: mode },
			{ page: 91, retrieval: "lexical", preview: expect.stringContaining("only after 90 days") },
		]);
		const unsupported = Array.from({ length: 65 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join(" ");
		const skipped = await f.library.search({ source_ids, query: unsupported, mode, lexical_fallback: true });
		expect(skipped).toMatchObject({ search_scan: { complete: false, stop_reason: "lexical_query_limit" }, results: [{ page: 90 }] });
	}
});

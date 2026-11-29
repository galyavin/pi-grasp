import { afterEach, expect, test, vi } from "vitest";
import { mkdtemp, rm, readFile, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DocumentLibrary } from "../src/document-library.js";
import type { DocumentEmbeddingClient } from "../src/document-embedding.js";

const roots: string[] = [], owners: DocumentLibrary[] = [];
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
afterEach(async () => { await Promise.all(owners.splice(0).map(o => o.stop())); await Promise.all(roots.splice(0).map(r => rm(r, { recursive: true, force: true }))); });
async function fixture(text = "Original source. However, the guarantee applies only with clean input.", extra: { pdf?: boolean; embedding?: DocumentEmbeddingClient; maxBytes?: number; fragmentSize?: number; failPage?: number } = {}) {
	const directory = await mkdtemp(join(tmpdir(), "pi-doc-library-")); roots.push(directory);
	const fetch = vi.fn(async () => new Response(extra.pdf ? "%PDF-fixture" : text, { headers: { "content-type": extra.pdf ? "application/pdf" : "text/plain" } }));
	const worker = { file: vi.fn(async (_path: string, request: any) => {
		if (request.operation === "inventory") return { total_pages: 2, warnings: [], outline: [] };
		if (request.page === extra.failPage) throw new Error("permanent page failure");
		const start = request.offset ?? 0, end = Math.min(text.length, start + (extra.fragmentSize ?? text.length));
		return { total_pages: 2, page: request.page, text: text.slice(start, end), start, end, total_chars: text.length, revision: hash(text), method: request.operation === "ocr" ? "ocr" as const : "text" as const, warnings: [], ...(end < text.length ? { next_offset: end } : {}) };
	}) };
	const construct = () => { const owner = new DocumentLibrary({ directory, ...(extra.maxBytes ? { maxBytes: extra.maxBytes, maxSourceBytes: 1000 } : {}) }, fetch, worker, extra.embedding); owners.push(owner); return owner; };
	return { library: construct(), construct, fetch, worker, directory };
}
test("lost first reply and host restart recover locally even when the URL disappears", async () => {
	const f = await fixture();
	await f.library.prepare({ request_key: "known-before-call", url: "https://example.org/paper", views: ["text"] });
	await f.library.stop(); f.fetch.mockRejectedValue(new Error("URL disappeared"));
	const recovered = await f.construct().prepare({ action: "resume", request_key: "known-before-call" });
	expect(recovered.status).toBe("complete"); expect(f.fetch).toHaveBeenCalledTimes(1);
	const read = await f.construct().read({ source_id: recovered.source_id as string }); expect(read.details.text).toContain("only with clean input");
});
test("unknown/released recovery keys never fetch a replacement and mismatched replay is rejected", async () => {
	const f = await fixture();
	await expect(f.library.prepare({ action: "resume", request_key: "unknown", url: "https://example.org" })).rejects.toThrow("unknown request key");
	expect(f.fetch).not.toHaveBeenCalled();
	const first = await f.library.prepare({ request_key: "same", url: "https://example.org/a" });
	await expect(f.library.prepare({ request_key: "same", url: "https://example.org/b" })).rejects.toThrow("different preparation");
	await f.library.prepare({ action: "release", source_id: first.source_id as string });
	await expect(f.library.prepare({ action: "resume", request_key: "same" })).rejects.toThrow("released"); expect(f.fetch).toHaveBeenCalledTimes(1);
});
test("within-page fragments advance, literal matching crosses fragments, and failed pages stop", async () => {
	const text = "before CROSS_BOUNDARY after qualification";
	const f = await fixture(text, { pdf: true, fragmentSize: 10, failPage: 2 });
	let receipt = await f.library.prepare({ request_key: "fragments", url: "https://example.org/report", max_units: 1 });
	for (let i = 0; i < 8 && receipt.status === "more"; i++) receipt = await f.library.prepare({ action: "resume", request_key: "fragments", max_units: 1 });
	expect(receipt.status).toBe("blocked"); expect(receipt.coverage).toMatchObject({ native_complete_pages: 1 });
	const result = await f.library.search({ query: "CROSS_BOUNDARY", source_ids: [receipt.source_id as string], mode: "literal" });
	expect((result.results as any[])[0].preview).toContain("CROSS_BOUNDARY");
	const calls = f.worker.file.mock.calls.length;
	await f.library.prepare({ action: "resume", request_key: "fragments" }); expect(f.worker.file).toHaveBeenCalledTimes(calls);
});
test("oversized atomic evidence has an exact bounded text route and restart-stable anchors", async () => {
	const text = "| key | value |\n| --- | --- |\n| result | " + "A".repeat(200_050) + " END_MARKER |\n";
	const f = await fixture(text);
	const first = await f.library.prepare({ request_key: "table", url: "https://example.org/table" });
	const search = await f.library.search({ source_ids: [first.source_id as string], query: "END_MARKER", mode: "literal" });
	const hit = (search.results as any[])[0];
	const read = await f.construct().read({ source_id: first.source_id as string, anchor: hit.anchor, context: "passage", max_chars: 500 });
	expect(read.details.text).toContain("END_MARKER"); expect((read.details.text as string).length).toBeLessThanOrEqual(500);
	expect(read.details.anchor).toMatchObject({ revision: hash(text), unit: "utf16" });
});
test("semantic data and its eviction cannot erase source evidence", async () => {
	const embedding: DocumentEmbeddingClient = { profile: "qualified-test-profile", dimensions: 2, embedText: async (texts, kind) => texts.map(t => kind === "query" || t.includes("qualification") ? [0, 1] : [1, 0]), embedImage: async () => [0, 1] };
	const f = await fixture("A qualification applies to measured inputs.", { embedding });
	const source = await f.library.prepare({ request_key: "vectors", url: "https://example.org/source", views: ["text", "semantic"] });
	expect(source.status).toBe("complete");
	const found = await f.library.search({ query: "another language", source_ids: [source.source_id as string], mode: "semantic" }); expect((found.results as any[]).length).toBe(1);
	await f.library.prepare({ action: "evict_index", source_id: source.source_id as string });
	expect((await f.library.read({ source_id: source.source_id as string })).details.text).toContain("qualification");
	expect((await f.library.search({ query: "qualification", source_ids: [source.source_id as string], mode: "literal" })).results).toHaveLength(1);
});
test("model unavailability preserves literal reads and exposes a named hybrid fallback", async () => {
	const f = await fixture(); const source = await f.library.prepare({ request_key: "model-missing", url: "https://example.org", views: ["text", "semantic"] });
	expect(source.status).toBe("blocked");
	const found = await f.library.search({ query: "guarantee", source_ids: [source.source_id as string], mode: "hybrid" }); expect(found.fallback).toBe("lexical"); expect(found.embedding_error).toContain("unavailable");
	await expect(f.library.search({ query: "guarantee", source_ids: [source.source_id as string], mode: "semantic" })).rejects.toThrow("unavailable");
});
test("cancellation joins owned work and restart retains earlier commits", async () => {
	const f = await fixture("First committed page", { pdf: true });
	const first = await f.library.prepare({ request_key: "cancel", url: "https://example.org", max_units: 1 });
	f.worker.file.mockImplementationOnce(async (_p, _r, signal: any) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })));
	const controller = new AbortController(); const work = f.library.prepare({ action: "resume", request_key: "cancel" }, controller.signal);
	await vi.waitFor(() => expect(f.worker.file).toHaveBeenCalledTimes(3)); controller.abort(new Error("caller stopped"));
	await expect(work).rejects.toThrow("caller stopped"); expect(f.library.hasActiveEffect()).toBe(false);
	expect((await f.construct().read({ source_id: first.source_id as string, pages: [1] })).details.text).toBe("First committed page");
});
test("a substituted source file cannot escape the owned store", async () => {
	const f = await fixture(); const first = await f.library.prepare({ request_key: "owned", url: "https://example.org" });
	const catalog = JSON.parse(await readFile(join(f.directory, "catalog.json"), "utf8"));
	const file = catalog.sources[first.source_id as string].pages["text-1"].fragments[0].file;
	const outside = join(await mkdtemp(join(tmpdir(), "pi-doc-outside-")), "secret"); roots.push(join(outside, "..")); await writeFile(outside, "unowned");
	await rm(join(f.directory, file)); await symlink(outside, join(f.directory, file));
	await expect(f.library.read({ source_id: first.source_id as string })).rejects.toThrow("symlink"); expect(await readFile(outside, "utf8")).toBe("unowned");
});

test("quota refusal preserves earlier evidence and offers release rather than endless progress", async () => {
	const text = "retained result ".repeat(8000);
	const f = await fixture(text, { pdf: true, fragmentSize: 100000, maxBytes: 185000 });
	const receipt = await f.library.prepare({ request_key: "quota", url: "https://example.org", max_units: 1 });
	expect(receipt.coverage).toMatchObject({ text_fragments: 1 });
	const blocked = await f.library.prepare({ action: "resume", request_key: "quota", max_units: 10 });
	expect(blocked.status).toBe("blocked"); expect(JSON.stringify(blocked.errors)).toContain("document_storage_limit");
	expect((await f.construct().read({ source_id: receipt.source_id as string, max_chars: 500 })).details.text).toContain("retained result");
	const inspection = await f.library.prepare({ action: "inspect" }); expect(inspection.bytes).toBeLessThanOrEqual(185000);
	await f.library.prepare({ action: "release", source_id: receipt.source_id as string });
	expect((await f.library.prepare({ action: "inspect" })).sources).toEqual([]);
});
test("crash residue is reclaimed only for recognized uncommitted files", async () => {
	const f = await fixture(); const first = await f.library.prepare({ request_key: "recovery", url: "https://example.org" });
	const orphan = `${"e".repeat(64)}.vector`, unrelated = "user-notes.txt";
	await writeFile(join(f.directory, orphan), "unfinished vector"); await writeFile(join(f.directory, unrelated), "user asset");
	await f.construct().prepare({ action: "resume", request_key: "recovery" });
	await expect(readFile(join(f.directory, orphan))).rejects.toThrow();
	expect(await readFile(join(f.directory, unrelated), "utf8")).toBe("user asset");
	expect((await f.library.read({ source_id: first.source_id as string })).details.text).toContain("guarantee");
});
test("PDF file substitution is rejected before launching the parser", async () => {
	const f = await fixture("pdf evidence", { pdf: true }); const first = await f.library.prepare({ request_key: "pdf-owner", url: "https://example.org", max_units: 1 });
	const source = JSON.parse(await readFile(join(f.directory, "catalog.json"), "utf8")).sources[first.source_id as string];
	const outsideRoot = await mkdtemp(join(tmpdir(), "pi-unowned-pdf-")); roots.push(outsideRoot); const outside = join(outsideRoot, "secret.pdf"); await writeFile(outside, "%PDF-unowned");
	await rm(join(f.directory, source.file)); await symlink(outside, join(f.directory, source.file));
	const calls = f.worker.file.mock.calls.length;
	await expect(f.library.read({ source_id: first.source_id as string, include_images: true })).rejects.toThrow("symlink");
	expect(f.worker.file).toHaveBeenCalledTimes(calls); expect(await readFile(outside, "utf8")).toBe("%PDF-unowned");
});
test("selected retained pages share a text budget and each keeps its own source anchor", async () => {
	const f = await fixture("A".repeat(400), { pdf: true }); const source = await f.library.prepare({ request_key: "pages", url: "https://example.org" });
	const result = await f.library.read({ source_id: source.source_id as string, pages: [1, 2], max_chars: 500 });
	expect((result.details.text as string).length).toBe(400);
	expect(result.details.additional_pages).toMatchObject([{ page: 2, text: "A".repeat(100), anchor: { page: 2, start: 0, end: 100 }, next_anchor: { start: 100 } }]);
});
test("caller-known keys that resemble object prototypes remain ordinary recoverable keys", async () => {
	for (const request_key of ["constructor", "toString", "__proto__"]) {
		const f = await fixture(); const first = await f.library.prepare({ request_key, url: "https://example.org" });
		expect(first.status).toBe("complete"); expect((await f.construct().prepare({ action: "resume", request_key })).source_id).toBe(first.source_id);
		expect(f.fetch).toHaveBeenCalledTimes(1);
	}
});
test("literal result limits bound work even when millions of matches exist", async () => {
	const f = await fixture("a".repeat(2_000_000)); const source = await f.library.prepare({ request_key: "many", url: "https://example.org" });
	const found = await f.library.search({ source_ids: [source.source_id as string], query: "a", mode: "literal", limit: 1 });
	expect(found.results).toHaveLength(1); expect(found.search_scan).toMatchObject({ complete: false, stop_reason: "result_limit", candidate_blocks: 1 });
});
test("an already over-quota store can release sources through its bounded maintenance reserve", async () => {
	const f = await fixture("preserved ".repeat(10_000)); const source = await f.library.prepare({ request_key: "large", url: "https://example.org" });
	const smaller = new DocumentLibrary({ directory: f.directory, maxBytes: 8000, maxSourceBytes: 1000 }, f.fetch, f.worker); owners.push(smaller);
	expect((await smaller.prepare({ action: "inspect" })).bytes).toBeGreaterThan(8000);
	await smaller.prepare({ action: "release", source_id: source.source_id as string });
	expect((await smaller.prepare({ action: "inspect" })).bytes).toBeLessThan(8000);
});
test("ordinary concurrent contenders both succeed; obsolete custody requires explicit retired-owner cleanup", async () => {
	const f = await fixture(); await f.library.prepare({ request_key: "stale", url: "https://example.org" });
	const receipts = await Promise.all([f.construct().prepare({ action: "resume", request_key: "stale" }), f.construct().prepare({ action: "resume", request_key: "stale" })]);
	expect(receipts.map(r => r.status)).toEqual(["complete", "complete"]);
	await writeFile(join(f.directory, ".owner"), "2147483647");
	await expect(f.construct().read({ source_id: receipts[0]!.source_id as string })).rejects.toThrow("Stop all old consumers");
	expect(await readFile(join(f.directory, ".owner"), "utf8")).toBe("2147483647");
	await rm(join(f.directory, ".owner"));
	expect((await f.library.prepare({ action: "resume", request_key: "stale" })).status).toBe("complete");
});
test("a failed model dependency pauses indexing until explicit retry while native evidence stays complete", async () => {
	let unavailable = true;
	const embedText = vi.fn(async (texts: string[]) => { if (unavailable) throw new Error("model service stopped"); return texts.map(() => [0, 1]); });
	const f = await fixture("body ".repeat(2000), { pdf: true, fragmentSize: 3000, embedding: { profile: "stable", dimensions: 2, embedText, embedImage: async () => [0, 1] } });
	let receipt = await f.library.prepare({ request_key: "model-fault", url: "https://example.org", views: ["semantic"], max_units: 32 });
	expect(receipt.status).toBe("blocked"); expect(receipt.coverage).toMatchObject({ native_complete_pages: 2 }); expect(embedText).toHaveBeenCalledTimes(1);
	await f.library.prepare({ action: "resume", request_key: "model-fault" }); expect(embedText).toHaveBeenCalledTimes(1);
	unavailable = false;
	receipt = await f.library.prepare({ action: "resume", request_key: "model-fault", retry_failed: true });
	expect(receipt.status).toBe("complete"); expect((receipt.coverage as any).semantic_blocks).toBeGreaterThan(1); expect(f.fetch).toHaveBeenCalledTimes(1);
});
test("a failed directory sync after catalogue rename never deletes newly referenced source evidence", async () => {
	const f = await fixture(); const original = (f.library as any).syncDirectory.bind(f.library); let calls = 0;
	(f.library as any).syncDirectory = async () => { if (++calls === 3) throw new Error("injected post-rename directory sync failure"); await original(); };
	const first = await f.library.prepare({ request_key: "uncertain-commit", url: "https://example.org" });
	expect(first.status).toBe("blocked"); expect(first.source_id).toBeTruthy();
	const recovered = await f.construct().prepare({ action: "resume", request_key: "uncertain-commit", retry_failed: true });
	expect(recovered.status).toBe("complete"); expect(f.fetch).toHaveBeenCalledTimes(1);
	expect((await f.library.read({ source_id: first.source_id as string })).details.text).toContain("clean input");
});

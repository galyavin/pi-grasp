import { describe, expect, it, vi } from "vitest";
import { DocumentStore, DocumentStorageLimitError } from "../src/documents.js";
import { createWebReadTool } from "../src/web.js";
import { createWebCrawlTool } from "../src/web-crawl.js";

const invoke = async (tool: any, input: any, signal?: AbortSignal): Promise<any> => (await tool.execute("retention", input, signal)).details;
const page = (links = "") => `<header>${"Product navigation. ".repeat(80)}${links}</header><main><h1>Retry policy</h1><p>${"Request keys prevent duplicate execution. ".repeat(8)}</p><p>This is unavailable on the free plan.</p><pre>function retry() {\n    step();\n\n    finish();\n}</pre><table><tr><th>Tier</th><th>Retries</th></tr><tr><td>Free</td><td>None</td></tr></table></main>`;

describe("retained acquisition ownership", () => {
	it("keeps all twelve HTML crawl sources expandable, with full text and atomic evidence", async () => {
		const store = new DocumentStore();
		const links = Array.from({ length: 11 }, (_, i) => `<a href="/${i + 1}">Retry policy ${i + 1}</a>`).join("");
		const fetch = vi.fn(async () => new Response(page(links), { headers: { "content-type": "text/html" } }));
		const read = createWebReadTool(undefined, fetch, store);
		const crawl = createWebCrawlTool(store, (input, signal) => invoke(read, input, signal));
		const out = await invoke(crawl, { mode: "crawl", url: "https://example.com/", focus: "retry policy", max_pages: 12, max_total_chars: 8000 });
		expect(out.attempted_pages).toBe(12);
		for (const result of out.results) {
			expect(result.snapshot_available).toBe(true);
			expect(result.full_document_id).toBeUndefined();
			const full = await invoke(read, { document_id: result.document_id });
			expect(full.text).toContain("Product navigation.");
			expect(full.text).toContain("unavailable on the free plan");
			const focused = await invoke(read, { document_id: result.document_id, focus: "retry policy", max_chars: 4000 });
			expect(focused.text).toContain("unavailable on the free plan");
			expect(focused.text).toContain("finish();\n}\n```");
			expect(full.text).toContain("| Free | None |");
			for (const span of focused.spans) expect(focused.text.slice(span.output_start, span.output_end)).toBe(full.text.slice(span.start, span.end));
		}
		expect(fetch).toHaveBeenCalledTimes(12);
		expect(JSON.stringify(out).length).toBeLessThanOrEqual(8000);
	});
	it("preserves structured GitHub reading while choosing a single crawl representation", async () => {
		const store = new DocumentStore();
		const github = vi.fn(async () => ({ text: "Structured patch evidence", metadata: {}, links: [] }));
		const fetch = vi.fn();
		const read = createWebReadTool(undefined, fetch, store, undefined, github);
		const out = await invoke(createWebCrawlTool(store, (input, signal) => invoke(read, input, signal)), { mode: "crawl", url: "https://github.com/owner/repo/pull/1" });
		expect(out.results[0].extraction).toBe("github_api");
		expect(github).toHaveBeenCalledOnce(); expect(fetch).not.toHaveBeenCalled();
	});
	it("does not refetch HTML after a local GitHub selection error or retain a late cancelled adapter response", async () => {
		const store = new DocumentStore(), fetch = vi.fn();
		const document = { text: "Structured patch evidence", metadata: {}, links: [] };
		const github = vi.fn(async () => document);
		const reader = createWebReadTool(undefined, fetch, store, undefined, github);
		await expect(invoke(reader, { url: "https://github.com/owner/repo/pull/1", focus: "!!!" })).rejects.toThrow("searchable word");
		expect(fetch).not.toHaveBeenCalled();
		const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>(), controller = new AbortController();
		github.mockImplementationOnce(async () => { entered.resolve(); await finish.promise; return document; });
		const acquire = vi.spyOn(store, "acquire");
		const pending = invoke(reader, { url: "https://github.com/owner/repo/pull/1" }, controller.signal);
		const rejected = expect(pending).rejects.toThrow("cancel adapter");
		await entered.promise; controller.abort(new Error("cancel adapter")); finish.resolve();
		await rejected;
		expect(acquire).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
	});
	it("keeps all eight selected-read main/full pairs, including when output is compacted", async () => {
		const store = new DocumentStore();
		const read = createWebReadTool(undefined, async () => new Response(page(), { headers: { "content-type": "text/html" } }), store);
		const out = await invoke(createWebCrawlTool(store, (input, signal) => invoke(read, input, signal)), { mode: "read", urls: Array.from({ length: 8 }, (_, i) => `https://example.com/${i}`), max_total_chars: 4000 });
		for (const row of out.results) {
			expect(row.snapshot_available).toBe(true); expect(row.full_document_available).toBe(true);
			expect(store.read(row.document_id).text).not.toContain("Product navigation");
			expect(store.read(row.full_document_id).text).toContain("Product navigation");
		}
		expect(JSON.stringify(out).length).toBeLessThanOrEqual(4000);
	});
	it("does not evict evidence or expire cursors through repeated navigation under byte pressure", () => {
		const store = new DocumentStore({ documents: 16, bytes: 4500 });
		const first = store.put({ text: "Retained first source with a qualification. ".repeat(20), metadata: {} });
		const second = store.put({ text: "Second source with a needle. ".repeat(35), metadata: {} });
		expect(store.has(first)).toBe(true);
		const initial = store.read(second, { max_chars: 500 });
		for (let i = 0; i < 100; i++) store.read(second, { find_text: "needle", max_chars: 500 });
		expect(store.has(first)).toBe(true);
		const next = store.resume(String(initial.next_cursor));
		expect(next.offset).toBe(initial.next_offset);
		expect(store.resume(String(initial.next_cursor))).toEqual(next);
		const last = store.resume(String(next.next_cursor));
		expect(String(initial.text) + String(next.text) + String(last.text)).toBe("Second source with a needle. ".repeat(35));
	});
	it("atomically refuses an oversized pair or invalid initial selection without displacing existing sources", () => {
		const store = new DocumentStore({ documents: 2, bytes: 6000 });
		const prior = store.put({ text: "older retained source", metadata: {} });
		expect(() => store.acquire({ text: "main".repeat(600), metadata: {} }, {}, { text: "full".repeat(600), metadata: {} })).toThrow(DocumentStorageLimitError);
		expect(store.read(prior).text).toBe("older retained source");
		expect(() => store.acquire({ text: "new source", metadata: {} }, { focus: "!!!" }, { text: "full source", metadata: {} })).toThrow("searchable word");
		expect(store.has(prior)).toBe(true);
	});
	it("protects active results against a separate writer and releases protection after return", async () => {
		const store = new DocumentStore({ documents: 1, bytes: 10000 });
		const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>(); let id = "";
		const pending = store.withRetention(async () => {
			id = store.put({ text: "active source", metadata: {} }); entered.resolve();
			await finish.promise; return store.read(id);
		});
		await entered.promise;
		expect(() => store.put({ text: "concurrent writer", metadata: {} })).toThrow(DocumentStorageLimitError);
		expect(store.has(id)).toBe(true);
		finish.resolve(); expect((await pending).text).toBe("active source");
		store.put({ text: "later acquisition", metadata: {} });
		expect(() => store.read(id)).toThrow("document_expired");
	});
	it("stops starting selected reads on byte exhaustion and settles the sibling already in flight", async () => {
		const store = new DocumentStore({ documents: 16, bytes: 4000 });
		const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>(); const visits: string[] = [];
		const read = async ({ url }: { url: string }) => {
			visits.push(url);
			if (url.endsWith("/1")) { entered.resolve(); await finish.promise; }
			return store.acquire({ text: "x".repeat(1000), metadata: { url } }, { max_chars: 500 });
		};
		const pending = invoke(createWebCrawlTool(store, read), { mode: "read", urls: Array.from({ length: 6 }, (_, i) => `https://example.com/${i}`) });
		await entered.promise;
		await vi.waitFor(() => expect(visits).toHaveLength(3));
		finish.resolve(); const out = await pending;
		expect(out.stopped_reason).toBe("storage_limit");
		expect(out.results[0].snapshot_available).toBe(true);
		expect(out.results[1].status).toBe("not_retained");
		expect(out.results[2].status).toBe("not_retained");
		expect(out.results.slice(3).map((r: any) => r.status)).toEqual(["not_attempted", "not_attempted", "not_attempted"]);
		expect(store.read(out.results[0].document_id).total_chars).toBe(1000);
	});
	it("cleans unpublished sources on failure and closes late writes after clear", async () => {
		const store = new DocumentStore({ documents: 1, bytes: 10000 }); let id = "";
		await expect(store.withRetention(async () => { id = store.put({ text: "unpublished", metadata: {} }); throw new Error("cancelled"); })).rejects.toThrow("cancelled");
		expect(store.has(id)).toBe(false);
		const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
		const pending = store.withRetention(async () => { entered.resolve(); await finish.promise; store.put({ text: "late", metadata: {} }); });
		await entered.promise; store.clear(); finish.resolve();
		await expect(pending).rejects.toThrow("scope is closed");
		expect(store.read(store.put({ text: "next session", metadata: {} })).text).toBe("next session");
	});
	it("joins cancelled crawl reads before discarding their unpublished sources and releasing admission", async () => {
		const store = new DocumentStore({ documents: 2, bytes: 10000 });
		let seed = "", active = 0;
		const read = async ({ url }: { url: string }, signal?: AbortSignal) => {
			if (url === "https://example.com/") {
				const out = store.acquire({ text: "Seed evidence", metadata: { url }, links: [1, 2].map((n) => ({ url: `https://example.com/${n}`, text: "child", kind: "link" as const })) }, {});
				seed = String(out.document_id); return out;
			}
			active++;
			try { await new Promise<void>((_resolve, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true })); }
			finally { active--; }
			return {};
		};
		const crawl = createWebCrawlTool(store, read), controller = new AbortController();
		const pending = invoke(crawl, { mode: "crawl", url: "https://example.com/" }, controller.signal);
		const rejected = expect(pending).rejects.toThrow("stop crawl");
		await vi.waitFor(() => expect(active).toBe(2));
		expect(store.has(seed)).toBe(true);
		controller.abort(new Error("stop crawl")); await rejected;
		expect(active).toBe(0); expect(store.has(seed)).toBe(false);
		const next = await invoke(crawl, { mode: "crawl", url: "https://example.com/", max_pages: 1 });
		expect(next.results[0].snapshot_available).toBe(true);
	});
	it("round-trips a maximum escaped selection in a signed cursor without accepting appended fields", () => {
		const store = new DocumentStore();
		const query = '"'.repeat(500), text = query + "a".repeat(1500) + query;
		const id = store.put({ text, metadata: {} });
		const first = store.read(id, { find_text: query, max_chars: 500 });
		expect(String(first.next_cursor).length).toBeLessThanOrEqual(8192);
		expect(store.resume(String(first.next_cursor)).document_id).toBe(id);
		expect(() => store.resume(String(first.next_cursor) + ".extra")).toThrow("invalid_cursor");
	});
});

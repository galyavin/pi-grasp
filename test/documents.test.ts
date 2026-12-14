import { describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { DocumentStore, prepareHtml } from "../src/documents.js";
import { createWebReadTool, reduceDocument } from "../src/web.js";
import { createWebCrawlTool } from "../src/web-crawl.js";
import { PublicWebClient } from "../src/public-web.js";

async function invoke(tool: { execute: (...args: never[]) => unknown }, input: unknown, signal?: AbortSignal): Promise<Record<string, any>> {
	const result = await tool.execute(...["test", input, signal, undefined, {}] as never[]) as { details: Record<string, any> };
	return result.details;
}

describe("session document navigation", () => {
	it("returns an empty document as an empty complete view", () => {
		const store = new DocumentStore();
		const id = store.put({ text: "", metadata: {} });
		expect(store.read(id)).toMatchObject({ text: "", spans: [], truncated: false });
	});
	it("keeps cursors usable through repeated navigation without retaining view arrays", () => {
		const store = new DocumentStore({ documents: 4, bytes: 3000 });
		const id = store.put({ text: "a".repeat(600), metadata: {} });
		const first = store.read(id, { max_chars: 500 });
		for (let i = 0; i < 30; i++) store.read(id, { max_chars: 500 });
		expect(store.resume(String(first.next_cursor)).text).toBe("a".repeat(100));
		expect(store.read(id).text).toBe("a".repeat(600));
	});
	it("continues the original bytes without another acquisition, while URL reads are fresh", async () => {
		const fetcher = vi.fn(async () => new Response(fetcher.mock.calls.length === 1 ? "a".repeat(1600) : "changed", { headers: { "content-type": "text/plain" } }));
		const tool = createWebReadTool(undefined, fetcher);
		const first = await invoke(tool, { url: "https://example.com", max_chars: 500 });
		const next = await invoke(tool, { cursor: first.next_cursor });
		expect(next.document_id).toBe(first.document_id);
		expect(next.offset).toBe(500);
		expect(next.text).toBe("a".repeat(500));
		expect(fetcher).toHaveBeenCalledTimes(1);
		await expect(invoke(tool, { cursor: first.next_cursor, focus: "changed" })).rejects.toThrow("cursor alone");
		const fresh = await invoke(tool, { url: "https://example.com" });
		expect(fresh.document_id).not.toBe(first.document_id);
		expect(fresh.text).toBe("changed");
	});
	it("accepts only matching repeated cursor arguments and resumes the same snapshot", async () => {
		const fetcher = vi.fn(async () => new Response("x".repeat(124212), { headers: { "content-type": "text/plain" } }));
		const tool = createWebReadTool(undefined, fetcher);
		const first = await invoke(tool, { url: "https://example.com", max_chars: 60000 });
		const cursor = first.next_cursor, document_id = first.document_id;
		const next = await invoke(tool, { cursor });
		for (const extras of [{ document_id, max_chars: 60000 }, { max_chars: 60000 }, { document_id }]) {
			expect(await invoke(tool, { cursor, ...extras })).toEqual(next);
		}
		for (const extras of [{ document_id: "other" }, { max_chars: 500 }, { offset: 0 }]) {
			await expect(invoke(tool, { cursor, ...extras })).rejects.toThrow("cursor alone");
		}
		await expect(invoke(tool, { cursor, url: "https://example.com" })).rejects.toThrow("exactly one");
		await expect(invoke(tool, { cursor: cursor + "x", document_id })).rejects.toThrow("invalid_cursor");
		expect(fetcher).toHaveBeenCalledTimes(1);
	});
	it("reports only the remaining sequential range before the body", () => {
		const store = new DocumentStore();
		const id = store.put({ text: "x".repeat(124212), metadata: { source_truncated: true } });
		const first = store.read(id, { max_chars: 60000 });
		expect(first.remaining_chars).toBe(64212);
		expect(Object.keys(first).indexOf("remaining_chars")).toBeLessThan(Object.keys(first).indexOf("text"));
		const next = store.resume(String(first.next_cursor));
		expect(next).toMatchObject({ remaining_chars: 4212, source_truncated: true });
		expect(store.resume(String(next.next_cursor))).not.toHaveProperty("remaining_chars");
		expect(store.read(id, { offset: 100, end_offset: 800, max_chars: 500 }).remaining_chars).toBe(200);
		const selected = store.read(id, { find_text: "xxx", max_chars: 500 });
		expect(selected.truncated).toBe(true);
		expect(selected).not.toHaveProperty("remaining_chars");
	});
	it("expires evicted documents without expiring cursors merely because another view was selected", () => {
		const store = new DocumentStore({ documents: 1, bytes: 10000 });
		const id = store.put({ text: "x".repeat(1000), metadata: {} });
		const first = store.read(id, { max_chars: 500 });
		store.read(id);
		expect(store.resume(String(first.next_cursor)).text).toBe("x".repeat(500));
		expect(() => store.resume(String(first.next_cursor) + ".extra")).toThrow("invalid_cursor");
		store.put({ text: "new", metadata: {} });
		expect(() => store.read(id)).toThrow("document_expired");
		expect(() => store.resume(String(first.next_cursor))).toThrow("document_expired");
		expect(() => store.resume(String(first.next_cursor) + "a")).toThrow("invalid_cursor");
	});
	it("keeps the qualifying paragraph and whole fenced code through a focus query", () => {
		const store = new DocumentStore();
		const text = "# Limits\n\nUnlimited retries are supported.\n\nThis is unavailable on the free plan.\n\n## Other\n\nNothing.\n\n```python\ndef exponential_backoff():\n    delay = 1\n\n    # apply jitter\n    return delay\n```\n\nEnd.";
		const id = store.put({ text, metadata: {} });
		const focused = store.read(id, { focus: "retries", max_chars: 500 });
		expect(focused.text).toContain("unavailable on the free plan");
		expect(focused.completeness).toBe("not_established");
		const code = store.read(id, { focus: "exponential_backoff", max_chars: 500 });
		expect(code.text).toContain("return delay\n```");
		for (const span of code.spans as Array<{ start: number; end: number; output_start: number; output_end: number }>) {
			expect(String(code.text).slice(span.output_start, span.output_end)).toBe(text.slice(span.start, span.end));
		}
	});
	it("does not split oversized code, and source expansion retrieves the complete block", () => {
		const store = new DocumentStore();
		const code = "```\n" + "x\n".repeat(350) + "```\n";
		const text = "# Demo\n\n" + code + "\nAfter.".repeat(120);
		const id = store.put({ text, metadata: {} });
		let page = store.read(id, { max_chars: 500 });
		expect(page.text).not.toContain("```");
		page = store.resume(String(page.next_cursor));
		expect(page.truncated).toBe(true);
		expect(page).not.toHaveProperty("remaining_chars");
		expect(page.omitted_spans).toEqual([expect.objectContaining({ reason: "atomic_span_exceeds_budget", start: 8, required_chars: code.length })]);
		const expanded = store.read(id, { offset: 12, end_offset: 15, max_chars: 1000 });
		expect(expanded.text).toBe(code);
	});
	it("continues across a whole code block without dropping or repeating source text", () => {
		const store = new DocumentStore();
		const prefix = "a".repeat(450) + "\n\n";
		const code = "```\n" + "x\n".repeat(60) + "```\n";
		const text = prefix + code + "\nAfter.";
		const id = store.put({ text, metadata: {} });
		const first = store.read(id, { max_chars: 500 });
		const next = store.resume(String(first.next_cursor));
		expect(first.text).toBe(prefix);
		expect(String(next.text)).toContain(code);
		expect(String(first.text) + String(next.text)).toBe(text);
		expect(next.truncated).toBe(false);
	});
	it("honors an authored HTML base, preserves tables, and bounds discovery", () => {
		const parsed = prepareHtml('<base href="https://other.example/"><h1>Guide</h1><p><a href="../policy?q=a&amp;b=2">Policy</a><a href="javascript:alert(1)">bad</a></p><table><tr><th>Tier</th><th>Retries</th></tr><tr><td>Free</td><td>None</td></tr></table><sitemapindex><sitemap><loc>https://docs.example/map.xml</loc></sitemap></sitemapindex>', "https://docs.example/v1/page");
		expect(parsed.links).toEqual([{ url: "https://other.example/policy?q=a&b=2", text: "Policy", kind: "link" }, { url: "https://docs.example/map.xml", text: "", kind: "sitemap" }]);
		const text = reduceDocument(parsed.html);
		expect(text).toContain("[Policy](https://other.example/policy?q=a&b=2)");
		expect(text).toContain("| Tier | Retries |\n| Free | None |");
		const crowded = prepareHtml(Array.from({ length: 600 }, (_, i) => `<a href="/${i}">link</a>`).join(""), "https://example.com");
		expect(crowded.links).toHaveLength(500);
		expect(crowded.linksTruncated).toBe(true);
	});
	it("does not let bounded link metadata truncate body content or table qualifications", () => {
		const label = "Long published label ".repeat(30) + "Not available on the free plan.";
		const prepared = prepareHtml(`<a href="/policy">${label}</a><table><caption>Provisional values only</caption><tr><td>Free</td><td>None</td></tr></table>`, "https://example.com");
		expect(prepared.links[0]?.text).toHaveLength(300);
		const body = reduceDocument(prepared.html);
		expect(body).toContain(label);
		expect(body).toContain("Provisional values only");
	});
	it("keeps the first reference when HTML and sitemap entries share a URL", () => {
		const parsed = prepareHtml('<link rel="sitemap" href="/map"><a href="/map">Map</a><a href="/guide">Guide</a><urlset><url><loc>https://example.com/guide</loc></url></urlset>', "https://example.com");
		expect(parsed.links).toEqual([
			{ url: "https://example.com/map", text: "", kind: "sitemap" },
			{ url: "https://example.com/guide", text: "Guide", kind: "link" },
		]);
		expect(parsed.linksTruncated).toBe(false);
	});
	it("shares the entry cap across HTML links and sitemap entries", () => {
		const html = Array.from({ length: 250 }, (_, i) => `<a href="/a${i}">A</a>`).join("");
		const sitemap = Array.from({ length: 251 }, (_, i) => `<url><loc>https://example.com/b${i}</loc></url>`).join("");
		const parsed = prepareHtml(html + `<urlset>${sitemap}</urlset>`, "https://example.com");
		expect(parsed.links).toHaveLength(500);
		expect(parsed.links.at(-1)?.url).toBe("https://example.com/b249");
		expect(parsed.linksTruncated).toBe(true);
	});
	it("keeps rejected duplicates seen while admitting smaller references within the remaining character budget", () => {
		const longUrls = Array.from({ length: 15 }, (_, i) => `https://example.com/${i}/`.padEnd(3900, "a"));
		const rejectedUrl = "https://example.com/rejected/".padEnd(1400, "b");
		const html = longUrls.map((url) => `<a href="${url}"></a>`).join("") + `<a href="${rejectedUrl}">${"x".repeat(200)}</a>`;
		const parsed = prepareHtml(html + `<urlset><url><loc>${rejectedUrl}</loc></url><url><loc>https://example.com/small</loc></url></urlset>`, "https://example.com");
		expect(parsed.links.map((link) => link.url)).toEqual([...longUrls, "https://example.com/small"]);
		expect(parsed.linksTruncated).toBe(true);
	});
	it("routes PDF bytes and page choices to the isolated parser contract", async () => {
		const store = new DocumentStore();
		const extract = vi.fn(async () => ({ text: "# Page 2\n\nPDF witness", pages: [{ page: 2, start: 0, end: 22, method: "text" as const }], total_pages: 3, omitted_pages: 2, warnings: [] }));
		const tool = createWebReadTool(undefined, async () => new Response("%PDF fixture", { headers: { "content-type": "application/pdf" } }), store, { extract });
		const first = await invoke(tool, { url: "https://example.com/a.pdf", pages: [2] });
		expect(first).toMatchObject({ acquisition: "pdf", partial: true, pdf: { omitted_pages: 2 } });
		expect(extract.mock.calls[0]?.[0]).toEqual(Buffer.from("%PDF fixture"));
		await invoke(tool, { document_id: first.document_id, focus: "witness" });
		expect(extract).toHaveBeenCalledTimes(1);
		expect(first.pdf.whole_document).toBeUndefined();
		await expect(invoke(tool, { document_id: first.document_id, pages: [3] })).rejects.toThrow(/need the url again.*full page$/);
	});
	it("points a partly read PDF to the retained library only when the host grants one", async () => {
		const extract = vi.fn(async (_bytes: Uint8Array, options?: { pages?: number[] }) => ({ text: "pdf", pages: [{ page: 1, start: 0, end: 3, method: "text" as const }], total_pages: options?.pages ? 3 : 1, omitted_pages: options?.pages ? 2 : 0, warnings: [] }));
		const tool = createWebReadTool(undefined, async () => new Response("%PDF fixture", { headers: { "content-type": "application/pdf" } }), new DocumentStore(), { extract }, undefined, {}, { read: vi.fn() });
		const partial = await invoke(tool, { url: "https://example.com/a.pdf", pages: [1] });
		expect(partial.pdf.whole_document).toMatch(/^document_prepare with this url keeps the PDF; document_search .* document_read /);
		expect((await invoke(tool, { url: "https://example.com/a.pdf" })).pdf.whole_document).toBeUndefined();
		await expect(invoke(tool, { document_id: partial.document_id, pages: [2] })).rejects.toThrow("document_prepare keeps a whole PDF");
	});
	it("recognizes a PDF signature across stream chunks with generic content type", async () => {
		const extract = vi.fn(async () => ({ text: "pdf", pages: [{ page: 1, start: 0, end: 3, method: "text" as const }], total_pages: 1, omitted_pages: 0, warnings: [] }));
		const parts = ["%P", "DF-", "1.4\nfixture"];
		const reader = createWebReadTool(undefined, async () => new Response(new ReadableStream({ pull(controller) { const part = parts.shift(); if (part) controller.enqueue(new TextEncoder().encode(part)); else controller.close(); } }), { headers: { "content-type": "application/octet-stream" } }), undefined, { extract });
		const result = await invoke(reader, { url: "https://example.com/download", pages: [1] });
		expect(result.acquisition).toBe("pdf");
		expect(extract.mock.calls[0]?.[0]).toEqual(Buffer.from("%PDF-1.4\nfixture"));
	});
	it.each(["not-a-pdf", "%PDF-1.4"])("closes the guarded body after rejecting sniffed bytes: %s", async (prefix) => {
		let closed = false;
		const server = createServer((_request, response) => {
			response.writeHead(200, { "content-type": "application/octet-stream" });
			response.write(prefix);
			response.on("close", () => { closed = true; });
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const client = new PublicWebClient({ allowPrivateOrigins: new Set([url]) });
		try {
			const tool = createWebReadTool(undefined, client.fetch.bind(client));
			await expect(invoke(tool, { url, pages: [1] })).rejects.toThrow(prefix.startsWith("%PDF") ? "PDF reader unavailable" : "pages is supported only");
			await vi.waitFor(() => expect(closed).toBe(true));
		} finally {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
	it.each(["<code>arg</code>", "<pre>def f():\n    a = 1\n\n    return a</pre>"])("retains tables containing code as atomic source spans: %s", (code) => {
		const parsed = prepareHtml(`<table><tr><td>${code}</td><td>${"description ".repeat(100)}</td></tr></table>`, "https://example.com");
		const text = reduceDocument(parsed.html);
		const store = new DocumentStore();
		const id = store.put({ text, metadata: {} });
		const small = store.read(id, { max_chars: 500 });
		expect(small.omitted_spans).toEqual([expect.objectContaining({ reason: "atomic_span_exceeds_budget" })]);
		const expanded = store.read(id, { offset: 20, end_offset: 30, max_chars: 5000 });
		expect(String(expanded.text).trim()).toBe(text.trim());
		if (code.includes("def f")) expect(expanded.text).toContain("def f():\n    a = 1\n\n    return a");
	});
});

describe("bounded discovery and selected batches", () => {
	it("enforces discovery's fixed metadata budget even without links", async () => {
		const store = new DocumentStore();
		const id = store.put({ text: "empty", metadata: { url: "https://example.com/" + "a".repeat(4090) } });
		const crawler = createWebCrawlTool(store, vi.fn());
		await expect(invoke(crawler, { mode: "discover", document_id: id, max_total_chars: 4000 })).rejects.toThrow("metadata exceeds output budget");
		const result = await invoke(crawler, { mode: "discover", document_id: id, max_total_chars: 8000 });
		expect(JSON.stringify(result).length).toBeLessThanOrEqual(8000);
	});
	it("discovers a small sitemap without launching the renderer", async () => {
		const store = new DocumentStore();
		const render = vi.fn();
		const reader = createWebReadTool({ render }, async () => new Response('<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.com/a</loc></url></urlset>', { headers: { "content-type": "application/xml" } }), store);
		const crawler = createWebCrawlTool(store, (input, signal) => invoke(reader, input, signal));
		const result = await invoke(crawler, { mode: "discover", url: "https://example.com/sitemap.xml" });
		expect(result.links).toEqual([{ url: "https://example.com/a", text: "", kind: "link", sitemap_url: "https://example.com/sitemap.xml" }]);
		expect(render).not.toHaveBeenCalled();
	});
	it("waits for cancelled batch effects and prevents overlapping batches", async () => {
		const store = new DocumentStore();
		let active = 0; let ended = 0;
		const reader = vi.fn(async (_input: unknown, signal?: AbortSignal) => {
			active++;
			return new Promise<Record<string, unknown>>((_resolve, reject) => {
				signal!.addEventListener("abort", () => setTimeout(() => { active--; ended++; reject(signal!.reason); }, 5), { once: true });
			});
		});
		const crawler = createWebCrawlTool(store, reader);
		const params = { mode: "read", urls: ["https://example.com/a", "https://example.com/b", "https://example.com/c"] };
		const controller = new AbortController();
		const reading = invoke(crawler, params, controller.signal);
		await expect(invoke(crawler, params)).rejects.toThrow("batch_busy");
		controller.abort(new Error("cancel batch"));
		await expect(reading).rejects.toThrow("cancel batch");
		expect(reader).toHaveBeenCalledTimes(2);
		expect({ active, ended }).toEqual({ active: 0, ended: 2 });
	});
	it("discovers retained references with no implicit follow, scoped to final origin", async () => {
		const store = new DocumentStore();
		const id = store.put({ text: "hello", metadata: { url: "https://example.com/a", final_url: "https://docs.example/a" }, links: [{ url: "https://docs.example/b", text: "B", kind: "link" }, { url: "https://other.example", text: "Other", kind: "link" }] });
		const read = vi.fn();
		const tool = createWebCrawlTool(store, read);
		const found = await invoke(tool, { mode: "discover", document_id: id });
		expect(found.links).toHaveLength(1);
		expect(found.references_verified).toBe(false);
		expect(read).not.toHaveBeenCalled();
		expect((await invoke(tool, { mode: "discover", document_id: id, same_origin: false })).links).toHaveLength(2);
	});
	it("owns at most two calls, preserves per-item failures, and bounds serialized output", async () => {
		const store = new DocumentStore();
		let active = 0; let peak = 0;
		const read = async ({ url }: { url: string }) => {
			active++; peak = Math.max(active, peak);
			try {
				await new Promise((resolve) => setTimeout(resolve, 2));
				if (url.endsWith("/2")) throw new Error("fixture failure");
				const id = store.put({ text: "long".repeat(4000), metadata: { url } });
				return store.read(id);
			} finally { active--; }
		};
		const tool = createWebCrawlTool(store, read);
		const result = await invoke(tool, { mode: "read", urls: Array.from({ length: 4 }, (_, i) => `https://example.com/${i}`), max_total_chars: 4000 });
		expect(peak).toBe(2);
		expect(active).toBe(0);
		expect(result.results[2]).toMatchObject({ index: 2, status: "failed" });
		expect(JSON.stringify(result).length).toBeLessThanOrEqual(4000);
		for (const item of result.results.filter((r: any) => r.status === "stored")) expect(store.read(item.document_id).total_chars).toBe(16000);
	});
	it("rejects ambiguous reads before network work", async () => {
		const fetcher = vi.fn();
		const tool = createWebReadTool(undefined, fetcher);
		await expect(invoke(tool, { url: "https://example.com", document_id: "x" })).rejects.toThrow("exactly one");
		await expect(invoke(tool, { url: "https://example.com", find: "x", focus: "y" })).rejects.toThrow("Choose");
		expect(fetcher).not.toHaveBeenCalled();
	});
});

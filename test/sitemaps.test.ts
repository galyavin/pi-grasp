import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { parseSitemap, sitemapText } from "../src/sitemaps.js";
import { DocumentStore, prepareHtml } from "../src/documents.js";
import { createWebReadTool } from "../src/web.js";
import { createWebCrawlTool } from "../src/web-crawl.js";

const invoke = async (tool: any, input: any, signal?: AbortSignal) => (await tool.execute("test", input, signal)).details;
const urlset = (entries: string) => `<?xml version="1.0"?><sm:urlset xmlns:sm="http://www.sitemaps.org/schemas/sitemap/0.9">${entries}</sm:urlset>`;
const entry = (url: string, date = "2026-09-20") => `<sm:url><sm:loc>${url}</sm:loc><sm:lastmod>${date}</sm:lastmod></sm:url>`;

describe("bounded site mapping", () => {
	it("validates the map target before URL parsing or acquisition", async () => {
		const fetch = vi.fn();
		const tool = createWebCrawlTool(new DocumentStore(), vi.fn(), fetch);
		for (const input of [{ mode: "map" }, { mode: "map", url: "invalid", sitemap_url: "https://e.test/map" }]) {
			await expect(invoke(tool, input)).rejects.toThrow("Map requires one site url or sitemap_url");
		}
		expect(fetch).not.toHaveBeenCalled();
	});
	it("retains namespace entries and date conflicts through parsing, storage and discovery", async () => {
		const xml = urlset(entry("https://e.test/docs?a=1&amp;b=2") + entry("https://e.test/docs?a=1&amp;b=2", "2026-09-21"));
		const store = new DocumentStore();
		const parsed = prepareHtml(xml, "https://e.test/map.xml");
		const id = store.put({ text: xml, metadata: { url: "https://e.test/map.xml" }, links: parsed.links });
		const result = await invoke(createWebCrawlTool(store, vi.fn()), { mode: "discover", document_id: id });
		expect(result.links).toEqual([{ url: "https://e.test/docs?a=1&b=2", kind: "link", text: "", lastmod: "2026-09-20", lastmod_conflict: true, sitemap_url: "https://e.test/map.xml" }]);
	});
	it("falls back after a broken robots declaration and traverses indexes without acquiring pages", async () => {
		const store = new DocumentStore();
		const fetch = vi.fn(async (url: string) => {
			if (url.endsWith("robots.txt")) return new Response("Sitemap: https://e.test/broken.xml");
			if (url.endsWith("broken.xml") || url.endsWith("sitemap_index.xml")) return new Response(null, { status: 404 });
			if (url.endsWith("sitemap.xml")) return new Response('<sitemapindex><sitemap><loc>https://e.test/child.xml.gz</loc></sitemap></sitemapindex>');
			if (url.endsWith("child.xml.gz")) return new Response(gzipSync(urlset(entry("https://e.test/docs/hidden") + entry("https://e.test/docs-old/no"))));
			throw new Error("Leaf page was fetched");
		});
		const crawl = createWebCrawlTool(store, vi.fn(), fetch);
		const result = await invoke(crawl, { mode: "map", url: "https://e.test/guide", path_prefix: "/docs" });
		expect(result.links.map((link: any) => link.url)).toEqual(["https://e.test/docs/hidden"]);
		expect(result.references_verified).toBe(false); expect(result.acquisitions.filter((item: any) => item.status === "parsed")).toHaveLength(2);
		const calls = fetch.mock.calls.length;
		expect(store.read(result.document_id, { find_text: "hidden" }).text).toContain("lastmod");
		expect(fetch).toHaveBeenCalledTimes(calls);
	});
	it("bounds acquisitions, cycles, output and retained links while keeping the full map navigable", async () => {
		const store = new DocumentStore();
		const fetch = vi.fn(async () => new Response(urlset(Array.from({ length: 700 }, (_, i) => entry(`https://e.test/docs/${i}`)).join(""))));
		const result = await invoke(createWebCrawlTool(store, vi.fn(), fetch), { mode: "map", sitemap_url: "https://e.test/map", max_pages: 1, max_total_chars: 4000 });
		expect(result.total_links).toBe(700); expect(result.output_truncated).toBe(true); expect(result.stored_links_truncated).toBe(true);
		expect(JSON.stringify(result).length).toBeLessThanOrEqual(4000);
		expect(store.read(result.document_id, { find_text: "/699" }).text).toContain("/699");
		const cycle = vi.fn(async () => new Response('<sitemapindex><sitemap><loc>https://e.test/cycle</loc></sitemap></sitemapindex>'));
		const cycled = await invoke(createWebCrawlTool(new DocumentStore(), vi.fn(), cycle), { mode: "map", sitemap_url: "https://e.test/cycle", max_depth: 0 });
		expect(cycle).toHaveBeenCalledTimes(1);
		expect(cycled.limit_reached).toBe(false);
	});
	it("counts XML elements rather than tag-like comment, CDATA and processing-instruction text", () => {
		const text = "<x>".repeat(65);
		const xml = urlset(`<!--${text}--><?note ${text}?><sm:extra><![CDATA[${text}]]></sm:extra>` + entry("https://e.test/docs"));
		expect(parseSitemap(xml, "https://e.test/map")?.links[0]?.url).toBe("https://e.test/docs");
	});
	it("rejects malformed/deep XML and bounds decompression before parsing", async () => {
		expect(() => parseSitemap('<urlset><url></urlset>', 'https://e.test/map')).toThrow("Invalid");
		expect(() => parseSitemap('<urlset>' + '<url>'.repeat(65) + '</url>'.repeat(65) + '</urlset>', 'https://e.test/map')).toThrow("nesting");
		await expect(sitemapText(new Response(gzipSync("x".repeat(4_000_001))))).rejects.toThrow("decompressed byte limit");
		const read = createWebReadTool(undefined, async () => new Response(gzipSync(urlset(entry("https://e.test/a"))), { headers: { "content-type": "application/gzip" } }));
		expect((await invoke(read, { url: "https://e.test/map.xml.gz" })).link_count).toBe(1);
	});
	it("joins cancellation and does not start a concurrent map/batch", async () => {
		const store = new DocumentStore(), abort = new AbortController();
		const cancel = vi.fn();
		const fetch = vi.fn(async () => new Response(new ReadableStream({ cancel })));
		const crawl = createWebCrawlTool(store, vi.fn(), fetch);
		const running = invoke(crawl, { mode: "map", sitemap_url: "https://e.test/map" }, abort.signal);
		await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
		await expect(invoke(crawl, { mode: "map", sitemap_url: "https://e.test/map" })).rejects.toThrow("batch_busy");
		abort.abort(new Error("caller stop")); await expect(running).rejects.toThrow("caller stop");
		expect(cancel).toHaveBeenCalledTimes(1);
		fetch.mockImplementation(async () => new Response(urlset(entry("https://e.test/recovered"))));
		expect((await invoke(crawl, { mode: "map", sitemap_url: "https://e.test/map" })).total_links).toBe(1);
	});
});

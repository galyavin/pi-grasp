import { describe, expect, it, vi } from "vitest";
import { DocumentStore, prepareHtml } from "../src/documents.js";
import { declaredLinks } from "../src/declared-links.js";
import { createWebReadTool } from "../src/web.js";
import { createWebCrawlTool } from "../src/web-crawl.js";

const invoke = async (tool: any, input: any) => (await tool.execute("test", input)).details;

describe("literal source navigation", () => {
	it("keeps literal syntax, Unicode offsets and qualifications without changing heading search", () => {
		const store = new DocumentStore();
		const text = '# Policy\n\nİ 😀 The Retry-After (seconds) header applies.\n\nExcept when the request is rejected.\n\nretry-after (seconds) again.';
		const id = store.put({ text, metadata: {} });
		expect(store.read(id, { find: 'Retry-After' }).matches).toBe(0);
		const view = store.read(id, { find_text: 'Retry-After (seconds)' });
		expect(view.matches).toBe(2);
		expect(view.text).toContain('Except when');
		expect(store.read(id, { find_text: 'Retry-After (seconds)', case_sensitive: true }).matches).toBe(1);
		expect(store.read(id, { find_text: '.*' }).matches).toBe(0);
		for (const span of view.spans as any[]) expect(String(view.text).slice(span.output_start, span.output_end)).toBe(text.slice(span.start, span.end));
	});
	it("finds a late match in a long paragraph and paginates separated matches without refetch", async () => {
		const source = 'x'.repeat(4000) + 'needle' + 'x'.repeat(4000) + 'needle' + 'x'.repeat(4000);
		const fetch = vi.fn(async () => new Response(source, { headers: { 'content-type': 'text/plain' } }));
		const read = createWebReadTool(undefined, fetch);
		const first = await invoke(read, { url: 'https://example.com', find_text: 'needle', max_chars: 500 });
		expect(first.matches).toBe(2); expect(first.text).toContain('needle');
		expect(first.next_offset).toBeUndefined();
		const next = await invoke(read, { cursor: first.next_cursor });
		expect(next.text).toContain('needle'); expect(next.find_text).toBe('needle');
		expect(fetch).toHaveBeenCalledTimes(1);
	});
	it("retains whole code/tables and exposes oversized matches for expansion", () => {
		const store = new DocumentStore();
		const code = '```js\n' + 'noop();\n'.repeat(150) + 'needle();\n```\n';
		const text = code + '\n| Value | Rule |\n| needle | only after 5s |\n';
		const id = store.put({ text, metadata: {} });
		const view = store.read(id, { find_text: 'needle', max_chars: 500 });
		expect(view.matches).toBe(2);
		expect(view.omitted_spans).toEqual([expect.objectContaining({ start: 0, end: code.length, reason: 'atomic_span_exceeds_budget' })]);
		expect(view.text).toContain('| Value | Rule |\n| needle | only after 5s |');
		expect(store.read(id, { offset: code.indexOf('needle'), end_offset: code.indexOf('needle') + 6, max_chars: 2000 }).text).toBe(code);
	});
	it("rejects conflicting selectors before acquisition", async () => {
		const fetch = vi.fn(); const read = createWebReadTool(undefined, fetch);
		for (const fields of [{ find_text: 'x', focus: 'y' }, { find_text: 'x', find: 'y' }, { find_text: 'x', offset: 0 }, { case_sensitive: true }, { find_text: '' }]) {
			await expect(invoke(read, { url: 'https://example.com', ...fields })).rejects.toThrow();
		}
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe("declared API and documentation links", () => {
	it("parses quoted separators, merges relations and refuses foreign subjects/credential URLs", () => {
		const header = '</schema?q=a,b>; rel="service-desc describedby"; title="a; b, c"; type="application/json", </foreign>; rel="service-doc"; anchor="/other", <https://u:p@example.com/secret>; rel="api-catalog"';
		const parsed = prepareHtml('<base href="/v2/"><link rel="service-doc" href="/schema?q=a,b"><link rel="service-meta" href="meta"><a href="/schema?q=a,b">Schema</a>', 'https://example.com/start', header);
		expect(parsed.links).toEqual([
			{ url: 'https://example.com/schema?q=a,b', text: 'Schema', kind: 'declared', relations: ['service-desc', 'describedby', 'service-doc'], declared_by: ['http_link', 'html'], media_type: 'application/json' },
			{ url: 'https://example.com/v2/meta', text: '', kind: 'declared', relations: ['service-meta'], declared_by: ['html'] },
		]);
		expect(declaredLinks(undefined, '</a>; rel="service-doc', 'https://example.com').links).toEqual([]);
	});
	it("bounds entries and metadata and reports omission", () => {
		const markup = Array.from({ length: 25 }, (_, i) => `<a rel="service-doc" href="/${i}">API ${i}</a>`).join('');
		const parsed = prepareHtml(markup, 'https://example.com');
		expect(parsed.links).toHaveLength(20); expect(parsed.linksTruncated).toBe(true);
		expect(parsed.links.every((link) => link.kind === 'declared')).toBe(true);
		const long = prepareHtml(Array.from({ length: 20 }, (_, i) => `<link rel="service-desc" href="/${i}${'x'.repeat(3900)}">`).join(''), 'https://example.com');
		expect(JSON.stringify(long.links).length).toBeLessThanOrEqual(60_000);
		expect(long.linksTruncated).toBe(true);
	});
	it("preserves HTML base resolution after selecting main content", async () => {
		const html = '<base href="https://docs.example/v2/"><div>' + 'page chrome '.repeat(200) + '</div><main><h1>Policy</h1><p>' + 'Authored evidence. '.repeat(50) + '</p><a href="limits" rel="service-doc">Limits</a></main>';
		const read = createWebReadTool(undefined, async () => new Response(html, { headers: { 'content-type': 'text/html' } }));
		const result = await invoke(read, { url: 'https://docs.example/start' });
		expect(result.extraction).toBe('landmark');
		expect(result.text).toContain('https://docs.example/v2/limits');
		expect(result.text).not.toContain('https://docs.example/limits');
	});
	it("keeps header links on non-HTML reads and discovers without a second request", async () => {
		const store = new DocumentStore();
		const fetch = vi.fn(async () => new Response('{"ok":true}', { headers: { 'content-type': 'application/json', link: '</openapi>; rel="service-desc"' } }));
		const read = createWebReadTool(undefined, fetch, store);
		const source = await invoke(read, { url: 'https://example.com' });
		const crawl = createWebCrawlTool(store, async () => { throw new Error('unexpected fetch'); });
		const discovered = await invoke(crawl, { mode: 'discover', document_id: source.document_id });
		expect(discovered.links[0]).toMatchObject({ kind: 'declared', relations: ['service-desc'], declared_by: ['http_link'] });
		expect(fetch).toHaveBeenCalledTimes(1);
	});
	it("retains rendered declarations and excludes them from automatic crawl expansion", async () => {
		const store = new DocumentStore();
		const render = vi.fn(async () => ({ html: '<main>' + 'Useful content. '.repeat(100) + '</main>', visibleText: '', finalUrl: 'https://example.com', settled: true, linkHeader: '</api>; rel="service-desc"' }));
		const rendered = await invoke(createWebReadTool({ render }, undefined, store), { url: 'https://example.com', render: 'always' });
		expect(store.links(rendered.document_id).links[0]?.declared_by).toEqual(['http_link']);
		const read = vi.fn(async () => rendered);
		await invoke(createWebCrawlTool(store, read), { mode: 'crawl', url: 'https://example.com', max_pages: 3 });
		expect(read).toHaveBeenCalledTimes(1);
	});
});

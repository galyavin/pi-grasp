import { describe, expect, it, vi } from "vitest";
import { DocumentStore, prepareHtml } from "../src/documents.js";
import { createWebReadTool, reduceDocument } from "../src/web.js";
import { createWebCrawlTool } from "../src/web-crawl.js";
import { omitReadBody } from "../src/read-presentation.js";

const invoke = async (tool: any, input: any) => (await tool.execute("compaction", input)).details;
function pages(store: DocumentStore, first: Record<string, any>): Array<Record<string, any>> {
	const result = [first];
	while (result.at(-1)!.next_cursor) {
		expect(result.length).toBeLessThan(200);
		const cursor = String(result.at(-1)!.next_cursor);
		const next = store.resume(cursor);
		expect(store.resume(cursor)).toEqual(next);
		result.push(next);
	}
	return result;
}
function assertSpans(text: string, views: Array<Record<string, any>>) {
	const delivered = new Set<number>();
	for (const view of views) {
		expect(view.text.length).toBeLessThanOrEqual(500);
		let prior = -1;
		for (const span of view.spans) {
			expect(span.start).toBeGreaterThanOrEqual(prior); prior = span.end;
			expect(view.text.slice(span.output_start, span.output_end)).toBe(text.slice(span.start, span.end));
			for (let index = span.start; index < span.end; index++) {
				expect(delivered.has(index)).toBe(false); delivered.add(index);
			}
		}
	}
	return delivered;
}

describe("deterministic prose navigation", () => {
	it("preserves HTML paragraphs, literal marker text, entities and code indentation", () => {
		const html = '<p>Literal CODEBLOCK0ENDBLOCK and CODEBLOCK999ENDBLOCK.</p><p>Encoded &#67;ODEBLOCK0ENDBLOCK and &#57344;0&#57344;.</p><pre>if ready:\n    CODEBLOCK0ENDBLOCK\n    finish()</pre>';
		const body = reduceDocument(html);
		expect(body).toContain('ENDBLOCK.\n\nEncoded');
		expect(body).toContain('Encoded CODEBLOCK0ENDBLOCK and \ue0000\ue000.');
		expect(body).toContain('```\nif ready:\n    CODEBLOCK0ENDBLOCK\n    finish()\n```');
		expect(reduceDocument(html)).toBe(body);
	});
	it("keeps the qualifying table caption in offset and literal-match expansion", () => {
		const text = reduceDocument(prepareHtml('<p>Earlier prose.</p><table><caption>Provisional values only</caption><tr><th>Tier</th><th>Retries</th></tr><tr><td>Free</td><td>None</td></tr></table><p>Later prose.</p>', 'https://example.com').html);
		const store = new DocumentStore(); const id = store.put({ text, metadata: {} });
		const offset = text.indexOf('| Free');
		const expanded = store.read(id, { offset, end_offset: offset + 1, max_chars: 500 });
		expect(expanded.text).toContain('Provisional values only\n| Tier');
		expect(expanded.text).not.toContain('Earlier prose');
		expect(store.read(id, { find_text: 'None', max_chars: 500 }).text).toContain('Provisional values only');
	});
	it("keeps preceding prose separate from a caption and table without a blank line", () => {
		const text = 'Background '.repeat(60) + '\nCaption\n| A | B |\n';
		const store = new DocumentStore(); const id = store.put({ text, metadata: {} });
		const expanded = store.read(id, { offset: text.indexOf('| A'), end_offset: text.length, max_chars: 500 });
		expect(expanded.text).toBe('Caption\n| A | B |\n');
		expect(expanded.omitted_spans).toBeUndefined();
		expect(assertSpans(text, pages(store, store.read(id, { max_chars: 500 }))).size).toBe(text.length);
	});
	it("preserves authored text even when it contains every private-use marker character", () => {
		const authored = Array.from({ length: 6400 }, (_value, index) => String.fromCharCode(0xe000 + index)).join('');
		const text = reduceDocument(`<p>${authored}</p><pre>if ready:\n    finish()</pre>`);
		expect(text).toContain(authored);
		expect(text).toContain('```\nif ready:\n    finish()\n```');
	});
	it("allocates to a stronger late passage first and continues earlier evidence without repeats", () => {
		const early = 'Early retry evidence. ' + 'background '.repeat(18);
		const late = 'Late retry jitter idempotency evidence. ' + 'details '.repeat(40);
		const text = '# Early\n\n' + early + '\n\n# Gap\n\n' + 'unrelated '.repeat(120) + '\n\n# Late\n\n' + late + '\n\nOnly for safe writes.\n';
		const store = new DocumentStore(); const id = store.put({ text, metadata: {} });
		const first = store.read(id, { focus: 'retry jitter idempotency', max_chars: 500 });
		expect(first.text).toContain('Late retry jitter idempotency');
		const views = pages(store, first);
		expect(views.map(view => view.text).join('')).toContain('Early retry evidence');
		assertSpans(text, views);
		expect(views.at(-1)).toMatchObject({ truncated: false, completeness: 'not_established' });
	});
	it("finds a late term in one oversized paragraph and eventually delivers all its selected source", () => {
		const text = 'Background material. '.repeat(100) + 'Needle governs retries. ' + 'Further qualifications. '.repeat(100);
		const store = new DocumentStore(); const id = store.put({ text, metadata: {} });
		const first = store.read(id, { focus: 'needle', max_chars: 500 });
		expect(first.text).toContain('Needle governs retries.');
		const delivered = assertSpans(text, pages(store, first));
		expect(delivered.size).toBe(text.length);
	});
	it("makes progress when a single sentence exceeds the budget", () => {
		const text = 'background '.repeat(90) + 'needle ' + 'background '.repeat(90);
		const store = new DocumentStore(); const id = store.put({ text, metadata: {} });
		const first = store.read(id, { focus: 'needle', max_chars: 500 });
		expect(first.text).toContain('needle');
		expect(assertSpans(text, pages(store, first)).size).toBe(text.length);
	});
	it("keeps original offsets when case folding expands a character near the late hit", () => {
		const text = 'Background context. '.repeat(100) + 'İneedle governs retries. ' + 'Further qualifications. '.repeat(100);
		const store = new DocumentStore(); const id = store.put({ text, metadata: {} });
		const first = store.read(id, { focus: 'needle', max_chars: 500 });
		expect(first.text).toContain('İneedle governs retries.');
		expect(assertSpans(text, pages(store, first)).size).toBe(text.length);
	});
	it("accounts overlapping neighbors once and presents each page in source order", () => {
		const text = '# Policy\n\n' + Array.from({ length: 12 }, (_, index) => `Witness ${index}: retry ${index % 2 ? 'jitter' : 'delay'} policy.\n\n`).join('');
		const store = new DocumentStore(); const id = store.put({ text, metadata: {} });
		const views = pages(store, store.read(id, { focus: 'retry jitter', max_chars: 500 }));
		assertSpans(text, views);
		const all = views.map(view => view.text).join('');
		for (let index = 0; index < 12; index++) expect(all).toContain(`Witness ${index}:`);
	});
	it("discloses the selection cap independently of exhausted continuations", () => {
		const text = Array.from({ length: 101 }, (_, index) => `# Section ${index}\n\nNeedle witness ${index}.\n\n` + 'background '.repeat(40) + '\n\n').join('');
		const store = new DocumentStore(); const id = store.put({ text, metadata: {} });
		const views = pages(store, store.read(id, { focus: 'needle', max_chars: 500 }));
		expect(views.at(-1)).toMatchObject({ matches: 101, selected_matches: 100, selection_limit: 100, selection_truncated: true, truncated: false, completeness: 'not_established' });
		expect(views.map(view => view.text).join('').match(/Needle witness/g)).toHaveLength(100);
	});
	it("keeps distant qualifications and over-limit atomic omissions explicitly incomplete", () => {
		const text = 'Retries are allowed.\n\n' + 'background '.repeat(200) + '\n\nThis excludes non-idempotent writes.';
		const store = new DocumentStore(); const id = store.put({ text, metadata: {} });
		const excerpt = store.read(id, { focus: 'retries', max_chars: 500 });
		expect(excerpt.text).not.toContain('excludes non-idempotent');
		expect(excerpt.completeness).toBe('not_established');
		expect(store.read(id).text).toContain('excludes non-idempotent');
		const block = '```\n' + 'x'.repeat(200_001) + '\n```';
		const oversized = store.put({ text: block, metadata: {} });
		expect(store.read(oversized, { max_chars: 200_000 })).toMatchObject({ text: '', omitted_spans: [{ start: 0, end: block.length, reason: 'atomic_span_exceeds_budget', required_chars: block.length }] });
	});
});

describe("retained metadata presentation", () => {
	it("keeps presented and crawl metadata independently owned after removing previews", () => {
		const store = new DocumentStore(); const id = store.put({ text: 'source '.repeat(200), metadata: {
			outline: ['Heading '.repeat(100)], media: { items: [{ kind: 'image', url: 'https://example.com/figure' }], truncated: false },
			page_metadata: { issues: ['conflicting_title'] },
		} });
		const response = store.read(id, { max_chars: 500 });
		const compact = omitReadBody(response) as any;
		compact.page_metadata.issues.push('caller mutation');
		expect(compact.text).toBeUndefined(); expect(compact.outline).toBeUndefined();
		expect(compact.metadata_omitted).toBeUndefined(); expect(compact.media.retained_items).toBe(1);
		expect((response.page_metadata as any).issues).toEqual(['conflicting_title']);
		(response.page_metadata as any).issues.push('preview mutation');
		expect((store.metadata(id).page_metadata as any).issues).toEqual(['conflicting_title']);
	});
	it("counts the final preview flags when enforcing the serialized media limit", () => {
		const media = { items: [286, 284, 284].map(length => ({ kind: 'image', url: 'https://example.com/' + 'u'.repeat(1000), alt: 'a'.repeat(300), caption: 'b'.repeat(length) })), truncated: false };
		const store = new DocumentStore(); const id = store.put({ text: 'evidence', metadata: { media } });
		const result = store.read(id).media as any;
		expect(JSON.stringify(result).length).toBeLessThanOrEqual(2000);
		expect(result.preview_truncated).toBe(true);
		expect(result.retained_items).toBe(3);
		expect(store.metadata(id).media).toEqual(media);
	});
	it("compacts verbose references, keeps chart descriptions, and expands retained fields without fetching", async () => {
		const html = '<main><h1>Measured results</h1><p>' + 'Actual evidence. '.repeat(100) + '</p>' + Array.from({ length: 21 }, (_, index) => `<figure><img src="/chart-${index}-${'x'.repeat(150)}.png" alt="Throughput ${index}"><figcaption>Requests per second; provisional.</figcaption></figure>`).join('') + '</main>';
		const fetch = vi.fn(async () => new Response(html, { headers: { 'content-type': 'text/html' } }));
		const reader = createWebReadTool(undefined, fetch);
		const first = await invoke(reader, { url: 'https://example.com/report', max_chars: 500 });
		expect(first.metadata_omitted).toContain('media');
		expect(first.media.items[0]).toMatchObject({ index: 0, alt: 'Throughput 0', caption: 'Requests per second; provisional.' });
		expect(JSON.stringify(first.media).length).toBeLessThanOrEqual(2000);
		const full = await invoke(reader, { document_id: first.document_id, metadata: 'full' });
		expect(full.media.items).toHaveLength(20); expect(full.media.truncated).toBe(true);
		expect(full.media.items[0].url).toContain('chart-0-');
		expect(full.text).toBeUndefined();
		const next = await invoke(reader, { cursor: first.next_cursor });
		expect(next.media.items).toEqual([]); expect(next.media.truncated).toBe(true);
		expect(next.media.retained_items).toBe(20);
		expect(fetch).toHaveBeenCalledTimes(1);
		await expect(invoke(reader, { url: 'https://example.com', metadata: 'full' })).rejects.toThrow('requires document_id alone');
		await expect(invoke(reader, { document_id: first.document_id, metadata: 'full', focus: 'chart' })).rejects.toThrow('requires document_id alone');
		expect(fetch).toHaveBeenCalledTimes(1);
	});
	it("metadata expansion has the same explicit eviction boundary as text", () => {
		const store = new DocumentStore({ documents: 1, bytes: 10_000 });
		const id = store.put({ text: 'old', metadata: { outline: ['Old'] } });
		store.put({ text: 'new', metadata: {} });
		expect(() => store.metadata(id)).toThrow('document_expired');
	});
	it("preserves source warnings, versions and failure details through crawl fallback", async () => {
		const store = new DocumentStore();
		const read = async ({ url }: { url: string }) => {
			if (url.endsWith('/fail')) throw new Error('Fixture acquisition failed');
			const id = store.put({ text: 'source '.repeat(2000), metadata: {
				url, final_url: url + '?version=1', warning: 'partial_source', source_truncated: true, partial: true,
				github: { commit_sha: 'verified-snapshot-sha', complete: false },
				page_metadata: { status: 'source_declared', json_ld: { status: 'unavailable', reason: 'ambiguous' }, issues: ['conflicting_title'] },
			} });
			return store.read(id);
		};
		const out = await invoke(createWebCrawlTool(store, read), { mode: 'read', urls: ['https://example.com/source', 'https://example.com/fail'], max_total_chars: 4000 });
		expect(out.results[0]).toMatchObject({ status: 'stored', output_omitted: true, snapshot_available: true, url: 'https://example.com/source', final_url: 'https://example.com/source?version=1', warning: 'partial_source', source_truncated: true, partial: true, github: { commit_sha: 'verified-snapshot-sha', complete: false }, page_metadata: { status: 'source_declared', json_ld: { status: 'unavailable', reason: 'ambiguous' } } });
		expect(out.results[1]).toMatchObject({ status: 'failed', url: 'https://example.com/fail', error: 'Fixture acquisition failed' });
		expect(JSON.stringify(out).length).toBeLessThanOrEqual(4000);
		expect(store.read(out.results[0].document_id).warning).toBe('partial_source');
	});
});

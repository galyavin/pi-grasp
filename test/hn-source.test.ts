import { describe, expect, it, vi } from 'vitest';
import { Acquisition } from '../src/acquisition.js';
import { DocumentStore } from '../src/documents.js';
import { hnItemId, parseHNPage, readHN } from '../src/hn-source.js';
import { recordDocument } from '../src/source-records.js';
import { createWebReadTool } from '../src/web.js';

const url = (id: string) => 'https://news.ycombinator.com/item?id=' + id;
const header = (parent?: string, thread?: string, date = '2026-09-22T20:16:08') => `<span class="comhead"><a class="hnuser" href="user?id=writer">writer</a><span class="age" title="${date}">14 days ago</span><span class="navs">${parent ? `<a href="#${parent}">parent</a>` : ''}${thread ? `<a href="item?id=${thread}#101">context</a>` : ''}</span></span>`;
const comment = (id: string, parent?: string, body = 'Reply body', width = '0') => `<tr class="athing comtr" id="${id}"><td class="ind"><img width="${width}"></td><td>${header(parent)}<div class="commtext">${body}</div></td></tr>`;
function page(id = '100', body = '', replies = '', parent?: string, next = '') {
	const isComment = parent !== undefined;
	return `<table class="fatitem"><tr class="athing" id="${id}"><td>${isComment ? '' : '<span class="titleline"><a href="https://article.example/source">Article title</a></span>'}</td></tr><tr><td class="subtext">${header(parent, isComment ? '100' : undefined, isComment ? '2026-10-05T12:00:00' : '2020-01-01T00:00:00')}</td></tr><tr><td><div class="${isComment ? 'commtext' : 'toptext'}">${body}</div></td></tr></table><table class="comment-tree">${replies}</table>${next}`;
}
function scoped(fetch: typeof globalThis.fetch, signal = new AbortController().signal) { return new Acquisition(signal, 6, fetch as never); }

describe('official HN item reading', () => {
	it('recognizes only unambiguous official item URLs', () => {
		expect(hnItemId(url('100'))).toBe('100');
		expect(hnItemId(url('100') + '#101')).toBe('100');
		for (const raw of ['https://evil.example/item?id=100', 'https://news.ycombinator.com.evil.example/item?id=100', 'https://user@news.ycombinator.com/item?id=100', 'https://news.ycombinator.com:444/item?id=100', url('100') + '&id=101', url('0'), url('abc'), 'https://news.ycombinator.com/fave?id=100']) expect(hnItemId(raw)).toBeUndefined();
	});
	it('extracts records rather than retaining the page layout as an authored table', () => {
		const parsed = parseHNPage(page('100', 'Original post', comment('101') + comment('102', '101', 'Nested body', '40')), url('100'));
		expect(parsed.article).toBe('https://article.example/source');
		expect(parsed.records).toMatchObject([
			{ id: 'hn_100', kind: 'post', title: 'Article title', text: 'Original post', author: 'writer', date_evidence: [{ kind: 'published', field: 'hn.age.title', value: '2020-01-01T00:00:00' }] },
			{ id: 'hn_101', kind: 'comment', parent_id: 'hn_100', thread_id: 'hn_100' },
			{ id: 'hn_102', parent_id: 'hn_101' },
		]);
	});
	it('selects the story author/date header after the domain label', () => {
		const html = page('100', 'Post').replace('</span></td>', '</span><span class="sitebit comhead">(article.example)</span></td>');
		expect(parseHNPage(html, url('100')).records[0]).toMatchObject({ author: 'writer', date_evidence: [{ value: '2020-01-01T00:00:00' }] });
	});
	it('retains the observed href when an anchor label contains Markdown link syntax', () => {
		const label = 'x](https://evil.example/)';
		const parsed = parseHNPage(page('101', `<a href="https://good.example/a(b)">${label}</a>`, '', '100'), url('101'));
		const source = recordDocument(parsed.records, 'hn_101', {});
		expect(source.links).toContainEqual({ url: 'https://good.example/a%28b%29', text: label, kind: 'link' });
		expect(source.links!.some(link => link.url.includes('evil.example'))).toBe(false);
	});
	it('keeps quotes, code, literal indicators and navigable body links distinct', () => {
		const body = '<p>``` literal fence</p><blockquote><p>Quoted claim 汉字</p></blockquote><p>I disagree. <a href="https://evidence.example/ref">Evidence</a> <a href="item?id=200">Related</a></p><pre><code>&gt; code, not a quote</code></pre><p>&gt; literal indicator</p>';
		const parsed = parseHNPage(page('101', body, '', '100'), url('101'));
		const source = recordDocument(parsed.records, 'hn_101', {});
		expect(source.text).toContain('```\n> code, not a quote\n```');
		expect(source.text).toContain('\\> literal indicator');
		expect(source.links).toContainEqual({ url: 'https://evidence.example/ref', text: 'Evidence', kind: 'link' });
		expect(source.links).toContainEqual({ url: url('200'), text: 'Related', kind: 'link' });
		const record = source.records![0]!;
		expect(record.quotes.map(span => source.text.slice(span.start, span.end))).toEqual(['> Quoted claim 汉字\n']);
		const store = new DocumentStore(), id = store.put(source);
		try {
			const view: any = store.read(id, { focus: 'Quoted claim 汉字', max_chars: 500 });
			for (const attribution of view.attribution) for (const span of attribution.spans) {
				expect(view.text.slice(span.output_start, span.output_end)).toBe(source.text.slice(span.start, span.end));
				for (const quote of span.quoted_spans) expect(view.text.slice(quote.output_start, quote.output_end)).toBe(source.text.slice(quote.start, quote.end));
			}
			if (view.next_cursor) expect((store.resume(view.next_cursor) as any).attribution[0].id).toBe('hn_101');
		} finally { store.clear(); }
	});
	it('reads an exact comment and its older parent without fetching the external article', async () => {
		const fetch = vi.fn(async (input: string) => new Response(input === url('101') ? page('101', 'Exact comment', comment('102'), '100') : page('100', 'Old original post', comment('101', undefined, 'Exact comment'))));
		const source = await readHN(url('101'), scoped(fetch as never));
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(fetch.mock.calls.map(call => call[0])).toEqual([url('101'), url('100')]);
		expect([...new Set(source.records!.map(r => r.id))].slice(0, 2)).toEqual(['hn_101', 'hn_100']);
		expect(source.records!.filter(r => r.id === 'hn_101')).toHaveLength(2);
		expect(source.metadata).toMatchObject({ target_id: 'hn_101', target_available: true, missing_parent_ids: [], article_urls: ['https://article.example/source'], acquisition_requests: 2, partial: true });
		expect(source.links).toContainEqual({ url: 'https://article.example/source', text: 'Original article', kind: 'link' });
		expect(source.text).toContain('2020-01-01T00:00:00');
	});
	it('retains a late fragment target and its parent ahead of the 200-record cutoff', () => {
		const replies = Array.from({ length: 220 }, (_, i) => comment(String(1000 + i))).join('') + comment('9999');
		const parsed = parseHNPage(page('100', '', replies), url('100'), '9999');
		expect(parsed.records).toHaveLength(200);
		expect(parsed.records.slice(0, 2).map(r => r.id)).toEqual(['hn_9999', 'hn_100']);
		expect(parsed.incomplete).toBe(true);
	});
	it('reports failed parent acquisition without substituting another item for the target', async () => {
		const fetch = vi.fn(async (input: string) => input === url('101') ? new Response(page('101', 'Exact comment', '', '100')) : new Response('Unavailable', { status: 429 }));
		const source = await readHN(url('101'), scoped(fetch as never));
		expect(source.metadata).toMatchObject({ target_available: true, missing_parent_ids: ['hn_100'], missing_thread_ids: ['hn_100'], acquisition_requests: 2 });
		expect(source.metadata.context_failures).toHaveLength(1);
		expect(fetch).toHaveBeenCalledTimes(2);
	});
	it.each(['', '[deleted]'])('rejects an unavailable exact comment body (%s)', async body => {
		const html = body ? page('101', '', comment('102'), '100').replace('<div class="commtext"></div>', '<span class="comment noshow">[deleted]</span>') : page('101', '', comment('102'), '100');
		const fetch = vi.fn(async () => new Response(html));
		await expect(readHN(url('101'), scoped(fetch as never))).rejects.toThrow('hn_target_unavailable');
		expect(fetch).toHaveBeenCalledTimes(1);
	});
	it('does not turn authored deletion words into platform state', () => {
		expect(parseHNPage(page('101', '[deleted]', '', '100'), url('101')).records[0]!.text).toBe('[deleted]');
	});
	it('does not follow authored fake parent links or cross-origin header links', () => {
		const html = page('101', '<a href="https://evil.example/item?id=666">parent</a>', '', '100').replace('href="#100"', 'href="https://evil.example/item?id=777"');
		expect(parseHNPage(html, url('101')).records[0]!.parent_id).toBeUndefined();
	});
	it('shares the six-request allowance across ancestry and refuses transport redirects', async () => {
		const fetch = vi.fn(async (input: string, init: RequestInit) => {
			expect(init.redirect).toBe('error');
			const id = hnItemId(input)!;
			return new Response(page(id, 'Body ' + id, '', String(Number(id) + 1)));
		});
		const source = await readHN(url('101'), scoped(fetch as never));
		expect(fetch).toHaveBeenCalledTimes(6);
		expect(source.metadata).toMatchObject({ acquisition_requests: 6, acquisition_limit: 6, missing_parent_ids: ['hn_107'] });
	});
	it('propagates cancellation and bounds each response body', async () => {
		const controller = new AbortController(); controller.abort();
		const fetch = vi.fn(async () => new Response(page()));
		await expect(readHN(url('100'), scoped(fetch as never, controller.signal))).rejects.toThrow();
		expect(fetch).not.toHaveBeenCalled();
		await expect(readHN(url('100'), scoped((async () => new Response('x'.repeat(4_000_001))) as never))).rejects.toThrow('source_truncated');
	});
	it('uses bounded same-item pagination to recover an explicit fragment target', async () => {
		const fetch = vi.fn(async (input: string) => new Response(input.includes('p=2') ? page('100', '', comment('999')) : page('100', '', comment('101'), undefined, '<a class="morelink" href="item?id=100&p=2">More</a>')));
		const source = await readHN(url('100') + '#999', scoped(fetch as never));
		expect(source.records![0]!.id).toBe('hn_999');
		expect(fetch).toHaveBeenCalledTimes(2);
		const hostile = parseHNPage(page('100', '', '', undefined, '<a class="morelink" href="https://evil.example/item?id=100&p=2">More</a>'), url('100'));
		expect(hostile.next).toBeUndefined();
	});
	it('routes default reads through HN while retaining explicit general reading controls', async () => {
		const fetch = vi.fn(async () => new Response(page('100', 'Original body '.repeat(150), comment('101')), { headers: { 'content-type': 'text/html' } }));
		const store = new DocumentStore(), tool = createWebReadTool(undefined, fetch as never, store);
		try {
			const native: any = (await tool.execute('hn', { url: url('100'), max_chars: 1000 }, undefined, undefined, {} as never)).details;
			expect(native).toMatchObject({ extraction: 'hn_records', target_id: 'hn_100', target_selected: true });
			for (const controls of [{ render: 'never' as const }, { content_mode: 'full' as const }]) {
				const general: any = (await tool.execute('general', { url: url('100'), ...controls }, undefined, undefined, {} as never)).details;
				expect(general.extraction).not.toBe('hn_records');
			}
		} finally { store.clear(); }
	});
});

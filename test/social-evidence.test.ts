import { afterEach, describe, expect, it, vi } from 'vitest';
import { Acquisition, sourceText } from '../src/acquisition.js';
import { DocumentStore } from '../src/documents.js';
import { recordDocument } from '../src/source-records.js';
import { parseRedditComments, parseRedditFeed, parseRedditSearch, readReddit } from '../src/reddit-source.js';
import { htmlBody } from '../src/html-body.js';
import { parseXRecords, readX, searchX } from '../src/x-source.js';
import { createWebReadTool, createWebSearchTool } from '../src/web.js';

vi.mock('../src/provider-http.js', () => ({ fetchProvider: (url: string, init: RequestInit) => globalThis.fetch(url, init), fetchPublic: (url: string, init: RequestInit) => globalThis.fetch(url, init) }));
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const url = 'https://www.reddit.com/r/test/comments/abc123/topic/target1/';
function comment(id: string, parent: string, body: string, date = '2026-10-05T12:00:00Z') {
	return `<shreddit-comment thingid="${id}" parentid="${parent}" author="author-${id}" created="${date}" permalink="/r/test/comments/abc123/topic/${id.slice(3)}/"><div id="${id}-post-rtjson-content">${body}</div></shreddit-comment>`;
}
function atom(id = 't3_abc123', body = '&lt;p&gt;Original post&lt;/p&gt;') {
	return `<feed><entry><id>${id}</id><link href="https://www.reddit.com/r/test/comments/abc123/topic/${id.startsWith('t1_') ? id.slice(3) + '/' : ''}"/><title>Topic</title><published>2020-01-01T00:00:00Z</published><updated>2026-10-01T00:00:00Z</updated><content>${body}</content></entry></feed>`;
}
async function invoke(tool: any, input: any, signal?: AbortSignal) {
	const out = await tool.execute('fixture', input, signal, undefined, {});
	return out.details;
}
function checkAttribution(source: string, view: any) {
	for (const record of view.attribution) for (const span of record.spans) {
		expect(view.text.slice(span.output_start, span.output_end)).toBe(source.slice(span.start, span.end));
		for (const q of span.quoted_spans) expect(view.text.slice(q.output_start, q.output_end)).toBe(source.slice(q.start, q.end));
	}
}

describe('record-aware immutable views', () => {
	it('retains observed ancestors ahead of unrelated records under the capture limit', () => {
		const other = Array.from({ length: 200 }, (_, i) => ({ id: 't1_other' + i, kind: 'comment' as const, url, representation: 'reddit_native', text: 'Unrelated' }));
		const source = recordDocument([...other, { id: 't1_target', parent_id: 't1_parent', kind: 'comment', url, representation: 'reddit_native', text: 'Target' }, { id: 't1_parent', parent_id: 't3_abc123', kind: 'comment', url, representation: 'reddit_native', text: 'Ancestor' }, { id: 't3_abc123', kind: 'post', url, representation: 'reddit_atom', text: 'Original post' }], 't1_target', {});
		expect(source.metadata.source_truncated).toBe(true);
		expect(source.records!.slice(0, 3).map(r => r.id)).toEqual(['t1_target', 't1_parent', 't3_abc123']);
		expect(source.records).toHaveLength(200);
	});
	it('attributes nested headings and clipped quote continuations to the returned record', () => {
		const source = recordDocument([
			{ id: 't1_a', kind: 'comment', url, representation: 'reddit_native', author: 'A', text: 'Target body' },
			{ id: 't1_b', kind: 'comment', url: url.replace('target1', 'b'), representation: 'reddit_native', author: 'B', parent_id: 't1_a', date_evidence: [{ kind: 'published', field: 'reddit.created', value: '2020-01-01' }], text: '# Nested heading\n\n> ' + 'quoted signal '.repeat(100) + '\n\nI disagree.\n\n```\n> code, not a quote\n```' },
		], 't1_a', {});
		const store = new DocumentStore(), id = store.put(source);
		const focused: any = store.read(id, { focus: 'disagree', max_chars: 500 });
		expect(focused.target_available).toBe(true); expect(focused.target_selected).toBe(false);
		expect(focused.attribution.map((r: any) => r.id)).toEqual(['t1_b']);
		expect(focused.attribution[0]).toMatchObject({ author: 'B', role: 'context', parent_id: 't1_a' });
		checkAttribution(source.text, focused);
		const quote = source.records![1]!.quotes[0]!;
		expect(source.records![1]!.quotes).toHaveLength(1);
		let page: any = store.read(id, { offset: quote.start + 6, end_offset: quote.end, max_chars: 500 });
		expect(page.text.startsWith('>')).toBe(false);
		let pages = 0;
		while (true) {
			checkAttribution(source.text, page);
			expect(page.attribution[0].id).toBe('t1_b');
			expect(page.attribution[0].spans[0].quoted_spans.length).toBeGreaterThan(0);
			pages++; if (!page.next_cursor) break; page = store.resume(page.next_cursor);
		}
		expect(pages).toBeGreaterThan(1);
	});
	it('anchors mixed Chinese text after a long prefix with original Unicode offsets and no reacquisition', async () => {
		const body = '😀' + '背景'.repeat(3500) + '国产大模型评测 Qwen3';
		const fetch = vi.fn(async () => new Response(body));
		const store = new DocumentStore(), tool = createWebReadTool(undefined, fetch, store);
		const out: any = await invoke(tool, { url: 'https://docs.example/body', focus: '大模型 Qwen3', max_chars: 500 });
		expect(out.text).toContain('大模型');
		const view: any = await invoke(tool, { document_id: out.document_id, focus: '大模型', max_chars: 500 });
		expect(view.text).toContain('大模型');
		for (const span of view.spans) expect(view.text.slice(span.output_start, span.output_end)).toBe(body.slice(span.start, span.end));
		expect(fetch).toHaveBeenCalledTimes(1);
	});
});

describe('Reddit discovery and exact public records', () => {
	it('preserves authored quotes and code, and keeps native and Atom dates distinct', () => {
		const native = parseRedditComments(comment('t1_target1', 't1_parent1', '<blockquote><p>The library is safe.</p></blockquote><p>I disagree.</p><pre><code>&gt; input()</code></pre>'));
		expect(native[0]).toMatchObject({ id: 't1_target1', parent_id: 't1_parent1', author: 'author-t1_target1' });
		expect(native[0]!.text).toContain('> The library is safe.');
		expect(native[0]!.text).toContain('```\n> input()\n```');
		const feed = parseRedditFeed(atom('t1_target1', '&lt;blockquote&gt;&lt;p&gt;Quote&lt;/p&gt;&lt;/blockquote&gt;&lt;p&gt;different observation&lt;/p&gt;'));
		expect(feed[0]!.text).toContain('> Quote');
		expect(feed[0]!.date_evidence?.map(d => d.kind)).toEqual(['published', 'modified']);
		expect(feed[0]!.parent_id).toBeUndefined();
		expect(htmlBody('<p>Before <code>item()</code> after</p>')).toBe('Before `item()` after');
	});
	it('separates post and comment search markup; a challenge is not an empty answer', () => {
		const ctx = JSON.stringify({ action_info: { type: 'comment' }, comment: { id: 't1_target1' }, post: { title: 'Topic' } }).replaceAll('"', '&quot;');
		const html = `<search-telemetry-tracker data-faceplate-tracking-context="${ctx}"><a href="${url}">exact reply</a><blockquote>quote</blockquote></search-telemetry-tracker><faceplate-partial src="/svc/shreddit/search/?cursor=NEXT"></faceplate-partial>`;
		expect(parseRedditSearch(html, 'comments')).toMatchObject({ next: 'NEXT', records: [{ id: 't1_target1', kind: 'comment' }] });
		expect(() => parseRedditSearch(html, 'posts')).toThrow(/markup/);
		expect(() => parseRedditSearch('<script>const label="no results"</script><p>challenge</p>', 'comments')).toThrow(/markup/);
		expect(parseRedditSearch('<search-telemetry-tracker data-faceplate-tracking-context="{&quot;action_info&quot;:{&quot;reason&quot;:&quot;empty&quot;},&quot;search&quot;:{&quot;structure_type&quot;:&quot;search&quot;}}">Nothing found</search-telemetry-tracker>', 'comments').records).toEqual([]);
	});
	it('reloads a missing exact reply, recovers old ancestors and retains differing Atom observations', async () => {
		const fetch = vi.fn(async (raw: string) => {
			const path = new URL(raw).pathname;
			if (path.includes('/comments/r/')) return new Response(Array.from({ length: 200 }, (_, i) => comment('t1_other' + i, 't3_abc123', '<p>Popular but unrelated reply</p>')).join(''));
			if (path.includes('/comment/t1_target1')) return new Response(comment('t1_target1', 't1_parent1', '<blockquote>Old claim</blockquote><p>I disagree.</p>'));
			if (path.includes('/comment/t1_parent1')) return new Response(comment('t1_parent1', 't3_abc123', '<p>Old parent</p>', '2020-01-01T00:00:00Z'));
			return new Response(atom('t1_target1', '&lt;p&gt;Earlier target wording&lt;/p&gt;').replace('</feed>', atom().replace('<feed>', '')));
		});
		const source = await readReddit(url, new Acquisition(new AbortController().signal, 6, fetch));
		expect(fetch).toHaveBeenCalledTimes(4);
		expect(source.metadata).toMatchObject({ acquisition_requests: 4, acquisition_limit: 6, target_id: 't1_target1', partial: true });
		expect(source.metadata).toMatchObject({ source_truncated: true, observed_comments: 202, returned_comments: 198, missing_parent_ids: [], missing_thread_ids: [] });
		expect(source.records!.filter(r => r.id === 't1_target1')).toHaveLength(2);
		expect(source.text).toContain('Earlier target wording'); expect(source.text).toContain('Old parent');
		expect(source.records!.find(r => r.id === 't1_parent1')!.date_evidence![0]!.value).toBe('2020-01-01T00:00:00Z');
		const store = new DocumentStore(), id = store.put(source);
		checkAttribution(source.text, store.read(id, { focus: 'disagree', max_chars: 500 }));
	}, 15000);
	it('fails an absent exact target rather than substituting a popular comment', async () => {
		const fetch = vi.fn(async (raw: string) => new Response(raw.endsWith('/.rss') ? atom() : comment('t1_other1', 't3_abc123', '<p>Other reply</p>')));
		await expect(readReddit(url, new Acquisition(new AbortController().signal, 6, fetch))).rejects.toThrow(/exact public record/);
		expect(fetch).toHaveBeenCalledTimes(3);
	}, 15000);
	it('reconciles URL aliases by native ID while preserving each excerpt and date observation', async () => {
		const fetch = vi.fn(async (_raw: string, init: RequestInit) => {
			const q = JSON.parse(String(init.body)).query;
			return Response.json({ results: [{ url: q === 'a' ? url : url.replace('www.reddit.com', 'reddit.com').replace('topic', 'new_slug'), title: 'Reply', content: q, published_date: q === 'a' ? '2020-01-01' : '2026-10-05' }] });
		});
		vi.stubGlobal('fetch', fetch);
		const out: any = await invoke(createWebSearchTool({ credentials: { tavily: () => 'fixture' }, allowDuckDuckGo: false }), { queries: ['a', 'b'] });
		expect(out.results).toHaveLength(1); expect(out.results[0].additional_snippets[0].snippet).toBe('b');
		expect(out.results[0].date_evidence.map((d: any) => d.source_indices)).toEqual([[0], [1]]);
		expect(fetch).toHaveBeenCalledTimes(2);
	});
});

describe('official X acquisition with explicit host grants', () => {
	it('keeps extended content and typed parent/quote relationships; no implicit empty schema', () => {
		const records = parseXRecords({ data: { id: '123', text: 'short', note_post: { text: 'extended '.repeat(300) }, author_id: '7', created_at: '2026-10-05T00:00:00Z', referenced_posts: [{ id: '122', type: 'replied_to' }, { id: '121', type: 'quoted' }] }, includes: { users: [{ id: '7', username: 'writer' }] } });
		expect(records[0]).toMatchObject({ author: 'writer', parent_id: 'x_122', references: [{ id: 'x_122', type: 'replied_to' }, { id: 'x_121', type: 'quoted' }] });
		expect(records[0]!.text.length).toBeGreaterThan(2000);
		expect(parseXRecords({ meta: { result_count: 0 } })).toEqual([]);
		expect(() => parseXRecords({ errors: [{}] })).toThrow(/no post data/);
		expect(() => parseXRecords({ html: 'challenge' })).toThrow(/missing post records/);
		expect(() => parseXRecords({ data: [{ id: 'bad', text: 'body' }], includes: { posts: [{ id: '123', text: 'context' }] } })).toThrow(/primary post records/);
		expect(parseXRecords({ data: { id: '123', text: '' } })[0]!.text).toBe('');
	});
	it('preserves topic/from/mention query semantics and distinguishes included context from matches', async () => {
		const fetch = vi.fn(async () => Response.json({ data: [{ id: '123', text: 'match' }], includes: { posts: [{ id: '122', text: 'older quoted context' }] }, meta: { next_token: 'NEXT' } }));
		const scope = new Acquisition(new AbortController().signal, 2, fetch, fetch);
		const out = await searchX('Qwen3 from:writer @person -is:retweet', 10, scope, { credential: () => 'fixture-key' }, 'day', 3);
		expect(fetch).toHaveBeenCalledTimes(2); expect(out.incomplete).toBe(true);
		const request = new URL(fetch.mock.calls[0]![0]!);
		expect(request.searchParams.get('query')).toBe('Qwen3 from:writer @person -is:retweet');
		expect(request.searchParams.get('post.fields')).toContain('note_post');
		expect(out.records.every(r => r.id === 'x_123')).toBe(true);
	});
	it('rejects missing credentials and archive grants before any network acquisition', async () => {
		const fetch = vi.fn(), scope = new Acquisition(new AbortController().signal, 6, fetch, fetch), credential = vi.fn(() => undefined);
		await expect(searchX('topic', 8, scope, { credential })).rejects.toThrow(/credential/);
		await expect(searchX('topic', 8, scope, { credential }, 'month')).rejects.toThrow(/fullArchive/);
		expect(credential).toHaveBeenCalledTimes(1); expect(fetch).not.toHaveBeenCalled();
	});
	it('retains exact target, bounded related records and honest missing context; redacts reflected keys', async () => {
		const fetch = vi.fn(async (raw: string) => new URL(raw).pathname.endsWith('/123') ? Response.json({ data: { id: '123', text: 'fixture-key reply', referenced_posts: [{ id: '122', type: 'replied_to' }, { id: '121', type: 'quoted' }] } }) : Response.json({ errors: [{ message: 'unavailable' }] }));
		const scope = new Acquisition(new AbortController().signal, 2, fetch, fetch);
		const source = await readX('https://twitter.com/writer/status/123', scope, { credential: () => 'fixture-key' });
		expect(source.metadata).toMatchObject({ target_id: 'x_123', acquisition_requests: 2, unavailable_related_ids: ['x_122', 'x_121'] });
		expect(source.text).not.toContain('fixture-key');
		expect(source.records![0]!.references![1]!.type).toBe('quoted');
	});
	it.each(['transport', 'body'])('redacts first-request %s failures in both search and exact reads', async (failure) => {
		const fetch = vi.fn(async () => {
			const error = new Error('request failed for fixture-key');
			if (failure === 'transport') throw error;
			return new Response(new ReadableStream({ start(controller) { controller.error(error); } }));
		});
		vi.stubGlobal('fetch', fetch);
		const x = { credential: () => 'fixture-key' };
		await expect(invoke(createWebSearchTool({ credentials: {}, allowDuckDuckGo: false, x }), { query: 'topic', discussions: { platform: 'x' } })).rejects.toThrow('search is temporarily unavailable');
		await expect(invoke(createWebSearchTool({ credentials: {}, allowDuckDuckGo: false, x }), { query: 'topic', discussions: { platform: 'x' } })).rejects.not.toThrow('fixture-key');
		await expect(invoke(createWebReadTool(undefined, fetch, new DocumentStore(), undefined, undefined, { x }), { url: 'https://x.com/writer/status/123' })).rejects.toThrow('request failed for [redacted]');
		expect(fetch).toHaveBeenCalledTimes(3);
	});
	it('keeps successful earlier pages when a later page is refused and never retries automatically', async () => {
		const fetch = vi.fn().mockResolvedValueOnce(Response.json({ data: [{ id: '123', text: 'first' }], meta: { next_token: 'NEXT' } })).mockResolvedValueOnce(new Response('', { status: 429 }));
		const out = await searchX('topic', 8, new Acquisition(new AbortController().signal, 6, fetch, fetch), { credential: () => 'fixture-key' }, 'week', 3);
		expect(out.records).toHaveLength(1); expect(out.incomplete).toBe(true); expect(fetch).toHaveBeenCalledTimes(2);
	});
});

describe('shared acquisition ownership', () => {
	it('reserves initial lanes before optional context and caps actual network calls', async () => {
		const fetch = vi.fn(async () => new Response('ok')), scope = new Acquisition(new AbortController().signal, 3, fetch, fetch);
		scope.reserveInitial(2); scope.beginInitial(); await scope.fetch('https://api.example/one', {}, true);
		await scope.fetch('https://api.example/context', {}, true);
		await expect(scope.fetch('https://api.example/extra', {}, true)).rejects.toThrow(/allowance/);
		scope.beginInitial(); await scope.fetch('https://api.example/two', {}, true);
		expect(scope.used).toBe(3); expect(fetch).toHaveBeenCalledTimes(3);
		expect(fetch.mock.calls.every(call => call[1]?.redirect === 'error')).toBe(true);
	});
	it('drains late acquisition after cancellation and cancels oversized source bodies', async () => {
		const controller = new AbortController(), cancel = vi.fn();
		const response = new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(100)); }, cancel }));
		const fetch = vi.fn(async () => { controller.abort(new Error('cancelled')); return response; });
		await expect(new Acquisition(controller.signal, 6, fetch, fetch).fetch('https://api.example', {}, true)).rejects.toThrow('cancelled');
		expect(cancel).toHaveBeenCalledTimes(1);
		const oversizedCancel = vi.fn();
		await expect(sourceText(new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(101)); }, cancel: oversizedCancel })), 100)).rejects.toThrow(/byte limit/);
		expect(oversizedCancel).toHaveBeenCalledTimes(1);
	});
});

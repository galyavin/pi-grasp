import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Acquisition } from '../src/acquisition.js';
import { DocumentStore } from '../src/documents.js';
import { hnBody, hnTargetId, parseHNSearch, searchHN } from '../src/hn-source.js';
import { createWebSearchTool } from '../src/web.js';

vi.mock('../src/provider-http.js', () => ({ fetchProvider: (url: string, init: RequestInit) => globalThis.fetch(url, init), fetchPublic: (url: string, init: RequestInit) => globalThis.fetch(url, init) }));
let directory: string, logPath: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 't18-hn-')); logPath = join(directory, 'usage.jsonl'); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); rmSync(directory, { recursive: true, force: true }); });
// Which lane answered, and how, is host-only: it is read from the usage log, never from the result.
const lanes = (): any[] => existsSync(logPath) ? readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(record => record.type === 'lane') : [];
const GENERIC = 'search is temporarily unavailable; retry after 30 s';
const url = (id: string) => 'https://news.ycombinator.com/item?id=' + id;
const hit = (id = '101', body = '<p>Only the body mentions idempotency.</p>', type = 'comment') => ({ objectID: id, _tags: [type], author: 'writer', comment_text: body, story_text: body, story_title: 'Unrelated title', title: 'Unrelated title', parent_id: 100, story_id: 100, created_at: '2026-10-05T00:00:00Z', created_at_i: 1791158400, updated_at: '2026-10-06T00:00:00Z', points: 0, url: 'https://article.example/original' });
const envelope = (hits: any[], page = 0, nbPages = 1) => ({ hits, page, nbPages, nbHits: Math.max(hits.length, nbPages) });
const tool = (store?: DocumentStore) => createWebSearchTool({ credentials: { tavily: () => 'fixture' }, allowDuckDuckGo: false, usageLog: logPath }, store);
// `hn` selects the discussion platform; the rest is the ordinary search input.
async function invoke(input: any, store?: DocumentStore) {
	const { hn, ...rest } = input;
	const out = await tool(store).execute('hn', { ...rest, discussions: { platform: 'hn', ...(hn ?? {}) } }, undefined, undefined, {} as never);
	expect(JSON.stringify(out.details).length).toBeLessThanOrEqual(input.max_chars ?? 12000);
	return out.details as any;
}
async function web(input: any) {
	return (await tool().execute('web', input, undefined, undefined, {} as never)).details as any;
}

describe('indexed HN discovery through discussions', () => {
	it('retains body-only, zero-point hits with observed identities and unhighlighted HTML semantics', async () => {
		const body = '<blockquote><p>Safe claim 汉字</p></blockquote><p>I disagree. <a href="https://good.example/a(b)">x](https://evil.example/)</a></p><pre><code>&gt; code</code></pre><p>&gt; literal indicator</p>';
		const payload = envelope([{ ...hit('101', body), _highlightResult: { comment_text: { value: '<em>Invented highlighted claim</em>' } } }]);
		const fetch = vi.fn(async () => Response.json(payload)); vi.stubGlobal('fetch', fetch);
		const store = new DocumentStore();
		try {
			const out = await invoke({ query: 'Safe claim 汉字', hn: { type: 'comments' } }, store), result = out.results[0];
			expect(result).toMatchObject({ source_id: 'hn_101', url: url('101'), title: 'Unrelated title', snippet: hnBody(body), source_context: [{ id: 'hn_101', kind: 'comment', representation: 'hn_index', author: 'writer', parent_id: 'hn_100', thread_id: 'hn_100', source_indices: [0] }] });
			expect(result.snippet).not.toContain('Invented');
			const retained: any = store.read(out.document_id, { max_chars: 20000 });
			expect(retained.attribution[0]).toMatchObject({ id: 'hn_101', kind: 'comment', representation: 'hn_index; rank=1; query=0' });
			const quote = retained.attribution[0].spans.flatMap((s: any) => s.quoted_spans);
			expect(quote.map((s: any) => retained.text.slice(s.output_start, s.output_end))).toEqual(['> Safe claim 汉字\n']);
			expect(store.links(out.document_id).links).toContainEqual({ url: 'https://good.example/a%28b%29', text: 'x](https://evil.example/)', kind: 'link' });
			const focused: any = store.read(out.document_id, { focus: 'Safe claim 汉字', max_chars: 500 });
			for (const a of focused.attribution) for (const s of a.spans) expect(focused.text.slice(s.output_start, s.output_end)).toBe(retained.text.slice(s.start, s.end));
			expect(fetch).toHaveBeenCalledTimes(1);
		} finally { store.clear(); }
	});
	it('preserves competing creation declarations and leaves index update meaning unspecified', () => {
		const record = parseHNSearch(envelope([{ ...hit(), created_at_i: 1577836800 }]), 'comments').records[0]!;
		expect(record.date_evidence).toEqual([
			{ kind: 'published', field: 'hn_index.created_at', value: '2026-10-05T00:00:00Z', parsed: '2026-10-05T00:00:00.000Z' },
			{ kind: 'published', field: 'hn_index.created_at_i', value: '1577836800', parsed: '2020-01-01T00:00:00.000Z' },
			{ kind: 'unspecified', field: 'hn_index.updated_at', value: '2026-10-06T00:00:00Z', parsed: '2026-10-06T00:00:00.000Z' },
		]);
	});
	it('passes the exact query and bounded recency window; filters discussion hosts locally', async () => {
		vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-06T00:00:00Z'));
		const fetch = vi.fn(async () => Response.json(envelope([hit('100', '', 'story')]))); vi.stubGlobal('fetch', fetch);
		const query = '并发 concurrency -exclude "Exact Entity"';
		const out = await invoke({ query, freshness: 'month', include_domains: ['article.example'] });
		const parsed = new URL(fetch.mock.calls[0]![0]);
		expect(parsed.searchParams.get('query')).toBe(query);
		expect(parsed.searchParams.get('tags')).toBe('story');
		expect(parsed.searchParams.get('numericFilters')).toBe('created_at_i>=1788652800,created_at_i<=1791244800');
		expect(out).toMatchObject({ results: [], filtered_candidates: 1, freshness_verified: false, acquisition_requests: 1 });
		expect(fetch.mock.calls[0]![1]?.redirect).toBe('error');
	});
	it.each([{}, { hits: [] }, envelope([{ ...hit(), objectID: 'bad' }]), { ...envelope([]), nbHits: 10 }, { hits: [], page: 0, nbPages: 0, nbHits: 1 }])('rejects changed/malformed responses rather than certifying emptiness', async value => {
		vi.stubGlobal('fetch', vi.fn(async () => Response.json(value)));
		await expect(invoke({ query: 'q' })).rejects.toThrow(GENERIC);
		expect(lanes().at(-1)).toMatchObject({ backend: 'hn', outcome: 'failed', failure: expect.stringMatching(/hn_index_schema_changed/) });
	});
	it('distinguishes genuine empty, refused and partial results', async () => {
		const fetch = vi.fn(async () => Response.json({ hits: [], page: 0, nbPages: 0, nbHits: 0 })); vi.stubGlobal('fetch', fetch);
		await invoke({ query: 'q' });
		expect(lanes().at(-1)?.outcome).toBe('answered_empty');
		fetch.mockImplementation(async () => new Response('denied', { status: 403 }));
		await expect(invoke({ query: 'q' })).rejects.toThrow(GENERIC);
		expect(lanes().at(-1)).toMatchObject({ outcome: 'refused', failure: expect.stringMatching(/acquisition_http_403/) });
		fetch.mockImplementation(async () => Response.json(envelope([hit(), { ...hit('102'), _tags: ['story'] }])));
		await invoke({ query: 'q', hn: { type: 'comments' } });
		expect(lanes().at(-1)).toMatchObject({ outcome: 'answered', source_truncated: true, candidate_count: 1 });
	});
	it('preserves earlier observations on later-page refusal, without fallback', async () => {
		const fetch = vi.fn(async (raw: string) => new URL(raw).searchParams.get('page') === '0' ? Response.json(envelope([hit()], 0, 3)) : new Response('rate limit', { status: 429 })); vi.stubGlobal('fetch', fetch);
		const out = await invoke({ query: 'q', hn: { type: 'comments', pages: 3 }, limit: 3 });
		expect(out).toMatchObject({ acquisition_requests: 2, results: [{ source_id: 'hn_101' }] });
		expect(lanes()).toEqual([expect.objectContaining({ outcome: 'answered', source_truncated: true })]);
		expect(fetch).toHaveBeenCalledTimes(2);
	});
	it('shares the six-request allowance across three variants and their pages', async () => {
		const fetch = vi.fn(async () => Response.json(envelope([hit()], 0, 3))); vi.stubGlobal('fetch', fetch);
		const out = await invoke({ queries: ['q0', 'q1', 'q2'], hn: { type: 'comments', pages: 3 }, max_chars: 40000 });
		expect(out.acquisition_requests).toBeLessThanOrEqual(6); expect(fetch).toHaveBeenCalledTimes(out.acquisition_requests);
		expect(lanes()).toHaveLength(3); expect(lanes().every(l => l.outcome === 'answered' && l.source_truncated === true && l.kind === 'discussion')).toBe(true);
	});
	it('drains a cancelled body acquisition', async () => {
		const controller = new AbortController(), cancel = vi.fn();
		const fetch = vi.fn(async () => { controller.abort(); return new Response(new ReadableStream({ cancel })); });
		await expect(searchHN('q', { type: 'comments' }, 8, new Acquisition(controller.signal, 6, fetch as never))).rejects.toThrow();
		expect(cancel).toHaveBeenCalledTimes(1);
	});
	it('keeps indexed HN to an explicit discussions request and validates selection before acquisition', async () => {
		const fetch = vi.fn(async () => Response.json({ results: [] })); vi.stubGlobal('fetch', fetch);
		await web({ query: 'q' });
		expect(fetch.mock.calls[0]![0]).not.toContain('hn.algolia');
		for (const hn of [{ type: 'posts' }, { type: 'stories', pages: 4 }, { subreddit: 'rust' }]) await expect(invoke({ query: 'q', hn })).rejects.toThrow();
		expect(fetch).toHaveBeenCalledTimes(1);
	});
});

describe('HN identity and retention', () => {
	it('retains native identity and kind', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => Response.json(envelope([hit()]))));
		const store = new DocumentStore();
		try {
			const out = await invoke({ query: 'q', hn: { type: 'comments' } }, store);
			expect(out.results).toHaveLength(1);
			const result = out.results[0], context = result.source_context.find((c: any) => c.id === 'hn_101');
			expect(context).toMatchObject({ kind: 'comment', author: 'writer', representation: 'hn_index' });
			expect(result.platform).toBe('hn'); expect(result.rank).toBe(1);
			const retained: any = store.read(out.document_id, { max_chars: 20000 });
			expect(retained.attribution.find((a: any) => a.id === 'hn_101')).toMatchObject({ kind: 'comment', representation: 'hn_index; rank=1; query=0' });
		} finally { store.clear(); }
	});
	it('keeps distinct fragment targets, the story and external article separate', async () => {
		expect(hnTargetId(url('100') + '#101')).toBe('101');
		vi.stubGlobal('fetch', vi.fn(async () => Response.json({ results: [url('100'), url('100') + '#101', url('100') + '#102', 'https://article.example/original'].map((url, i) => ({ url, title: String(i), content: 'Evidence' })) })));
		expect((await web({ query: 'q' })).results).toHaveLength(4);
	});
	it('optional identity and context recover from retained snapshots under preview pressure', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => Response.json(envelope(Array.from({ length: 8 }, (_, i) => ({ ...hit(String(101 + i)), author: 'A'.repeat(100), story_title: 'Long title '.repeat(25) }))))));
		const store = new DocumentStore();
		try {
			const out = await invoke({ query: 'q', hn: { type: 'comments' }, max_chars: 2000, snippet_chars: 100 }, store);
			expect(out.source_context_omitted).toBe(true); expect(out.results.length).toBeGreaterThan(0);
			const retained: any = store.read(out.document_id, { max_chars: 20000 });
			expect(retained.attribution[0]).toMatchObject({ id: 'hn_101', kind: 'comment', author: 'A'.repeat(100) });
			expect(out.acquisition_requests).toBe(1);
		} finally { store.clear(); }
	});
	it('identity enrichment cannot evict otherwise admitted URLs', async () => {
		const fetch = vi.fn(async () => Response.json(envelope(Array.from({ length: 8 }, (_, i) => ({ ...hit(String(101 + i)), author: undefined, parent_id: undefined, story_id: undefined, created_at: undefined, created_at_i: undefined, updated_at: undefined }))))); vi.stubGlobal('fetch', fetch);
		const input = { query: 'q', hn: { type: 'comments' }, max_chars: 2000, snippet_chars: 100 };
		const baseline = await invoke(input);
		fetch.mockImplementation(async () => Response.json(envelope(Array.from({ length: 8 }, (_, i) => ({ ...hit(String(101 + i)), author: 'A'.repeat(100) })))));
		const enriched = await invoke(input);
		expect(enriched.results.map((r: any) => r.url)).toEqual(baseline.results.map((r: any) => r.url));
		expect(enriched.source_context_omitted).toBe(true);
		expect(enriched.acquisition_requests).toBe(1);
	});
});

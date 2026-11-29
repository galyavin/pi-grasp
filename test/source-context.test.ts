import { afterEach, describe, expect, it, vi } from 'vitest';
import { DocumentStore } from '../src/documents.js';
import { parseRedditSearch } from '../src/reddit-source.js';
import { parseXRecords } from '../src/x-source.js';
import { createWebSearchTool } from '../src/web.js';

vi.mock('../src/provider-http.js', () => ({ fetchProvider: (url: string, init: RequestInit) => globalThis.fetch(url, init), fetchPublic: (url: string, init: RequestInit) => globalThis.fetch(url, init) }));
afterEach(() => vi.unstubAllGlobals());
const tool = (store?: DocumentStore) => createWebSearchTool({ credentials: {}, allowDuckDuckGo: false, x: { credential: () => 'fixture-key' } }, store);
async function invoke(input: any, store?: DocumentStore) {
	const out = await tool(store).execute('context', { discussions: { platform: 'x' }, ...input }, undefined, undefined, {} as never);
	expect(JSON.stringify(out.details).length).toBeLessThanOrEqual(input.max_chars ?? 12000);
	return out.details as any;
}
function payload(author = 'writer', rich = false, count = 1) {
	return { data: Array.from({ length: count }, (_, i) => ({ id: String(123 + i), text: 'Authored evidence', author_id: '7',
		...(rich ? { conversation_id: '100', referenced_posts: Array.from({ length: 100 }, (_, n) => ({ id: String(1000 + n), type: n ? 'quoted' : 'replied_to' })) } : {}),
		public_metrics: { like_count: 50 } })), includes: { users: [{ id: '7', username: author }] } };
}

describe('source context delivery', () => {
	it('keeps native author identity and conversation, without synthesizing missing fields or engagement', () => {
		const record = parseXRecords(payload('writer', true))[0]!;
		expect(record).toMatchObject({ author: 'writer', author_id: '7', thread_id: 'x_100', parent_id: 'x_1000' });
		expect(record).not.toHaveProperty('public_metrics');
		const missing = parseXRecords({ data: { id: '123', author_id: '7', text: 'Body' } })[0]!;
		expect(missing.author).toBeUndefined();
		expect(missing.thread_id).toBeUndefined();
		expect(missing.author_id).toBe('7');
	});
	it('retains only established Reddit search relationships', () => {
		const ctx = { action_info: { type: 'comment' }, comment: { id: 't1_abc', parent_id: 't1_parent' }, post: { title: 'Topic' } };
		const html = `<search-telemetry-tracker data-faceplate-tracking-context='${JSON.stringify(ctx)}'><a href="/r/test/comments/postid/topic/abc/">Topic</a><p>Body</p></search-telemetry-tracker>`;
		const r = parseRedditSearch(html, 'comments').records[0]!;
		expect(r).toMatchObject({ thread_id: 't3_postid', parent_id: 't1_parent' });
		expect(r.author).toBeUndefined();
	});
	it('attributes conflicting context to its query observation and retains it through expansion', async () => {
		const fetch = vi.fn(async (raw: string) => Response.json(payload(new URL(raw).searchParams.get('query') === 'q0' ? 'first-writer' : 'second-writer', true)));
		vi.stubGlobal('fetch', fetch);
		const store = new DocumentStore();
		try {
			const out = await invoke({ queries: ['q0', 'q1'], max_chars: 40000 }, store);
			const r = out.results[0];
			expect(r.source_context.map((c: any) => [c.author, c.source_indices])).toEqual([['first-writer', [0]], ['second-writer', [1]]]);
			for (const c of r.source_context) expect(r.sources[c.source_indices[0]].query_index).toBe(c.source_indices[0]);
			const retained: any = store.read(out.document_id, { max_chars: 200000 });
			expect(retained.attribution.map((a: any) => [a.author, a.author_id, a.thread_id])).toEqual([['first-writer', '7', 'x_100'], ['second-writer', '7', 'x_100']]);
			expect(retained.attribution[1].references).toHaveLength(100);
			expect(out.acquisition_requests).toBe(2);
			expect(fetch).toHaveBeenCalledTimes(2);
		} finally { store.clear(); }
	});
	it.each([2000, 2200, 4000, 12000])('enrichment cannot change URL admission at %i characters', async max_chars => {
		const fetch = vi.fn(async () => Response.json(payload('writer', false, 8)));
		vi.stubGlobal('fetch', fetch);
		const input = { query: 'q', limit: 8, max_chars, snippet_chars: 100 };
		const baseline = await invoke(input);
		fetch.mockImplementation(async () => Response.json(payload('writer', true, 8)));
		const store = new DocumentStore();
		try {
			const out = await invoke(input, store);
			expect(out.results.map((r: any) => r.url)).toEqual(baseline.results.map((r: any) => r.url));
			expect(out.results.map((r: any) => r.title)).toEqual(baseline.results.map((r: any) => r.title));
			expect(out.source_context_omitted).toBe(true);
			const retained: any = store.read(out.document_id, { max_chars: 200000 });
			expect(retained.attribution[0]).toMatchObject({ author: 'writer', parent_id: 'x_1000', thread_id: 'x_100' });
			expect(retained.attribution[0].referenced_ids).toHaveLength(100);
			expect(out.acquisition_requests).toBe(1);
		} finally { store.clear(); }
	});
	it('reports unavailable recovery while preserving successful results', async () => {
		const fetch = vi.fn(async () => Response.json(payload('writer', true, 8))); vi.stubGlobal('fetch', fetch);
		const store = new DocumentStore({ documents: 1, bytes: 100000 });
		try {
			await store.withRetention(async () => {
				store.put({ text: 'Protected source', metadata: {} });
				const out = await invoke({ query: 'q', limit: 8, max_chars: 2000 }, store);
				expect(out).toMatchObject({ storage_unavailable: true, source_context_omitted: true });
				expect(out.results.length).toBeGreaterThan(0);
				expect(out.document_id).toBeUndefined();
			});
		} finally { store.clear(); }
		expect(fetch).toHaveBeenCalledTimes(1);
	});
});

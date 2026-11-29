import { readFileSync, writeFileSync } from 'node:fs';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { DocumentStore } from '../src/documents.js';
import { hnBody } from '../src/hn-source.js';
import { createWebReadTool, createWebSearchTool } from '../src/web.js';

vi.mock('../src/provider-http.js', () => ({ fetchProvider: (url: string, init: RequestInit) => globalThis.fetch(url, init), fetchPublic: (url: string, init: RequestInit) => globalThis.fetch(url, init) }));
afterEach(() => vi.unstubAllGlobals());
const cases = JSON.parse(readFileSync(new URL('./fixtures/hn-evidence-cases.json', import.meta.url), 'utf8')) as Array<{ id: string; query: string; question: string; body: string; expected: string[]; unsupported: string; native: string }>;
const receipts: any[] = [];
const item = (id: string) => 'https://news.ycombinator.com/item?id=' + id;

/** Test caller owns aggregate visible mechanics; it cannot observe provider internals. */
class Journey {
	requests = 0;
	deliveredChars = 0;
	outputs: Array<{ stage: string; result: any }> = [];
	constructor(readonly requestLimit = 6, readonly textLimit = 40000) {}
	request() { if (this.requests >= this.requestLimit) throw new Error('comparison_request_limit'); this.requests++; }
	async call(stage: string, action: () => Promise<any>) {
		if (this.deliveredChars >= this.textLimit) throw new Error('comparison_text_limit');
		let result;
		try { result = await action(); } catch (error) { result = { error: error instanceof Error ? error.message : String(error) }; }
		// Count the entire delivered object, including content, details and errors;
		// counting only body text would hide metadata and duplicated serialized text.
		this.deliveredChars += JSON.stringify(result).length;
		this.outputs.push({ stage, result });
		if (this.deliveredChars > this.textLimit) throw new Error('comparison_text_limit');
		return result;
	}
}

function nativePage(id: string, body: string, isComment: boolean) {
	const age = isComment ? '2026-10-05T00:00:00' : '2020-01-01T00:00:00';
	return `<table class="fatitem"><tr class="athing" id="${id}"><td>${isComment ? '' : '<span class="titleline"><a href="https://article.example/original">Old original discussion</a></span>'}</td></tr><tr><td class="subtext"><span class="comhead"><a class="hnuser">writer</a><span class="age" title="${age}">age</span>${isComment ? '<a href="item?id=100">parent</a><a href="item?id=100#101">context</a>' : ''}</span></td></tr><tr><td><div class="${isComment ? 'commtext' : 'toptext'}">${body}</div></td></tr></table>`;
}

describe('fixed evidence acquisition comparison', () => {
	it.each(cases)('$id: checks delivery, not answer quality', async fixture => {
		const payload = { hits: [{ objectID: '101', _tags: ['comment'], author: 'writer', parent_id: 100, story_id: 100, story_title: 'Old unrelated title', comment_text: fixture.body, created_at: '2026-10-05T00:00:00Z' }], page: 0, nbPages: 1, nbHits: 1 };
		const strategies: Record<string, any> = {};
		// These paths and their budgets are fixed before any candidate runs.
		for (const strategy of ['generic_search', 'direct_index_json', 'hn_search']) {
			const journey = new Journey(), store = new DocumentStore();
			const fetch = vi.fn(async (raw: string) => {
				journey.request(); const url = new URL(raw);
				if (url.hostname === 'hn.algolia.com') return Response.json(payload);
				if (url.hostname !== 'news.ycombinator.com') return Response.json({ results: [{ title: 'Generic index excerpt', url: item('101'), content: hnBody(fixture.body) }] });
				const id = url.searchParams.get('id')!, body = id === '100' ? 'Original discussion from 2020.' : fixture.native === 'same' ? fixture.body : fixture.native === 'unavailable' ? '' : fixture.native;
				return new Response(nativePage(id, body, id === '101'));
			});
			vi.stubGlobal('fetch', fetch);
			const read = createWebReadTool(undefined, fetch as never, store), search = createWebSearchTool({ credentials: { tavily: () => 'fixture-only' }, allowDuckDuckGo: false }, store);
			const callRead = (input: any) => read.execute('comparison', input, undefined, undefined, {} as never);
			try {
				let discovery;
				if (strategy === 'direct_index_json') discovery = await journey.call('discovery', () => callRead({ url: `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(fixture.query)}&tags=comment&hitsPerPage=8`, max_chars: 4000 }));
				else discovery = await journey.call('discovery', () => search.execute('comparison', { query: fixture.query, ...(strategy === 'hn_search' ? { discussions: { platform: 'hn', type: 'comments' } } : {}), max_chars: 4000, snippet_chars: 400 }, undefined, undefined, {} as never));
				expect(discovery.error).toBeUndefined();
				const retained = await journey.call('retained_expansion', () => callRead({ document_id: discovery.details.document_id, max_chars: 4000 }));
				const native = await journey.call('native_read', () => callRead({ url: item('101'), max_chars: 4000 }));
				expect(journey.requests).toBe(fixture.native === 'unavailable' ? 2 : 3);
				expect(journey.deliveredChars).toBeLessThanOrEqual(40000);
				const indexText = strategy === 'direct_index_json' ? hnBody(JSON.parse(retained.details.text).hits[0].comment_text) : retained.details.text;
				for (const expected of fixture.expected.filter(e => !e.startsWith('Current correction:'))) expect(indexText).toContain(expected);
				if (strategy === 'hn_search') {
					expect(retained.details.attribution[0]).toMatchObject({ id: 'hn_101', kind: 'comment', author: 'writer', parent_id: 'hn_100', thread_id: 'hn_100' });
					if (fixture.id === 'qualification') expect(retained.details.attribution[0].spans.flatMap((s: any) => s.quoted_spans)).toHaveLength(1);
				} else expect(strategy === 'generic_search' ? retained.details.attribution[0].kind : retained.details.attribution).toBe(strategy === 'generic_search' ? 'excerpt' : undefined);
				if (fixture.native === 'unavailable') expect(native.error).toContain('hn_target_unavailable');
				else {
					expect(native.details).toMatchObject({ target_available: true, target_selected: true, source_version_verified: false });
					expect(native.details.text).toContain('2020-01-01T00:00:00');
					if (fixture.native !== 'same') { expect(native.details.text).toContain(fixture.native); expect(native.details.text).not.toContain('all retries succeed'); }
				}
				strategies[strategy] = { requests: journey.requests, delivered_chars: journey.deliveredChars, outputs: journey.outputs };
			} finally { store.clear(); }
		}
		receipts.push({ ...fixture, strategies });
	});
	it('counts retained metadata and failed delivery; rejects acquisition beyond the aggregate allowance', async () => {
		const journey = new Journey(1, 100);
		await journey.call('expansion', async () => ({ content: [{ type: 'text', text: 'short' }], details: { metadata: 'retained' } }));
		await expect(journey.call('failure', async () => { throw new Error('source unavailable'); })).rejects.toThrow('comparison_text_limit');
		expect(journey.outputs[1].result.error).toBe('source unavailable');
		journey.request(); expect(() => journey.request()).toThrow('comparison_request_limit');
	});
});

// Explicitly requested local receipt output only; ordinary tests mutate no assets.
afterAll(() => { if (process.env.PI_EVIDENCE_COMPARISON_OUT) writeFileSync(process.env.PI_EVIDENCE_COMPARISON_OUT, JSON.stringify({ limits: { requests: 6, serialized_chars: 40000 }, cases: receipts }, null, 2) + '\n'); });

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Acquisition } from '../src/acquisition.js';
import { PublicWebClient } from '../src/public-web.js';
import { createWebSearchTool } from '../src/web.js';

vi.mock('../src/provider-http.js', () => ({ fetchProvider: (url: string, init: RequestInit) => globalThis.fetch(url, init), fetchPublic: (url: string, init: RequestInit) => globalThis.fetch(url, init) }));
let directory: string, logPath: string;
const cleanup: Array<() => void | Promise<void>> = [];
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'review-sent-')); logPath = join(directory, 'usage.jsonl'); });
afterEach(async () => { vi.unstubAllGlobals(); for (const step of cleanup.splice(0).reverse()) await step(); rmSync(directory, { recursive: true, force: true }); });
const lanes = (): any[] => existsSync(logPath) ? readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((record) => record.type === 'lane') : [];
const hit = { objectID: '101', _tags: ['comment'], author: 'w', comment_text: '<p>body</p>', story_text: '<p>body</p>', story_title: 't', title: 't', parent_id: 100, story_id: 100, created_at: '2026-10-05T00:00:00Z', created_at_i: 1791158400, updated_at: '2026-10-06T00:00:00Z', points: 0, url: 'https://article.example/original' };

it('a lane whose first request connected stays sent when a later request in the same lane is refused before connect', async () => {
	// The second page goes to a private address, so the real transport refuses it before any connection (a never-sent error).
	vi.stubGlobal('fetch', vi.fn(async (raw: string) => new URL(raw).searchParams.get('page') === '0'
		? Response.json({ hits: [hit], page: 0, nbPages: 3, nbHits: 3 })
		: new PublicWebClient().fetch('http://127.0.0.1/never')));
	const search = createWebSearchTool({ credentials: { tavily: () => 'fixture' }, allowDuckDuckGo: false, usageLog: logPath });
	await search.execute('hn', { query: 'q', discussions: { platform: 'hn', type: 'comments', pages: 2 } }, undefined, undefined, {} as never).catch(() => undefined);
	expect(lanes()).toEqual([expect.objectContaining({ backend: 'hn', sent: true })]);
});

it('a request that reached a connect stays sent when the connection then fails', async () => {
	let requests = 0;
	const server: Server = createServer((request) => { requests++; request.socket.destroy(); });
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	cleanup.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
	const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const client = new PublicWebClient({ allowPrivateOrigins: new Set([origin]) });
	const sent: boolean[] = [];
	const acquisition = new Acquisition(new AbortController().signal, 5, undefined, (url, init) => client.fetchProvider(url, init));
	await expect(acquisition.fetch(`${origin}/search`, {}, true, (value) => sent.push(value))).rejects.toThrow();
	expect(requests).toBe(1);
	expect(sent).toEqual([true]);
});

it('each lane keeps its own count: a lane refused before connect stays unsent while another lane connected', async () => {
	vi.stubGlobal('fetch', vi.fn(async (raw: string) => new URL(raw).searchParams.get('query') === 'alpha'
		? Response.json({ hits: [hit], page: 0, nbPages: 1, nbHits: 1 })
		: new PublicWebClient().fetch('http://127.0.0.1/never')));
	const search = createWebSearchTool({ credentials: { tavily: () => 'fixture' }, allowDuckDuckGo: false, usageLog: logPath });
	await search.execute('hn2', { queries: ['alpha', 'beta'], discussions: { platform: 'hn', type: 'comments', pages: 1 } }, undefined, undefined, {} as never).catch(() => undefined);
	expect(lanes().map((lane) => [lane.query_index, lane.sent])).toEqual(expect.arrayContaining([[0, true], [1, false]]));
	expect(lanes()).toHaveLength(2);
});

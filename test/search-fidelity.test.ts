import { afterEach, describe, expect, it, vi } from "vitest";
import { DocumentStore } from "../src/documents.js";
import { createWebSearchTool, parseDuckDuckGoHtml } from "../src/web.js";
import { keys } from "./keys.js";

afterEach(() => { vi.unstubAllGlobals(); });

type SearchInput = Parameters<ReturnType<typeof createWebSearchTool>["execute"]>[1];
type PublicResult = { title: string; url: string; snippet: string; rank: number; sources?: Array<{ rank: number; query_index?: number }>; additional_snippets?: Array<{ snippet: string; source_indices: number[] }>; date_evidence?: unknown[] };
type SearchDetails = { results: PublicResult[]; snippets_truncated?: boolean; document_id?: string; storage_unavailable?: boolean; date_evidence_omitted?: boolean; query_issues?: Array<{ query_index: number; status: string }> };
async function search(input: SearchInput, store?: DocumentStore) {
	const tool = createWebSearchTool({ credentials: keys({ tavily: "test" }), allowDuckDuckGo: false }, store);
	const raw = await tool.execute("fidelity", input, undefined, undefined, {} as never);
	const content = raw.content[0];
	if (content?.type !== "text") throw new Error("Missing search output");
	expect(JSON.parse(content.text)).toEqual(raw.details);
	expect(content.text.length).toBeLessThanOrEqual(input.max_chars ?? 12000);
	return raw.details as SearchDetails;
}

const queries = ["q0", "q1", "q2"];
function mockSearch(snippets: string[], count = 1, metadataLength = 0) {
	const fetch = vi.fn(async (_url: unknown, init: RequestInit) => {
		const { query } = JSON.parse(String(init.body));
		return Response.json({ results: Array.from({ length: count }, (_, i) => ({
			url: `https://docs.example/${"x".repeat(metadataLength)}${i}`, title: `Source ${"x".repeat(metadataLength)}${i}`, content: snippets[Number(query.slice(1))],
		})) });
	});
	vi.stubGlobal("fetch", fetch);
	return fetch;
}

describe("DuckDuckGo result association", () => {
	it("handles reordered/single-quoted attributes and snippet tags without borrowing from the next row", () => {
		const results = parseDuckDuckGoHtml(`
			<div class="result"><h2><a href='https://one.example' class='result__a'>First <b>title</b></a></h2>
				<span class='result__snippet'>First <em>summary</em></span></div>
			<div class="result"><a class="result__a" href="https://two.example">No snippet</a></div>
			<div class="result"><a class="result__a" href="https://three.example">Third</a>
				<div class="result__snippet">Third summary</div></div>`, 8);
		expect(results).toEqual([
			{ title: "First title", url: "https://one.example", snippet: "First summary" },
			{ title: "No snippet", url: "https://two.example", snippet: "" },
			{ title: "Third", url: "https://three.example", snippet: "Third summary" },
		]);
	});

	it("preserves unwrapped links, accepting only unambiguous snippets", () => {
		const results = parseDuckDuckGoHtml(`
			<a class="result__a" href="https://one.example">One</a>
			<span class="result__snippet">Adjacent</span>
			<a class="result__a" href="https://two.example">Two</a>
			<section><a class="result__a" href="https://three.example">Three</a>
				<span class="result__snippet">Three summary</span></section>
			<div class="result"><a class="result__a" href="https://four.example">Four</a>
				<a class="result__a" href="https://five.example">Five</a>
				<span class="result__snippet">Ambiguous</span></div>`, 8);
		expect(results.map((r) => r.snippet)).toEqual(["Adjacent", "", "Three summary", "", ""]);
	});

	it("decodes entities once, unwraps redirects and preserves direct URL identity", () => {
		const direct = "https://EXAMPLE.com:443/a%2Fb?q=literal&amp;value#part";
		const results = parseDuckDuckGoHtml(`
			<a href="${direct.replaceAll("&", "&amp;")}" class="result__a">Literal &amp;amp; value</a>
			<span class="result__snippet">Keep &amp;amp; literal</span>
			<a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(direct)}&amp;rut=x">Wrapped</a>`, 2);
		expect(results.map((r) => r.url)).toEqual([direct, direct]);
		expect(results[0]).toMatchObject({ title: "Literal &amp; value", snippet: "Keep &amp; literal" });
		for (const url of ["https://example.com/?uddg=https%3A%2F%2Fother.example", "https://duckduckgo.com/?uddg=https%3A%2F%2Fother.example"]) {
			expect(parseDuckDuckGoHtml(`<a class="result__a" href="${url}">Direct</a>`, 1)[0]?.url).toBe(url);
		}
	});

	it("does not treat a nested result as an adjacent unwrapped snippet", () => {
		const results = parseDuckDuckGoHtml('<a class="result__a" href="https://one.example">One</a><div class="result__snippet"><a class="result__a" href="https://two.example">Two</a><span class="result__snippet">Second summary</span></div>', 8);
		expect(results.map((r) => r.snippet)).toEqual(["", "Second summary"]);
	});

	it("keeps original ranks after invalid anchors and still refuses unrecognized markup", async () => {
		const fetch = vi.fn(async () => new Response('<div class="result"><a class="result__a" href="https://empty.example"></a></div><div class="result"><a href="https://valid.example" class="result__a">Valid</a></div>'));
		vi.stubGlobal("fetch", fetch);
		const tool = createWebSearchTool();
		const out = await tool.execute("ddg", { query: "q", limit: 1 }, undefined, undefined, {} as never);
		expect((out.details as SearchDetails).results[0]?.rank).toBe(2);
		fetch.mockImplementation(async () => new Response('<a class="not-result__a" href="https://fake.example">Challenge</a>'));
		// Unrecognized markup is still denial, never "no results"; the caller sees only the generic message.
		await expect(tool.execute("ddg", { query: "q" }, undefined, undefined, {} as never)).rejects.toThrow("search is temporarily unavailable; retry after 30 s");
	});
});

describe("attributed duplicate URL excerpts", () => {
	it("shows conflicting query excerpts separately with exact provenance and no extra requests", async () => {
		const snippets = ["Retries are available.", "Free plan excludes retries.", "Free plan includes retries."];
		const fetch = mockSearch(snippets);
		const store = new DocumentStore();
		const out = await search({ queries }, store);
		expect(out.results).toHaveLength(1);
		const result = out.results[0]!;
		expect(result.snippet).toBe(snippets[0]);
		expect(result.additional_snippets).toEqual([
			{ snippet: snippets[1], source_indices: [1] },
			{ snippet: snippets[2], source_indices: [2] },
		]);
		for (const extra of result.additional_snippets!) {
			const source = result.sources![extra.source_indices[0]!]!;
			expect(source.rank).toBe(1);
			expect(extra.snippet).toBe(snippets[source.query_index!]);
		}
		expect(out.snippets_truncated).toBeUndefined();
		const retained = store.read(out.document_id!);
		for (const snippet of snippets) expect(retained.text).toContain(snippet);
		expect(fetch).toHaveBeenCalledTimes(3);
	});

	it("collapses identical full excerpts while retaining every source attribution", async () => {
		mockSearch(["Overview", "Restriction", "Restriction"]);
		let out = await search({ queries });
		expect(out.results[0]?.additional_snippets).toEqual([{ snippet: "Restriction", source_indices: [1, 2] }]);
		expect(out.results[0]?.sources).toHaveLength(3);
		mockSearch(["Overview", "Overview", "Overview"]);
		out = await search({ queries });
		expect(out.results[0]?.additional_snippets).toBeUndefined();
		expect(out.results[0]?.sources).toHaveLength(3);
		expect(out.snippets_truncated).toBeUndefined();
	});

	it("does not collapse full excerpts that differ beyond a shared clipped prefix", async () => {
		const prefix = "Shared context. ".repeat(100);
		mockSearch([prefix + "Allowed.", prefix + "Forbidden."]);
		const store = new DocumentStore();
		const out = await search({ queries: queries.slice(0, 2), snippet_chars: 100 }, store);
		const result = out.results[0]!;
		expect(result.additional_snippets).toHaveLength(1);
		expect(result.snippet).toContain("Allowed.");
		expect(result.additional_snippets![0]).toMatchObject({ snippet: expect.stringContaining("Forbidden."), source_indices: [1] });
		expect(result.snippet.length + result.additional_snippets![0]!.snippet.length).toBe(100);
		expect(out.snippets_truncated).toBe(true);
		expect(store.read(out.document_id!).text).toContain("Forbidden.");
	});

	it("uses remaining text space for a short alternate and handles an empty primary", async () => {
		mockSearch(["A".repeat(500), "Short"]);
		let out = await search({ queries: queries.slice(0, 2), snippet_chars: 100 });
		expect(out.results[0]?.snippet).toHaveLength(95);
		expect(out.results[0]?.additional_snippets?.[0]?.snippet).toBe("Short");
		mockSearch(["", "Evidence"]);
		out = await search({ queries: queries.slice(0, 2) });
		expect(out.results[0]?.snippet).toBe("");
		expect(out.results[0]?.additional_snippets).toEqual([{ snippet: "Evidence", source_indices: [1] }]);
		expect(out.snippets_truncated).toBeUndefined();
	});

	it.each([2000, 2200, 4000, 12000])("preserves admitted URLs and bounds escaped text plus metadata at %i characters", async (budget) => {
		const first = 'Overview "quoted" \\ path. '.repeat(6);
		const input = { queries, limit: 8, snippet_chars: 100, max_chars: budget };
		mockSearch([first, first, first], 8);
		const baseline = await search(input);
		mockSearch([first, 'Restrictions "important". '.repeat(6), 'Recovery \\ steps. '.repeat(6)], 8);
		const out = await search(input);
		expect(out.results.map((r) => r.url)).toEqual(baseline.results.map((r) => r.url));
		expect(out.results.map((r) => r.sources)).toEqual(baseline.results.map((r) => r.sources));
		for (const result of out.results) {
			const text = [result.snippet, ...(result.additional_snippets ?? []).map((s) => s.snippet)];
			expect(text.reduce((n, s) => n + s.length, 0)).toBeLessThanOrEqual(100);
		}
		expect(out.snippets_truncated).toBe(true);
	});

	it("reports unavailable recovery without losing successful search results", async () => {
		const fetch = mockSearch(["Overview", "Restriction", "Recovery"], 8);
		const store = new DocumentStore({ documents: 1, bytes: 100000 });
		await store.withRetention(async () => {
			const prior = store.put({ text: "protected source", metadata: {} });
			const out = await search({ queries, max_chars: 2000 }, store);
			expect(out.results.length).toBeGreaterThan(0);
			expect(out.storage_unavailable).toBe(true);
			expect(out.document_id).toBeUndefined();
			expect(out.snippets_truncated).toBe(true);
			expect(store.read(prior).text).toBe("protected source");
		});
		expect(fetch).toHaveBeenCalledTimes(3);
	});

	it("exposes the retained snapshot's truncation instead of implying complete recovery", async () => {
		mockSearch(["Evidence ".repeat(150000)]);
		const store = new DocumentStore();
		const out = await search({ query: "q0" }, store);
		expect(out.snippets_truncated).toBe(true);
		const retained = store.read(out.document_id!);
		expect(retained.source_truncated).toBe(true);
		expect(retained.total_chars).toBe(1000000);
		const tail: any = store.read(out.document_id!, { offset: 999500, max_chars: 500 });
		expect(tail.attribution).toHaveLength(1);
		expect(tail.attribution[0].url).toBe('https://docs.example/0');
	});
});

it("keeps eight evidence-bearing rows at a tight budget", async () => {
	const clause = "Rollover is available only to members who applied before March 1.";
	mockSearch([(`${clause} `).repeat(10)], 8);
	const out = await search({ query: "q0", limit: 8, max_chars: 2000 });
	expect(out.results).toHaveLength(8);
	for (const row of out.results) expect(row.snippet).toContain(clause);
	mockSearch([(`${clause} `).repeat(10)], 8, 80);
	const long = await search({ query: "q0", limit: 8, max_chars: 2000 });
	expect(long.results.length).toBeGreaterThan(1);
	expect(long.results.length).toBeLessThan(8);
	for (const row of long.results) expect(row.snippet).toContain(clause);
});

it("distinguishes unavailable and fully filtered queries before URL admission", async () => {
	vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init: RequestInit) => {
		const { query } = JSON.parse(String(init.body));
		if (query.startsWith("q2")) return new Response("", { status: 500 });
		const domain = query.startsWith("q1") ? "elsewhere.example" : "docs.example";
		return Response.json({ results: [{ url: `https://${domain}/terms`, title: "Terms", content: "Rollover rule." }] });
	}));
	const out = await search({ queries, include_domains: ["docs.example"], limit: 1 });
	expect(out.query_issues).toEqual([{ query_index: 1, status: "filtered" }, { query_index: 2, status: "unavailable" }]);
});

describe('provider date evidence under preview and retention limits', () => {
	it('preserves contradictory fields and observations without substituting acquisition time', async () => {
		const fetch = vi.fn(async (url: string) => Response.json({ results: [{ url: 'https://docs.example/date', title: 'Dated', text: 'Exa body', content: 'Tavily body', ...(url.includes('exa') ? { publishedDate: '2020-01-01', modifiedDate: '2024-01-01' } : { published_date: '2026-10-01' }) }] }));
		vi.stubGlobal('fetch', fetch);
		const store = new DocumentStore(), tool = createWebSearchTool({ credentials: { exa: () => 'fixture-exa', tavily: () => 'fixture-tavily' }, allowDuckDuckGo: false }, store);
		const out: any = (await tool.execute('dates', { queries: ['date', 'release date'] }, undefined, undefined, {} as never)).details;
		const exaSource = out.results[0].date_evidence.find((date: { value: string }) => date.value === "2020-01-01").source_indices[0];
		expect(out.results[0].date_evidence).toEqual(expect.arrayContaining([
			expect.objectContaining({ kind: 'published', field: 'published', value: '2020-01-01', source_indices: [exaSource] }),
			expect.objectContaining({ kind: 'unspecified', field: 'date', value: '2024-01-01', source_indices: [exaSource] }),
			expect.objectContaining({ kind: 'unspecified', field: 'date', value: '2026-10-01', source_indices: [1 - exaSource] }),
		]));
		const retained: any = store.read(out.document_id);
		expect(retained.attribution).toHaveLength(2);
		expect(retained.acquired_at).not.toBe('2020-01-01');
		expect(fetch).toHaveBeenCalledTimes(2);
	});
	it.each([2000, 2200, 4000, 12000])('date enrichment cannot displace usable URLs at %i characters', async (max_chars) => {
		const input = { query: 'q0', limit: 8, snippet_chars: 100, max_chars };
		mockSearch(['Excerpt'], 8);
		const baseline = await search(input);
		const fetch = vi.fn(async () => Response.json({ results: Array.from({ length: 8 }, (_, i) => ({ url: `https://docs.example/${i}`, title: `Source ${i}`, content: 'Excerpt', published_date: Array.from({ length: 16 }, (_, n) => `invalid-declaration-${n}-` + 'd'.repeat(200)) })) }));
		vi.stubGlobal('fetch', fetch);
		const store = new DocumentStore(), out = await search(input, store);
		expect(out.results.map(r => r.url)).toEqual(baseline.results.map(r => r.url));
		expect(out.date_evidence_omitted).toBe(true);
		const retained: any = store.read(out.document_id!, { max_chars: 200000 });
		expect(retained.text).toContain('invalid-declaration-15');
		expect(retained.attribution[0].date_evidence).toHaveLength(16);
		expect(fetch).toHaveBeenCalledTimes(1);
	});
	it('reports unavailable retained dates when the snapshot cannot be stored', async () => {
		const fetch = vi.fn(async () => Response.json({ results: [{ url: 'https://docs.example/date', title: 'Date', content: 'Evidence', published_date: Array(16).fill('x'.repeat(256)) }] }));
		vi.stubGlobal('fetch', fetch);
		const store = new DocumentStore({ documents: 1, bytes: 100000 });
		await store.withRetention(async () => {
			store.put({ text: 'pinned', metadata: {} });
			const out = await search({ query: 'q0', max_chars: 2000 }, store);
			expect(out).toMatchObject({ storage_unavailable: true, date_evidence_omitted: true });
			expect(out.document_id).toBeUndefined(); expect(out.results).toHaveLength(1);
		});
		expect(fetch).toHaveBeenCalledTimes(1);
	});
	it('reserves the omission notice even when an admitted URL leaves no optional text to trim', async () => {
		for (let length = 800; length <= 1500; length += 17) {
			const url = 'https://docs.example/' + 'a'.repeat(length), input = { query: 'q0', max_chars: 2000 };
			vi.stubGlobal('fetch', vi.fn(async () => Response.json({ results: [{ url, title: '', content: '' }] })));
			const baseline = await search(input);
			vi.stubGlobal('fetch', vi.fn(async () => Response.json({ results: [{ url, title: '', content: '', published_date: Array(16).fill('x'.repeat(256)) }] })));
			const dated = await search(input);
			expect(dated.results.map(r => r.url)).toEqual(baseline.results.map(r => r.url));
		}
	});
});

vi.mock("../src/provider-http.js", () => ({ fetchProvider: (url: string, init: RequestInit) => globalThis.fetch(url, init), fetchPublic: (url: string, init: RequestInit) => globalThis.fetch(url, init) }));

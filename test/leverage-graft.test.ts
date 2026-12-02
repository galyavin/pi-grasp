import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentStore } from "../src/documents.js";
import { createWebReadTool, createWebSearchTool } from "../src/web.js";
import { keys } from "./keys.js";
import { htmlObstacle } from "../src/html-content.js";
import { createWebCrawlTool } from "../src/web-crawl.js";
import { createGitHubReader } from "../src/github-read.js";

const invoke = async (tool: any, input: any, signal?: AbortSignal): Promise<any> => (await tool.execute("graft", input, signal)).details;
const json = (data: unknown, headers?: HeadersInit) => new Response(JSON.stringify(data), { headers: { "content-type": "application/json", ...headers } });
const text = (value: string) => new Response(value, { headers: { "content-type": "text/html" } });
let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "t18-graft-")); });
afterEach(() => { vi.unstubAllGlobals(); rmSync(directory, { recursive: true, force: true }); });

it("selects main content but retains the full page, links, qualification and whole code", async () => {
	const nav = '<div class="catalog">' + "irrelevant catalog navigation ".repeat(80) + "</div>";
	const html = nav + '<main><h1>Retry policy</h1><p>Retry requests safely. '+"Request keys prevent duplicate execution. ".repeat(6)+'</p><p>This is unavailable on the free plan.</p><pre>function retry() {\n    step();\n\n    finish();\n}</pre><p><a href="/details">Full terms</a></p></main>';
	const fetch = vi.fn(async () => text(html));
	const read = createWebReadTool(undefined, fetch);
	const out = await invoke(read, { url: "https://docs.example/guide", focus: "retry", max_chars: 4000 });
	expect(out.extraction).toBe("landmark");
	expect(out.text).not.toContain("catalog");
	expect(out.text).toContain("unavailable on the free plan");
	expect(out.text).toContain("finish();\n}\n```");
	expect(out.full_document_available).toBe(true);
	const full = await invoke(read, { document_id: out.full_document_id });
	expect(full.text).toContain("catalog");
	expect(full.text).toContain("https://docs.example/details");
	expect(fetch).toHaveBeenCalledTimes(1);
	const same = await invoke(read, { document_id: out.document_id });
	for (const span of out.spans) expect(out.text.slice(span.output_start, span.output_end)).toBe(same.text.slice(span.start, span.end));
});

it("recognizes a long successful-status challenge and refuses a browser challenge too", async () => {
	const html = '<title>Just a moment...</title><script src="/cdn-cgi/challenge-platform/a"></script><p>Enable JavaScript and cookies</p>'+"security check ".repeat(150);
	const render = vi.fn(async () => ({ html, finalUrl: "https://docs.example", visibleText: "challenge", settled: true }));
	await expect(invoke(createWebReadTool({ render }, async () => text(html)), { url: "https://docs.example" })).rejects.toThrow("content_blocked");
	expect(render).toHaveBeenCalledTimes(1);
	expect(htmlObstacle('<title>Cloudflare challenge troubleshooting</title><main><h1>Access denied documentation</h1><p>Verify human is a message users may see.</p><code>cf-chl-widget</code></main>')).toBeUndefined();
});

it("retries a selector miss in the retained full page and keeps continuation in that snapshot", async () => {
	const main = "<main><h1>Benefits</h1><p>" + "General retirement information. ".repeat(20) + "</p></main>";
	const aside = "<aside><h2>Rollover rule</h2><p>Rollover applies only after 90 days.</p>" + "<p>These terms apply to rollover.</p>".repeat(30) + "</aside>";
	const fetch = vi.fn(async () => text(main + aside));
	const read = createWebReadTool(undefined, fetch);
	const url = "https://docs.example/guide";
	const selection = { url, find: "Rollover rule", max_chars: 500 };
	const first = await invoke(read, selection);
	expect(first).toMatchObject({ extraction: "reducer", matches: 1, text: expect.stringContaining("only after 90 days"), next_cursor: expect.any(String) });
	const next = await invoke(read, { cursor: first.next_cursor });
	expect(next).toMatchObject({ document_id: first.document_id, text: expect.stringContaining("terms apply") });
	expect(fetch).toHaveBeenCalledTimes(1);
	const explicit = await invoke(read, { ...selection, content_mode: "main" });
	expect(explicit).toMatchObject({ extraction: "landmark", matches: 0, full_document_available: true });
});

it.each([403, 429])("recovers an HTTP %i using the owned browser", async (status) => {
	const html = `<main><h1>Recovered</h1><p>${"Actual article content. ".repeat(50)}</p></main>`;
	const render = vi.fn(async () => ({ html, finalUrl: "https://docs.example", visibleText: "", settled: true }));
	const out = await invoke(createWebReadTool({ render }, async () => new Response(null, { status })), { url: "https://docs.example" });
	expect(out.recovery_reason).toBe("http_refusal");
	expect(out.text).toContain("Actual article");
});

it("deduplicates exact URLs, retains both observations and expands full excerpts without more IO", async () => {
	const fetch = vi.fn(async (url: string | URL | Request) => String(url).includes("exa")
		? json({ results: [{ url: "https://docs.example/a", title: "A", highlights: ["long evidence ".repeat(100)] }, { url: "https://docs.example/a?v=2", title: "v2", highlights: ["version 2"] }] })
		: json({ results: [{ url: "https://docs.example/a", title: "A", content: "second provider" }, { url: "https://notdocs.example/a", title: "wrong", content: "wrong" }] }));
	vi.stubGlobal("fetch", fetch);
	const store = new DocumentStore();
	const out = await invoke(createWebSearchTool({ credentials: keys({ exa: "fixture-secret-e-123456", tavily: "fixture-secret-t-123456" }), allowDuckDuckGo: false }, store), { queries: ["research", "alternative"], include_domains: ["docs.example"], max_chars: 2000 });
	expect(out.results.map((r: any) => r.url)).toEqual(["https://docs.example/a", "https://docs.example/a?v=2"]);
	expect(out.results[0].sources.map((r: any) => r.rank)).toEqual([1, 1]);
	expect([out.results[0].snippet, out.results[0].additional_snippets[0].snippet]).toContain("second provider");
	expect(out.results[0].additional_snippets[0].source_indices).toEqual([1]);
	expect(out.results[0].snippet.length + out.results[0].additional_snippets[0].snippet.length).toBe(400);
	expect(out.filtered_candidates).toBe(1);
	expect(JSON.stringify(out).length).toBeLessThanOrEqual(2000);
	const full = store.read(out.document_id);
	expect(String(full.text)).toContain("long evidence ".repeat(100).trim());
	expect(String(full.text)).toContain("second provider");
	expect(fetch).toHaveBeenCalledTimes(2);
	const crawl = createWebCrawlTool(store, async () => { throw new Error("unexpected IO"); });
	const sources = await invoke(crawl, { mode: "discover", document_id: out.document_id });
	expect(sources.links).toHaveLength(2);
	expect(sources.same_origin_applicable).toBe(false);
});

it("bounds query fanout at one serial request stream per backend and attributes query overlap", async () => {
	let active = 0, peak = 0;
	const bodies: any[] = [];
	vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init: RequestInit) => {
		active++; peak = Math.max(peak, active); bodies.push(JSON.parse(String(init.body)));
		await new Promise((r) => setTimeout(r, 5)); active--;
		return json({ results: [{ url: "https://docs.example/shared", title: "shared", content: "shared", highlights: ["shared"] }] });
	}));
	const usageLog = join(directory, "usage.jsonl");
	const out = await invoke(createWebSearchTool({ credentials: keys({ exa: "fixture-secret-e-123456", tavily: "fixture-secret-t-123456" }), allowDuckDuckGo: false, usageLog }), { queries: ["alpha", "beta", "gamma"], include_domains: ["docs.example"], freshness: "week", limit: 5 });
	expect(bodies).toHaveLength(3); expect(peak).toBe(2);
	expect(out.results).toHaveLength(1); expect(out.results[0].sources).toHaveLength(3);
	expect(readFileSync(usageLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((record) => record.type === "lane").map((lane: any) => lane.query_index)).toEqual([0, 1, 2]);
	expect(bodies.find((b) => b.numResults)?.includeDomains).toEqual(["docs.example"]);
	expect(bodies.find((b) => b.max_results)?.time_range).toBe("week");
	expect(out.freshness_verified).toBe(false);
});

it("validates query, discussions and metadata budgets before spending any request", async () => {
	const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
	const tool = createWebSearchTool({ credentials: keys({ exa: "fixture-secret-e-123456" }) });
	for (const input of [{ query: "x", queries: ["y", "z", "w"] }, { query: "x", discussions: { platform: "x" } }, { query: "x", discussions: { platform: "reddit", type: "stories" } }, { queries: ["x".repeat(1900), "y".repeat(1900)], max_chars: 2000 }, { query: "x", include_domains: ["https://docs.example/"] }]) await expect(invoke(tool, input)).rejects.toThrow();
	expect(fetch).not.toHaveBeenCalled();
});

function githubFixture(overrides: Record<string, any> = {}) {
	const calls: string[] = [];
	const api = async (url: string, init?: RequestInit) => {
		calls.push(url); expect(init?.redirect).toBe("error");
		const suffix = url.replace("https://api.github.com/repos/owner/repo", "");
		if (Object.hasOwn(overrides, suffix)) return typeof overrides[suffix] === "function" ? overrides[suffix](init) : overrides[suffix];
		if (!suffix) return json({ private: false, visibility: "public" });
		if (suffix === "/pulls/7") return json({ number: 7, title: "Fix retry", body: "Retry only safe requests.", state: "closed", merged_at: "2026-09-01", closed_at: null, user: { login: "author" }, head: { sha: "a".repeat(40), ref: "fix" }, base: { ref: "main" }, additions: 3, deletions: 1, changed_files: 1, commits: 1 });
		if (suffix.includes("/files?")) return json([{ filename: "retry.ts", status: "modified", additions: 3, deletions: 1, blob_url: "https://github.com/owner/repo/blob/main/retry.ts", patch: "@@ -1 +1 @@\n- retryAll();\n+ retrySafe();" }]);
		if (suffix.includes("/check-runs?")) return json({ check_runs: [{ name: "test", status: "completed", conclusion: "success" }] });
		if (suffix.includes("/status?")) return json({ statuses: [] });
		if (suffix.includes("/reviews?")) return json([{ id: 12, user: { login: "reviewer" }, state: "APPROVED", body: "looks good" }]);
		return json([]);
	};
	return { calls, api };
}

it("extracts PR state/files/checks/reviews and an expandable actual patch", async () => {
	const fixture = githubFixture();
	const store = new DocumentStore();
	const read = createWebReadTool(undefined, fixture.api, store);
	const out = await invoke(read, { url: "https://github.com/owner/repo/pull/7" });
	expect(out.extraction).toBe("github_api");
	expect(out.text).toContain("State: MERGED");
	expect(out.text).toContain("retry.ts (modified, +3/-1)");
	expect(out.text).toContain("status=completed, conclusion=success");
	expect(out.text).toContain("verdict=APPROVED");
	expect(out.text).toContain("Closed: none");
	const count = fixture.calls.length;
	const patch = await invoke(read, { document_id: out.document_id, find: "Diff: retry.ts" });
	expect(patch.text).toContain("+ retrySafe();");
	expect(fixture.calls).toHaveLength(count);
	expect(out.github.complete).toBe(false);
});

it("distinguishes unavailable checks and omitted pages from empty results", async () => {
	const fixture = githubFixture({
		[`/commits/${"a".repeat(40)}/check-runs?per_page=30`]: new Response(null, { status: 403 }),
		"/pulls/7/files?per_page=30": json([{ filename: "one.ts" }], { link: '<https://api.github.com/next>; rel="next"' }),
	});
	const out = await createGitHubReader(fixture.api)("https://github.com/owner/repo/pull/7");
	expect(out?.metadata.sections).toMatchObject({ checks: { state: "unavailable", error: "GitHub HTTP 403" }, statuses: { state: "available", returned: 0 }, files: { more: true } });
	expect(out?.text).not.toContain("no failing checks");
});

it.each([
	["issuecomment-", "/issues/comments/123", "issue_url", "issues", "comments"],
	["discussion_r", "/pulls/comments/123", "pull_request_url", "pulls", "review_comments"],
	["pullrequestreview-", "/pulls/7/reviews/123", "pull_request_url", "pulls", "reviews"],
])("retrieves a %s anchor outside the first page and rejects one from a different PR", async (anchor, endpoint, field, kind, section) => {
	for (const same of [true, false]) {
		const fixture = githubFixture({ [endpoint!]: json({ id: 123, [field!]: `https://api.github.com/repos/owner/repo/${kind}/${same ? 7 : 8}`, body: "specific anchored evidence", user: { login: "commenter" } }) });
		const out = await createGitHubReader(fixture.api)(`https://github.com/owner/repo/pull/7#${anchor}123`);
		expect(out?.metadata.anchor_present).toBe(same);
		expect(out?.text.includes("specific anchored evidence")).toBe(same);
		expect(out?.metadata.sections).toMatchObject({ [section!]: { state: "available", returned: section === "reviews" ? 1 : 0 } });
	}
});

it.each([{ private: true }, { private: false, visibility: "internal" }, { private: false }])("does not read issue details when public visibility is unverified: %j", async (repository) => {
	const fixture = githubFixture({ "": json(repository) });
	await expect(createGitHubReader(fixture.api)("https://github.com/owner/repo/pull/7")).rejects.toThrow("verified public");
	expect(fixture.calls).toHaveLength(1);
});

it("keeps a retrieved anchor separate from an unavailable comment list", async () => {
	const fixture = githubFixture({
		"/issues/7/comments?per_page=20": new Response(null, { status: 403 }),
		"/issues/comments/123": json({ id: 123, issue_url: "https://api.github.com/repos/owner/repo/issues/7", body: "targeted evidence" }),
	});
	const out = await createGitHubReader(fixture.api)("https://github.com/owner/repo/pull/7#issuecomment-123");
	expect(out?.metadata.sections).toMatchObject({ comments: { state: "unavailable", returned: 0, error: "GitHub HTTP 403" } });
	expect((out?.metadata.sections as any).comments.more).toBeUndefined();
	expect(out?.metadata.anchor_present).toBe(true);
	expect(out?.text).toContain("targeted evidence");
	expect(out?.text).toContain("## Requested anchor");
});

it("joins GitHub child acquisition cleanup before surfacing parent cancellation", async () => {
	let active = 0;
	const wait = (init: RequestInit) => new Promise<Response>((_resolve, reject) => {
		active++;
		init.signal!.addEventListener("abort", () => setTimeout(() => { active--; reject(new Error("cancelled")); }, 10), { once: true });
	});
	const fixture = githubFixture({ "/pulls/7/files?per_page=30": wait, "/pulls/7/commits?per_page=20": wait, [`/commits/${"a".repeat(40)}/check-runs?per_page=30`]: wait });
	const controller = new AbortController();
	const pending = createGitHubReader(fixture.api)("https://github.com/owner/repo/pull/7", controller.signal);
	const rejected = expect(pending).rejects.toThrow();
	await vi.waitFor(() => expect(active).toBe(3)); controller.abort();
	await rejected; expect(active).toBe(0);
});

function crawlFixture() {
	const store = new DocumentStore(); const visits: string[] = [];
	const pages: Record<string, string[]> = { "/": ["/noise", "/retry", "/retry#part", "https://outside.example/page", "/retry/deeper"], "/retry": ["/", "/retry/deeper"], "/retry/deeper": ["/retry/end"] };
	const read = async ({ url, focus }: { url: string; focus?: string }) => {
		visits.push(url); const page = new URL(url).pathname;
		const id = store.put({ text: `Content for ${page}; ${focus ?? ""}`, metadata: { url }, links: (pages[page] ?? []).map((p) => ({ url: new URL(p, url).href, text: p.includes("retry") ? "retry semantics" : "navigation", kind: "link" as const })) });
		return store.read(id);
	};
	return { store, visits, read, tool: createWebCrawlTool(store, read) };
}

it("crawls topic-ranked links with page, depth, origin, dedup and aggregate bounds", async () => {
	const f = crawlFixture();
	const out = await invoke(f.tool, { mode: "crawl", url: "https://docs.example/", focus: "retry semantics", max_pages: 2, max_depth: 2, max_total_chars: 4000 });
	expect(f.visits).toEqual(["https://docs.example/", "https://docs.example/retry"]);
	expect(out.stopped_reason).toBe("page_limit"); expect(out.completeness).toBe("not_established");
	expect(JSON.stringify(out).length).toBeLessThanOrEqual(4000);
});

it("enforces path boundaries and distinguishes a depth stop", async () => {
	const f = crawlFixture();
	const out = await invoke(f.tool, { mode: "crawl", url: "https://docs.example/", path_prefix: "/retry", max_pages: 12, max_depth: 0 });
	expect(f.visits).toHaveLength(1); expect(out.stopped_reason).toBe("depth_limit");
	const next = await invoke(f.tool, { mode: "crawl", url: "https://docs.example/", path_prefix: "/retry", max_pages: 12, max_depth: 1 });
	expect(f.visits).not.toContain("https://docs.example/noise");
	expect(next.attempted_pages).toBe(3);
});

it("follows actual sitemap references through the same bounded read path", async () => {
	const visits: string[] = [], store = new DocumentStore();
	const read = createWebReadTool(undefined, async (url) => {
		visits.push(url);
		return url.endsWith(".xml") ? new Response('<urlset><url><loc>https://docs.example/retry</loc></url><url><loc>https://outside.example/skip</loc></url></urlset>', { headers: { "content-type": "application/xml" } }) : new Response("retry documentation");
	}, store);
	const crawl = createWebCrawlTool(store, (input, signal) => invoke(read, input, signal));
	const out = await invoke(crawl, { mode: "crawl", url: "https://docs.example/sitemap.xml", max_pages: 2 });
	expect(visits).toEqual(["https://docs.example/sitemap.xml", "https://docs.example/retry"]);
	expect(out.attempted_pages).toBe(2);
});

it("spends focused crawl capacity on reachable destinations while retaining fragment discovery", async () => {
	const origin = "https://docs.example", seed = origin + "/docs", answer = origin + "/docs/answer";
	const selfLinks = Array.from({ length: 500 }, (_, i) => `<a href="#s${i}">On this page</a>`).join("");
	const markup = selfLinks + '<section><h2>Benefits</h2><a href="/docs/print">Read more</a><a href="/docs/answer" aria-label="Rollover provision">Read more</a></section>';
	const store = new DocumentStore(), fetch = vi.fn(async (url: string) => text(url === seed ? markup : "<p>" + "Rollover provision applies only after 90 days. ".repeat(12) + "</p>"));
	const read = createWebReadTool(undefined, fetch, store);
	const crawl = createWebCrawlTool(store, (input, signal) => invoke(read, input, signal));
	const result = await invoke(crawl, { mode: "crawl", url: seed, focus: "rollover provision", max_pages: 2 });
	expect(fetch.mock.calls.map(([url]) => url)).toEqual([seed, answer]);
	expect(result.results[1].text).toContain("only after 90 days");
	const discovery = await invoke(crawl, { mode: "discover", document_id: result.results[0].document_id });
	expect(discovery.links[0].url).toBe(seed + "#s0");
});

it("lets a stronger destination displace a pending link when the frontier is full", async () => {
	const seed = "https://docs.example/";
	const links = Array.from({ length: 220 }, (_, i) => `<a href="/noise${i}">Other information</a>`).join("");
	const pages = new Map([
		[seed, links + '<a href="/bridge">Rollover</a>'],
		[seed + "bridge", '<section><h2>Rollover provision</h2><a href="/answer">Read more</a></section>'],
	]);
	const visits: string[] = [], store = new DocumentStore();
	const read = createWebReadTool(undefined, async url => {
		visits.push(url);
		return text((pages.get(url) ?? "") + "<p>" + "General information for this page. ".repeat(20) + "</p>");
	}, store);
	const crawl = createWebCrawlTool(store, (input, signal) => invoke(read, input, signal));
	const result = await invoke(crawl, { mode: "crawl", url: seed, focus: "rollover provision", max_pages: 4 });
	expect(result.frontier_truncated).toBe(true);
	expect(visits).toEqual([seed, seed + "bridge", seed + "noise0", seed + "answer"]);
});

it("joins crawl cancellation and releases the session admission", async () => {
	const store = new DocumentStore(); let active = 0;
	const read = vi.fn(async (_input: unknown, signal?: AbortSignal): Promise<Record<string, unknown>> => {
		active++; await new Promise<void>((_r, reject) => signal!.addEventListener("abort", () => setTimeout(() => { active--; reject(new Error("cancelled")); }, 10), { once: true })); return {};
	});
	const tool = createWebCrawlTool(store, read), controller = new AbortController();
	const pending = invoke(tool, { mode: "crawl", url: "https://docs.example" }, controller.signal);
	const rejected = expect(pending).rejects.toThrow();
	await vi.waitFor(() => expect(active).toBe(1));
	await expect(invoke(tool, { mode: "crawl", url: "https://docs.example" })).rejects.toThrow("batch_busy");
	controller.abort(); await rejected; expect(active).toBe(0);
	read.mockRejectedValue(new Error("offline"));
	const out = await invoke(tool, { mode: "crawl", url: "https://docs.example" });
	expect(out.attempted_pages).toBe(1);
});

it.each(["read", "crawl"])("bounds %s output with maximum fanout and escaped metadata", async (mode) => {
	const count = mode === "crawl" ? 12 : 8;
	const urls = Array.from({ length: count }, (_, i) => `https://docs.example/${i}`);
	const store = new DocumentStore();
	const read = async ({ url }: { url: string }) => {
		const id = store.put({ text: url === urls[0] ? "overview ".repeat(140) : '"\\'.repeat(5000), metadata: { url }, links: urls.slice(1).map((url) => ({ url, text: "page", kind: "link" as const })) });
		return store.read(id);
	};
	const out = await invoke(createWebCrawlTool(store, read), { mode, ...(mode === "crawl" ? { url: urls[0], max_pages: count } : { urls }), max_total_chars: 4000 });
	expect(JSON.stringify(out).length).toBeLessThanOrEqual(4000);
	expect(out.results).toHaveLength(count);
	expect(out.results.some((item: any) => item.status === "stored")).toBe(true);
	for (const item of out.results) expect(store.has(item.document_id)).toBe(true);
});

it("stops at storage capacity without evicting accepted crawl sources", async () => {
	const store = new DocumentStore({ documents: 1, bytes: 100_000 });
	const read = async ({ url }: { url: string }) => {
		const id = store.put({ text: "page", metadata: { url }, links: ["a", "b"].map((p) => ({ url: `https://docs.example/${p}`, text: p, kind: "link" as const })) });
		return store.read(id);
	};
	const out = await invoke(createWebCrawlTool(store, read), { mode: "crawl", url: "https://docs.example/", max_pages: 3 });
	expect(out.attempted_pages).toBe(3);
	expect(out.stopped_reason).toBe("storage_limit");
	expect(out.results[0]).toMatchObject({ snapshot_available: true });
	expect(out.results[1]).toMatchObject({ status: "not_retained", reason: "storage_limit" });
	expect(out.results[2]).toMatchObject({ status: "not_retained", reason: "storage_limit" });
	expect(store.read(out.results[0].document_id).text).toBe("page");
});

vi.mock("../src/provider-http.js", () => ({ fetchProvider: (url: string, init: RequestInit) => globalThis.fetch(url, init), fetchPublic: (url: string, init: RequestInit) => globalThis.fetch(url, init) }));

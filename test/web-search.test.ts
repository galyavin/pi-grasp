import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Check } from "typebox/value";
import { createWebSearchTool, describeSearchBackends, parseDuckDuckGoHtml, unwrapDuckDuckGoUrl } from "../src/web.js";
import { keys } from "./keys.js";

// The model sees one provider-free result. Which backend answered, and how fast, lives only in the
// host-only usage log; these tests read both sides.

type Name = "exa" | "tavily" | "brave" | "parallel" | "duckduckgo";
const NAMES = /\b(?:exa|tavily|brave|parallel|duckduckgo|serper)\b|\bpaid\b|\bfree\b|\bkeyless\b|\bcredits?\b|\bquota\b/i;
const ENDPOINTS = {
	exa: "https://exa.example/search",
	tavily: "https://tavily.example/search",
	brave: "https://brave.example/search",
	parallel: "https://parallel.example/search",
	duckduckgo: "https://duckduckgo.example/search",
};
const KEYS = { exa: "exa-test-key", tavily: "tavily-test-key", brave: "brave-test-key", parallel: "parallel-test-key" };
// Result URLs and titles carry no backend name, so a text search of a whole result is meaningful.
const URLS: Record<Name, string> = {
	exa: "https://x1.example/p",
	tavily: "https://x2.example/p",
	brave: "https://x3.example/p",
	parallel: "https://x4.example/p",
	duckduckgo: "https://x5.example/p",
};
const TITLE: Record<Name, string> = { exa: "T1", tavily: "T2", brave: "T3", parallel: "T4", duckduckgo: "T5" };
const SNIPPET: Record<Name, string> = { exa: "s1", tavily: "s2", brave: "s3", parallel: "s4", duckduckgo: "s5" };

const allOptions = {
	credentials: keys(KEYS),
	exaEndpoint: ENDPOINTS.exa, tavilyEndpoint: ENDPOINTS.tavily, braveEndpoint: ENDPOINTS.brave, parallelEndpoint: ENDPOINTS.parallel,
	duckduckgoEndpoint: ENDPOINTS.duckduckgo,
};
const only = (...names: Array<"exa" | "tavily" | "brave" | "parallel">) => ({
	duckduckgoEndpoint: ENDPOINTS.duckduckgo,
	credentials: keys(Object.fromEntries(names.map((name) => [name, KEYS[name]]))),
	...Object.fromEntries(names.map((name) => [`${name}Endpoint`, ENDPOINTS[name]])),
});

const nameOf = (url: string): Name =>
	url.includes("exa.example") ? "exa" : url.includes("tavily.example") ? "tavily" : url.includes("brave.example") ? "brave" : url.includes("parallel.example") ? "parallel" : "duckduckgo";

/** A normal answer from one backend, in that backend's own response shape. */
function answer(name: Name, url = URLS[name], snippet = SNIPPET[name]): Response {
	const result = { title: TITLE[name], url };
	if (name === "exa") return new Response(JSON.stringify({ results: [{ ...result, highlights: [snippet] }] }));
	if (name === "tavily") return new Response(JSON.stringify({ results: [{ ...result, content: snippet }] }));
	if (name === "brave") return new Response(JSON.stringify({ web: { results: [{ ...result, description: snippet }] } }));
	if (name === "parallel") return new Response(JSON.stringify({ results: [{ ...result, excerpts: [snippet] }] }));
	return new Response(`<a class="result__a" href="${url}">${TITLE.duckduckgo}</a><a class="result__snippet" href="#">${snippet}</a>`, { headers: { "content-type": "text/html" } });
}
const challenge = () => new Response("<html>challenge</html>");

type Handler = (name: Name, url: string, init?: RequestInit) => Response | Promise<Response>;
function stub(handler: Handler) {
	const calls: Record<Name, number> = { exa: 0, tavily: 0, brave: 0, parallel: 0, duckduckgo: 0 };
	vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input), name = nameOf(url);
		calls[name] += 1;
		return handler(name, url, init);
	}));
	return calls;
}
/** Every backend answers normally unless the handler says otherwise. */
const healthy: Handler = (name) => name === "duckduckgo" ? answer("duckduckgo") : answer(name);

let directory: string;
let logPath: string;
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "t18-search-"));
	logPath = join(directory, "usage.jsonl");
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.useRealTimers();
	rmSync(directory, { recursive: true, force: true });
});

const records = (type?: string): Array<Record<string, any>> =>
	!existsSync(logPath) ? [] : readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((record) => !type || record.type === type);
const searches = () => records("search");
const lanesOf = (call?: number) => records("lane").filter((lane) => call === undefined || lane.call_id.split(":")[0] === `call-${call}`);
const tool = (options: Record<string, unknown>) => createWebSearchTool({ ...options, usageLog: logPath } as never);

let counter = 0;
function callIdStartingAt(prefix: string, position: number, count: number): string {
	const day = Math.floor(Date.now() / 86_400_000);
	for (let suffix = 0; ; suffix++) {
		const id = `${prefix}:${suffix}`;
		const fraction = createHash("sha256").update(`${day}:${id}`).digest().readUInt32BE(0) / 2 ** 32;
		if (Math.floor(fraction * count) === position) return id;
	}
}
async function run(searchTool: ReturnType<typeof createWebSearchTool>, input: unknown, signal?: AbortSignal, startAtSecond = false) {
	const result = await searchTool.execute(callIdStartingAt(`call-${++counter}`, startAtSecond ? 1 : 0, startAtSecond ? 2 : 6), input as never, signal, undefined, {} as never);
	const content = result.content[0];
	if (!content || content.type !== "text") throw new Error("Missing tool text");
	return JSON.parse(content.text) as Record<string, any>;
}
beforeEach(() => { counter = 0; });

const seen = (details: unknown) => JSON.stringify(details);
const fanout = (call: number) => searches().find((record) => record.call_id.split(":")[0] === `call-${call}`)?.fanout;

describe("web_search contract", () => {
	it("accepts the neutral inputs and refuses every removed one", () => {
		const parameters = createWebSearchTool({}).parameters;
		expect(Check(parameters, { query: "q", limit: 3, freshness: "week", include_domains: ["a.example"] })).toBe(true);
		expect(Check(parameters, { query: "q", discussions: { platform: "reddit", type: "comments", subreddit: "rust", pages: 2 } })).toBe(true);
		expect(Check(parameters, { query: "q", discussions: { platform: "hn" } })).toBe(true);
		for (const removed of [
			{ providers: ["exa"] }, { mode: "expansion" }, { wide: true }, { reddit: { type: "posts" } }, { hn: { type: "stories" } }, { pages: 2 },
			{ discussions: { platform: "duckduckgo" } },
		]) expect(Check(parameters, { query: "q", ...removed })).toBe(false);
	});

	it("describes the tool and its inputs without any backend, price or quota wording", () => {
		const search = createWebSearchTool({});
		expect(`${search.name}\n${search.description}\n${JSON.stringify(search.parameters)}`).not.toMatch(NAMES);
	});

	it("keeps the removed fields out of a result and returns only observation ranks", async () => {
		stub(healthy);
		const details = await run(tool(allOptions), { query: "q" });
		expect(Object.keys(details)).toEqual(["results"]);
		for (const result of details.results) {
			expect(Object.keys(result)).toEqual(expect.arrayContaining(["title", "url", "snippet", "rank"]));
			expect(result).not.toHaveProperty("backend");
			expect(result).not.toHaveProperty("backend_rank");
		}
	});

	it("searches query and queries together, query first, without repeating it", async () => {
		stub(healthy);
		expect((await run(tool(allOptions), { query: "q", queries: ["r"] })).queries).toEqual(["q", "r"]);
		expect((await run(tool(allOptions), { query: "q", queries: ["r", "q"] })).queries).toEqual(["q", "r"]);
	});

	it("rejects invalid discussions and query shapes without naming a backend", async () => {
		stub(healthy);
		const search = tool(allOptions);
		await expect(run(search, {})).rejects.toThrow("Supply query or queries");
		await expect(run(search, { query: "q", queries: ["r", "s", "t"] })).rejects.toThrow("Supply 1 to 3 unique nonempty queries in total, counting query with queries");
		await expect(run(search, { query: "q", discussions: { platform: "x" } })).rejects.toThrow("X discussions are unavailable here");
		await expect(run(search, { query: "q", discussions: { platform: "reddit", type: "stories" } })).rejects.toThrow("Invalid discussions type");
		await expect(run(search, { query: "q", discussions: { platform: "hn", subreddit: "rust" } })).rejects.toThrow("Invalid subreddit name");
		await expect(run(search, { query: "q", discussions: { platform: "hn", pages: 4 } })).rejects.toThrow("pages must be 1 to 3");
		await expect(run(search, { queries: ["a".repeat(1900), "b".repeat(1900)], max_chars: 2000 })).rejects.toThrow("increase the output budget");
		expect(records()).toEqual([]); // nothing was spent
	});
});

describe("web_search default routing", () => {
	it("starts the main query and keyless lane together and merges duplicate observations", async () => {
		const started: Name[] = [];
		const gate = Promise.withResolvers<void>();
		const calls = stub(async name => {
			started.push(name);
			await gate.promise;
			return name === "duckduckgo" ? answer(name, URLS.exa, "dd") : answer(name);
		});
		const pending = run(tool(allOptions), { query: "q" });
		await vi.waitFor(() => expect(started).toEqual(["exa", "duckduckgo"]));
		gate.resolve();
		const details = await pending;
		expect(details.results.map((result: { url: string }) => result.url)).toEqual([URLS.exa]);
		expect(details.duplicates_merged).toBe(1);
		expect(details.results[0].sources).toHaveLength(2);
		expect(seen(details)).not.toMatch(NAMES);
		expect(fanout(1)).toEqual(["exa", "duckduckgo"]);
		expect(calls).toEqual({ exa: 1, tavily: 0, brave: 0, parallel: 0, duckduckgo: 1 });
		expect(lanesOf().map(lane => lane.admitted_count)).toEqual([1, 1]);
	});

	it("covers a healthy three-variant batch for one paid request and records per-query contributions", async () => {
		const calls = stub(healthy);
		const details = await run(tool(allOptions), { queries: ["main", "second", "third"] });
		expect(calls).toEqual({ exa: 1, tavily: 0, brave: 0, parallel: 0, duckduckgo: 3 });
		expect(details).not.toHaveProperty("query_issues");
		expect(details).not.toHaveProperty("coverage");
		expect(searches()[0]).toMatchObject({
			paid_answered: 1, slots_refilled: 0, fanout_ms: expect.any(Number),
			per_query: [1, 0, 0].map(paid_results => expect.objectContaining({ paid_results, keyless_results: 1, paid_only: false })),
		});
		expect(lanesOf().filter(lane => lane.kind === "paid").map(lane => lane.query_index)).toEqual([0]);
	});

	it("cycles in order and can start different instances at different providers", async () => {
		stub(healthy);
		const search = tool(allOptions);
		for (let n = 0; n < 5; n++) await run(search, { query: `q${n}` });
		const other = tool(only("exa", "brave"));
		const sessionId = callIdStartingAt("other-session", 1, 2);
		await other.execute("call-6", { query: "separate session" }, undefined, undefined, {
			sessionManager: { getSessionId: () => sessionId },
		} as never);
		expect([1, 2, 3, 4, 5, 6].map(n => fanout(n)?.[0])).toEqual(["exa", "tavily", "brave", "parallel", "exa", "brave"]);
	});

	it("keeps the six-request allowance for native discussions", async () => {
		stub(() => Response.json({ hits: [], page: 0, nbPages: 1, nbHits: 0 }));
		const details = await run(tool(allOptions), { queries: ["one", "two", "three"], discussions: { platform: "hn" } });
		expect(details).toMatchObject({ acquisition_limit: 6, acquisition_requests: 3 });
		expect(searches()[0]).toMatchObject({ mode: "discussion", fanout: ["hn"] });
	});
});

describe("web_search credential failures", () => {
	const cases = [
		{ failed: "exa" as const, response: () => new Response(JSON.stringify({ tag: "NO_MORE_CREDITS" }), { status: 402 }), cause: "quota_exhausted" },
		{ failed: "exa" as const, response: () => new Response("pay up", { status: 402 }), cause: "quota_exhausted" },
		{ failed: "tavily" as const, response: () => new Response("plan exhausted", { status: 432 }), cause: "plan_limit" },
		{ failed: "tavily" as const, response: () => new Response("who are you", { status: 401 }), cause: "invalid_credentials" },
		{ failed: "exa" as const, response: () => new Response("not allowed", { status: 403 }), cause: "access_denied" },
		{ failed: "tavily" as const, response: () => new Response("forbidden", { status: 403 }), cause: "access_denied" },
		// A 429 is quota exhaustion only when its body says the quota or credits are used up.
		{ failed: "tavily" as const, response: () => new Response(JSON.stringify({ error: "Your monthly credits are exhausted" }), { status: 429 }), cause: "quota_exhausted" },
		{ failed: "exa" as const, response: () => new Response("Quota exceeded for this key", { status: 429, headers: { "retry-after": "5" } }), cause: "quota_exhausted" },
	];
	it.each(cases)("replaces a blocked $failed credential once and skips it thereafter ($cause)", async ({ failed, response, cause }) => {
		const peer = failed === "exa" ? "tavily" : "exa";
		const calls = stub(name => name === failed ? response() : answer(name));
		const search = tool({ ...only(failed, peer), allowDuckDuckGo: false });
		const first = await run(search, { query: "q" }, undefined, failed === "tavily");
		expect(first.results).toHaveLength(1);
		expect(lanesOf(1).find(lane => lane.backend === failed)).toMatchObject({ outcome: "failed", health: "blocked_until_recheck", cause });
		expect(lanesOf(1).find(lane => lane.backend === peer)).toMatchObject({ outcome: "answered", round: 2 });
		await run(search, { query: "q2" });
		expect(calls[failed]).toBe(1);
		expect(calls[peer]).toBe(2);
		expect(seen(first)).not.toMatch(NAMES);
	});

	it("does not block a rate-limit 429 even when it has a Retry-After", async () => {
		const calls = stub(name => name === "tavily" ? new Response("burst", { status: 429, headers: { "retry-after": "60" } }) : challenge());
		const search = tool(only("tavily"));
		for (const query of ["q1", "q2"]) await expect(run(search, { query })).rejects.toThrow("retry after 60 s");
		expect(calls.tavily).toBe(2);
		expect(lanesOf().filter(lane => lane.kind === "paid").every(lane => lane.health === undefined)).toBe(true);
	});

	it("blocks a Brave key whose 30-day window is spent, but not one that hit a short rate-limit window", async () => {
		const spent = { "x-ratelimit-policy": "1;w=1, 2000;w=2592000", "x-ratelimit-remaining": "0, 0", "x-ratelimit-reset": "1, 86400" };
		const perSecond = { "x-ratelimit-policy": "1;w=1, 2000;w=2592000", "x-ratelimit-remaining": "0, 1500", "x-ratelimit-reset": "1, 86400" };
		let headers: Record<string, string> = perSecond;
		const calls = stub((name) => name === "brave" ? new Response("slow down", { status: 429, headers }) : name === "duckduckgo" ? challenge() : answer(name));
		const search = tool(only("brave", "parallel"));
		await run(search, { query: "q1" });
		await run(search, { query: "q2" });
		expect(calls.brave).toBe(2); // the rate limit costs Brave its place in that call only
		expect(lanesOf(2).find((lane) => lane.backend === "brave")).not.toHaveProperty("health");
		headers = spent;
		await run(search, { query: "q3" });
		expect(lanesOf(3).find((lane) => lane.backend === "brave")).toMatchObject({ health: "blocked_until_recheck", cause: "monthly_quota" });
		await run(search, { query: "q4" });
		expect(fanout(4)).toEqual(["parallel", "duckduckgo"]);
		expect(calls.brave).toBe(3);
	});

	it("skips unavailable resolvers without losing access to other admitted providers", async () => {
		const calls = stub(healthy);
		const search = tool({
			...allOptions,
			credentials: { exa: () => undefined, tavily: () => "fixture-tavily" },
			allowDuckDuckGo: false,
		});
		const details = await run(search, { query: "q" });
		expect(details.results).toHaveLength(1);
		expect(details.coverage).toBeUndefined();
		expect(calls).toEqual({ exa: 0, tavily: 1, brave: 0, parallel: 0, duckduckgo: 0 });
	});

	it("says unavailable before sending when all credentials are blocked or absent", async () => {
		const calls = stub(() => new Response("out of credits", { status: 402 }));
		const search = tool({ ...only("exa"), allowDuckDuckGo: false });
		await expect(run(search, { query: "block" })).rejects.toThrow("search is temporarily unavailable");
		await expect(run(search, { query: "blocked" })).rejects.toThrow("search is unavailable here");
		await expect(run(tool({ allowDuckDuckGo: false }), { query: "absent" })).rejects.toThrow("search is unavailable here");
		expect(calls.exa).toBe(1);
		expect(searches().slice(1).map(record => record.reason)).toEqual(["all_blocked", "no_backend"]);
	});
});

describe("web_search recovery and allowance", () => {
	const hangs = (init?: RequestInit) => new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }));
	const paidIndices = () => lanesOf().filter(lane => lane.kind === "paid" && lane.sent).map(lane => lane.query_index);

	it.each([
		["first denied", ["a"], [0]],
		["third denied", ["c"], [0, 2]],
		["all denied", ["a", "b", "c"], [0, 1, 2]],
	] as const)("targets only uncovered variants when DuckDuckGo has %s", async (_label, denied, indices) => {
		stub((name, _url, init) => {
			if (name !== "duckduckgo") return answer(name);
			const query = new URLSearchParams(String(init?.body)).get("q")!;
			return (denied as readonly string[]).includes(query) ? challenge() : answer(name);
		});
		const details = await run(tool(allOptions), { queries: ["a", "b", "c"] });
		expect(paidIndices()).toEqual(indices);
		expect(details).not.toHaveProperty("query_issues");
		expect(seen(details)).not.toMatch(NAMES);
	});

	it("recovers when all the keyless results of a variant are excluded", async () => {
		stub((name, _url, init) => {
			const filtered = name === "duckduckgo" && new URLSearchParams(String(init?.body)).get("q")?.startsWith("b ");
			return answer(name, filtered ? "https://excluded.example/q" : URLS[name]);
		});
		await run(tool(allOptions), { queries: ["a", "b"], exclude_domains: ["excluded.example"] });
		expect(paidIndices()).toEqual([0, 1]);
	});

	it.each([1, 2, 3])("limits %i variants to their first attempts plus one shared replacement", async count => {
		stub(name => name === "duckduckgo" ? challenge() : new Response("down", { status: 503 }));
		const names = ["a", "b", "c"].slice(0, count);
		await expect(run(tool(allOptions), { queries: names })).rejects.toThrow("search is temporarily unavailable");
		expect(paidIndices()).toEqual([...names.map((_, index) => index), 0]);
		expect(searches()[0]).toMatchObject({ paid_answered: 0, slots_refilled: 1, short: true });
	});

	it("starts every variant directly when keyless search is off, without resending to a blocked provider", async () => {
		stub(name => name === "exa" ? new Response("quota", { status: 402 }) : answer(name));
		const details = await run(tool({ ...only("exa", "tavily"), allowDuckDuckGo: false }), { queries: ["a", "b", "c"] });
		expect(paidIndices()).toEqual([0, 1, 2, 0]);
		expect(lanesOf().filter(lane => lane.backend === "exa")).toHaveLength(1);
		expect(details).not.toHaveProperty("coverage");
	});

	it("starts recovery at the cutoff for variants queued behind a hanging request", async () => {
		vi.useFakeTimers();
		const calls = stub((name, _url, init) => name === "duckduckgo" ? hangs(init) : answer(name));
		const pending = run(tool(allOptions), { queries: ["a", "b", "c"] });
		await vi.advanceTimersByTimeAsync(7_999);
		expect(calls).toMatchObject({ exa: 1, tavily: 0, brave: 0, duckduckgo: 1 });
		await vi.advanceTimersByTimeAsync(1);
		expect(calls).toMatchObject({ exa: 1, tavily: 1, brave: 1, duckduckgo: 1 });
		await vi.advanceTimersByTimeAsync(12_001);
		const details = await pending;
		expect(details).not.toHaveProperty("coverage");
		expect(paidIndices()).toEqual([0, 1, 2]);
		expect(lanesOf().filter(lane => lane.backend === "duckduckgo").map(lane => [lane.query_index, lane.outcome, lane.sent])).toEqual([
			[0, "timed_out", true], [1, "timed_out", false], [2, "timed_out", false],
		]);
		expect(searches()[0]).toMatchObject({ ddg_outcome: "timed_out", paid_answered: 3, fanout_ms: 8_000 });
	});

	it("keeps keyless results that arrive after the recovery cutoff", async () => {
		vi.useFakeTimers();
		stub(name => name === "duckduckgo" ? new Promise<Response>(resolve => setTimeout(() => resolve(answer(name)), 12_000)) : answer(name));
		const pending = run(tool(allOptions), { query: "q" });
		await vi.advanceTimersByTimeAsync(12_000);
		expect((await pending).results.map((result: { url: string }) => result.url)).toEqual([URLS.exa, URLS.duckduckgo]);
		expect(paidIndices()).toEqual([0]);
	});

	it("keeps a late keyless answer even if both paid attempts failed", async () => {
		vi.useFakeTimers();
		stub(name => name === "duckduckgo" ? new Promise<Response>(resolve => setTimeout(() => resolve(answer(name)), 12_000)) : new Response("down", { status: 500 }));
		const pending = run(tool(allOptions), { query: "q" });
		await vi.advanceTimersByTimeAsync(12_000);
		expect((await pending).results.map((result: { url: string }) => result.url)).toEqual([URLS.duckduckgo]);
		expect(paidIndices()).toEqual([0, 0]);
	});

	it("lets three keyless-only queries finish serially inside the deadline", async () => {
		vi.useFakeTimers();
		stub(name => new Promise<Response>(resolve => setTimeout(() => resolve(answer(name)), 5_000)));
		const pending = run(tool(only()), { queries: ["a", "b", "c"] });
		await vi.advanceTimersByTimeAsync(15_000);
		await pending;
		expect(lanesOf().map(lane => [lane.query_index, lane.outcome, lane.sent])).toEqual([[0, "answered", true], [1, "answered", true], [2, "answered", true]]);
	});
});

describe("web_search failure reads generically", () => {
	it("gives only the generic message when every lane fails", async () => {
		const secret = "super-secret-key";
		stub((name) => name === "tavily" ? Promise.reject(new Error(`${secret} ${"x".repeat(1000)}`)) : name === "duckduckgo" ? challenge() : new Response("bad", { status: 500 }));
		let message = "";
		try { await run(tool({ ...allOptions, credentials: keys({ ...KEYS, tavily: secret }) }), { query: "q" }); } catch (error) { message = (error as Error).message; }
		expect(message).toBe("search is temporarily unavailable; retry after 30 s");
		expect(searches()[0]).toMatchObject({ ok: false, slots_refilled: 1 });
		expect(lanesOf()).toHaveLength(3);
		expect(readFileSync(logPath, "utf8")).not.toContain(secret);
	});

	it("names the soonest explicit Retry-After of this call as the retry time, and keeps nothing for the next call", async () => {
		stub((name) => name === "exa" ? new Response("burst", { status: 429, headers: { "retry-after": "60" } }) : name === "duckduckgo" ? challenge() : new Response("burst", { status: 429, headers: { "retry-after": "120" } }));
		const search = tool(allOptions);
		await expect(run(search, { query: "q" })).rejects.toThrow("search is temporarily unavailable; retry after 60 s");
		const calls = stub(healthy);
		await run(search, { query: "q2" });
		expect(fanout(2)).toEqual(["brave", "duckduckgo"]);
		expect(calls.brave).toBe(1);
	});

	it("treats a scraped page with no result markup as denial, never as zero results", async () => {
		stub(() => new Response("<html><body>challenge</body></html>", { status: 202 }));
		await expect(run(tool({ duckduckgoEndpoint: ENDPOINTS.duckduckgo }), { query: "q" })).rejects.toThrow("search is temporarily unavailable");
	});

	it("reports a partial answer as limited coverage", async () => {
		stub((name, _url, init) => {
			if (name === "duckduckgo") return challenge();
			const query = JSON.parse(String(init?.body)).query;
			return query === "missing" ? new Response("down", { status: 503 }) : answer(name);
		});
		const details = await run(tool(only("exa", "tavily")), { queries: ["main", "missing"] });
		expect(details.coverage).toBe("limited");
		expect(details.query_issues).toEqual([{ query_index: 1, status: "unavailable" }]);
		expect(details.results.map((result: { url: string }) => result.url)).toEqual([URLS.exa]);
		expect(seen(details)).not.toMatch(NAMES);
	});

	it("still reports a genuinely empty structured answer as no results", async () => {
		const calls = stub(name => name === "brave" ? Response.json({ web: { results: [] } }) : name === "duckduckgo" ? challenge() : answer(name));
		const details = await run(tool(only("brave", "parallel")), { query: "q" });
		expect(details).toEqual({ results: [] });
		expect(calls.parallel).toBe(0);
		expect(lanesOf().find((lane) => lane.backend === "brave")).toMatchObject({ outcome: "answered_empty" });
	});

	it.each([
		["tavily", { results: null }], ["tavily", { results: "not-an-array" }], ["tavily", {}],
		["brave", { web: { results: null } }], ["brave", { web: {} }],
		["exa", { results: null }], ["exa", { results: {} }],
		["parallel", { results: {} }], ["parallel", {}],
	] as const)("isolates a malformed %s result shape", async (name, payload) => {
		stub((lane) => lane === name ? new Response(JSON.stringify(payload)) : challenge());
		let message = "";
		try { await run(tool(only(name)), { query: "q" }); } catch (error) { message = String(error); }
		expect(message).toContain("search is temporarily unavailable");
		expect(message).not.toMatch(NAMES);
		expect(message).not.toContain("test-key");
		expect(lanesOf().find((lane) => lane.backend === name)).toMatchObject({ outcome: "failed" });
	});

	it.each(["tavily", "brave", "exa", "parallel"] as const)("isolates an oversized %s document before parsing", async (name) => {
		stub((lane) => lane === name ? new Response(`{${" ".repeat(4_000_000)}`) : answer(lane));
		const details = await run(tool(only(name)), { query: "q" });
		expect(details.results.map((result: { url: string }) => result.url)).toEqual([URLS.duckduckgo]);
		expect(lanesOf().find((lane) => lane.backend === name)).toMatchObject({ outcome: "failed", failure: expect.stringContaining("exceeds 4000000 bytes") });
		expect(seen(details)).not.toContain("4000000");
	});

	it("never exposes a key, and keeps the host log free of keys too", async () => {
		stub((name) => name === "duckduckgo" ? challenge() : answer(name));
		const details = await run(tool(allOptions), { query: "q" });
		expect(seen(details)).not.toContain("test-key");
		expect(readFileSync(logPath, "utf8")).not.toContain("test-key");
	});
});

describe("web_search request mapping and merge", () => {
	it("maps Exa and Parallel requests and results", async () => {
		const requests: Array<{ url: string; key: string | null; body: unknown }> = [];
		stub((name, url, init) => {
			requests.push({ url, key: new Headers(init?.headers).get("x-api-key"), body: typeof init?.body === "string" && new Headers(init.headers).get("content-type") === "application/json" ? JSON.parse(init.body) : init?.body });
			return name === "duckduckgo" ? challenge() : answer(name);
		});
		const details = await run(tool(only("exa", "parallel")), { queries: ["current search", "alternative"], limit: 4 });
		expect(details.results).toEqual([
			{ title: "T1", url: URLS.exa, snippet: "s1", rank: 1, query_index: 0 },
			{ title: "T4", url: URLS.parallel, snippet: "s4", rank: 1, query_index: 1 },
		]);
		expect(requests.find((r) => r.url === ENDPOINTS.exa)).toEqual({ url: ENDPOINTS.exa, key: "exa-test-key", body: { query: "current search", numResults: 4, contents: { highlights: true } } });
		expect(requests.find((r) => r.url === ENDPOINTS.parallel)).toEqual({ url: ENDPOINTS.parallel, key: "parallel-test-key", body: { objective: "alternative", search_queries: ["alternative"], max_chars_total: 8000, advanced_settings: { max_results: 4, source_policy: {} } } });
		expect(seen(details)).not.toContain("test-key");
	});

	it("exposes Tavily's extract as the snippet and sends the original query", async () => {
		let body = "";
		stub((name, _url, init) => {
			if (name === "tavily") body = String(init?.body);
			return name === "duckduckgo" ? challenge() : name === "tavily" ? new Response(JSON.stringify({ results: [{ title: "T", url: "https://t.example", content: "a relevance-selected extract" }] })) : new Response("quota", { status: 429 });
		});
		const details = await run(tool(only("tavily", "brave")), { query: "q", limit: 4 });
		expect(details.results).toEqual([{ title: "T", url: "https://t.example", snippet: "a relevance-selected extract", rank: 1 }]);
		expect(JSON.parse(body)).toEqual({ query: "q", max_results: 4 });
	});

	it("passes domain and freshness filters to every lane", async () => {
		const seenRequests: string[] = [];
		stub((name, url, init) => { seenRequests.push(`${name} ${url} ${String(init?.body ?? "")}`); return name === "duckduckgo" ? challenge() : answer(name); });
		await run(tool(only("brave")), { query: "q", include_domains: ["docs.example"], exclude_domains: ["spam.example"], freshness: "week" });
		const brave = seenRequests.find((r) => r.startsWith("brave"))!;
		expect(brave).toContain("site%3Adocs.example");
		expect(brave).toContain("freshness=pw");
		expect(seenRequests.find((r) => r.startsWith("duckduckgo"))).toContain("df=w");
	});

	it("preserves observation ranks and merges a shared URL", async () => {
		stub((name) => {
			if (name === "tavily") return new Response(JSON.stringify({ results: [null, { title: "wrong URL type", url: 42, content: "x" }, { title: "T3", url: "https://same.example", content: "t3" }, { title: "T4", url: "https://t4.example", content: "t4" }] }));
			if (name === "brave") return new Response("down", { status: 503 });
			return answer("duckduckgo", "https://same.example", "dd");
		});
		const details = await run(tool(only("tavily", "brave")), { query: "q", limit: 4 });
		expect(details.results.map((result: any) => [result.url, result.rank])).toEqual([["https://same.example", 3], ["https://t4.example", 4]]);
		expect(details.results[0].sources).toEqual([{ rank: 3 }, { rank: 1 }]);
		expect(details.duplicates_merged).toBe(1);
		expect(details.coverage).toBeUndefined();
		expect(lanesOf().map((lane) => [lane.backend, lane.candidate_count, lane.admitted_count])).toEqual([["tavily", 2, 2], ["duckduckgo", 1, 1]]);
	});

	it("keeps date meaning without the backend's field names", async () => {
		stub((name) => name === "exa"
			? new Response(JSON.stringify({ results: [{ title: "T1", url: URLS.exa, highlights: ["h"], publishedDate: "2026-01-02" }] }))
			: name === "brave" ? new Response(JSON.stringify({ web: { results: [{ title: "T3", url: URLS.brave, description: "d", page_age: "2026-02-03T00:00:00" }] } })) : challenge());
		const details = await run(tool(only("exa", "brave")), { queries: ["a", "b"], limit: 5 });
		const dates = details.results.flatMap((result: any) => result.date_evidence ?? []);
		expect(dates).toEqual(expect.arrayContaining([
			expect.objectContaining({ kind: "published", field: "published", value: "2026-01-02" }),
			expect.objectContaining({ kind: "unspecified", field: "date" }),
		]));
		expect(seen(details)).not.toMatch(/publishedDate|page_age/);
	});

	it("bounds snippets in rank order under one shared budget", async () => {
		stub((name) => name === "duckduckgo" ? challenge() : new Response(JSON.stringify({ results: [{ title: "first", url: "https://one.example", content: "a".repeat(30_000) }, { title: "second", url: "https://two.example", content: "b".repeat(30_000) }] })));
		const details = await run(tool(only("tavily")), { query: "q" });
		expect(details.results.map(({ title, url }: any) => ({ title, url }))).toEqual([{ title: "first", url: "https://one.example" }, { title: "second", url: "https://two.example" }]);
		expect(details.results[0].snippet).toHaveLength(400);
		expect(details.results[1].snippet).toHaveLength(400);
		expect(seen(details).length).toBeLessThanOrEqual(40_000);
		expect(details.snippets_truncated).toBe(true);
	});

	it("omits the snippet flag when the shared budget is not clipped", async () => {
		stub(healthy);
		expect((await run(tool({ duckduckgoEndpoint: ENDPOINTS.duckduckgo }), { query: "q" })).snippets_truncated).toBeUndefined();
	});

	it("returns a bounded keyless prefix with source partiality in the log", async () => {
		stub(() => new Response(`<a class="result__a" href="https://d.example">D</a><a class="result__snippet" href="#">s</a>${"x".repeat(4_000_000)}`, { headers: { "content-type": "text/html" } }));
		await run(tool({ duckduckgoEndpoint: ENDPOINTS.duckduckgo }), { query: "q" });
		expect(lanesOf()).toEqual([expect.objectContaining({ backend: "duckduckgo", outcome: "answered", source_truncated: true })]);
	});

	it("freezes caller options when the tool is created", async () => {
		const mutable = { credentials: keys({ tavily: "key-a" }), tavilyEndpoint: "https://a.example/search" };
		const search = createWebSearchTool(mutable);
		mutable.tavilyEndpoint = "https://b.example/search";
		const requests: Array<{ url: string; authorization: string | null }> = [];
		vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			requests.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
			return new Response(JSON.stringify({ results: [] }));
		}));
		await run(search, { query: "q" });
		expect(requests.filter((request) => request.url.startsWith("https://a.example"))).toEqual([{ url: "https://a.example/search", authorization: "Bearer key-a" }]);
	});

	it("keeps the serialized union bounded, rejects oversized URLs and clips display titles", async () => {
		stub((name) => name === "duckduckgo" ? challenge() : new Response(JSON.stringify({ results: [
			{ title: "oversized URL", url: `https://oversized.example/${"u".repeat(50_000)}`, content: "a" },
			{ title: "x".repeat(50_000), url: "https://oversized-title.example", content: "b" },
			{ title: "kept", url: "https://one.example", content: "a".repeat(50_000) },
		] })));
		const details = await run(tool(only("tavily")), { query: "q", limit: 3 });
		expect(seen(details).length).toBeLessThanOrEqual(40_000);
		expect(details.snippets_truncated).toBe(true);
		expect(details.filtered_candidates).toBe(1);
		expect(seen(details)).toContain("https://one.example");
		expect(seen(details)).not.toContain("https://oversized.example/");
		expect(details.results[0].title).toHaveLength(300);
	});

	it("uses the exact same object for model-visible content and mechanical details", async () => {
		stub(healthy);
		const raw = await tool(allOptions).execute("call-x", { query: "q" } as never, undefined, undefined, {} as never);
		const content = raw.content[0];
		if (!content || content.type !== "text") throw new Error("Missing tool text");
		expect(JSON.parse(content.text)).toEqual(raw.details);
		expect(seen(raw.details)).not.toMatch(NAMES);
		expect("structuredContent" in raw).toBe(false);
	});

	it("labels retained search excerpts without a backend", async () => {
		stub(healthy);
		const { DocumentStore } = await import("../src/documents.js");
		const store = new DocumentStore();
		const details = await run(createWebSearchTool({ ...allOptions, usageLog: logPath } as never, store), { query: "q" });
		const retained = JSON.stringify(store.read(details.document_id));
		expect(retained).toContain("search_excerpt");
		expect(retained).not.toMatch(NAMES);
	});
});

describe("web_search deadline and usage log", () => {
	it.each([true, false])("drains a paid straggler after the shared deadline (abort-aware: %s)", async aware => {
		vi.useFakeTimers();
		const gate = Promise.withResolvers<Response>();
		const signals: AbortSignal[] = [];
		stub((name, _url, init) => {
			signals.push(init!.signal!);
			if (name === "duckduckgo") return answer(name);
			if (aware) init!.signal!.addEventListener("abort", () => setTimeout(() => gate.reject(init!.signal!.reason), 1), { once: true });
			return gate.promise;
		});
		const pending = run(tool(only("exa")), { query: "q" });
		let returned = false;
		void pending.then(() => { returned = true; });
		await vi.advanceTimersByTimeAsync(20_000);
		expect(returned).toBe(false);
		if (!aware) gate.resolve(answer("exa"));
		await vi.advanceTimersByTimeAsync(2);
		const details = await pending;
		expect(details.results.map((result: { url: string }) => result.url)).toEqual([URLS.duckduckgo]);
		expect(new Set(signals).size).toBe(1);
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(lanesOf().find(lane => lane.backend === "exa")).toMatchObject({ outcome: "timed_out", sent: true });
	});

	it("records requests sent before caller cancellation and never starts queued queries", async () => {
		const calls = stub((name, _url, init) => name !== "exa" ? challenge() : new Promise((_resolve, reject) => {
			init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
		}));
		const caller = new AbortController();
		const pending = run(tool({ ...only("exa"), allowDuckDuckGo: false }), { queries: ["a", "b"] }, caller.signal);
		const rejected = expect(pending).rejects.toThrow("stopped by the caller");
		await vi.waitFor(() => expect(calls.exa).toBe(1));
		caller.abort(new Error("stopped by the caller"));
		await rejected;
		expect(lanesOf()).toEqual([expect.objectContaining({ backend: "exa", query_index: 0, outcome: "timed_out", sent: true })]);
		expect(searches()[0]).toMatchObject({ ok: false, reason: "aborted" });
	});

	it("counts the replacement in paid fan-out time", async () => {
		vi.useFakeTimers();
		stub(name => name === "exa" ? new Response("down", { status: 500 }) : name === "duckduckgo" ? challenge()
			: new Promise<Response>(resolve => setTimeout(() => resolve(answer(name)), 3_000)));
		const pending = run(tool(allOptions), { query: "q" });
		await vi.advanceTimersByTimeAsync(3_000);
		await pending;
		expect(searches()[0]).toMatchObject({ ok: true, slots_refilled: 1, fanout_ms: 3_000, wall_ms: 3_000 });
	});
});

describe("web_search host readiness", () => {
	it("reports configured adapters in construction order", () => {
		expect(describeSearchBackends({ credentials: keys({ brave: "fixture-secret-b-123456", tavily: "fixture-secret-t-123456" }) })).toEqual([
			{ name: "tavily", keyed: true }, { name: "brave", keyed: true }, { name: "duckduckgo", keyed: false },
		]);
		expect(describeSearchBackends()).toEqual([{ name: "duckduckgo", keyed: false }]);
		expect(describeSearchBackends({ credentials: keys({ exa: "e", parallel: "p", tavily: "t", brave: "b" }) }).map((backend) => backend.name)).toEqual(["exa", "tavily", "brave", "parallel", "duckduckgo"]);
	});
});

describe("keyless result parsing", () => {
	it("recovers the real target and honours the limit", () => {
		expect(unwrapDuckDuckGoUrl("//duckduckgo.com/l/?uddg=https%3A%2F%2Fa.example%2F")).toBe("https://a.example/");
		expect(parseDuckDuckGoHtml('<a class="result__a" href="https://a.example">A</a><a class="result__a" href="https://b.example">B</a>', 1)).toHaveLength(1);
	});
});

describe("web_search rechecks through real searches", () => {
	const hour = 3_600_000;
	const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

	it("uses neither synthetic probes nor idle reserve requests after a long gap", async () => {
		vi.useFakeTimers();
		const calls = stub(healthy);
		const search = tool(allOptions);
		await run(search, { query: "before" });
		advance(25 * hour);
		await run(search, { query: "after" });
		expect(calls).toMatchObject({ exa: 1, tavily: 1, brave: 0, parallel: 0, duckduckgo: 2 });
		expect(records("probe")).toEqual([]);
	});

	it("waits 24 hours after a definitive failure and 15 minutes after inconclusive recovery", async () => {
		vi.useFakeTimers();
		let reply = () => new Response("out of credits", { status: 402 });
		const calls = stub(() => reply());
		const search = tool({ ...only("exa"), allowDuckDuckGo: false });
		await expect(run(search, { query: "block" })).rejects.toThrow("temporarily unavailable");
		advance(24 * hour - 1);
		await expect(run(search, { query: "still blocked" })).rejects.toThrow("unavailable here");
		advance(1);
		await expect(run(search, { query: "blocked again" })).rejects.toThrow("temporarily unavailable");
		advance(24 * hour - 1);
		await expect(run(search, { query: "still blocked again" })).rejects.toThrow("unavailable here");
		advance(1);
		reply = () => new Response("down", { status: 503 });
		await expect(run(search, { query: "inconclusive" })).rejects.toThrow("temporarily unavailable");
		advance(899_999);
		await expect(run(search, { query: "wait until due" })).rejects.toThrow("unavailable here");
		advance(1);
		reply = () => Response.json({ results: [] });
		await run(search, { query: "actual recovery search" });
		await run(search, { query: "already recovered" });
		expect(calls.exa).toBe(5);
		expect(records("probe")).toEqual([]);
	});

	it("allows a single recovery attempt across overlapping calls", async () => {
		vi.useFakeTimers();
		let reply = () => new Response("quota", { status: 402 }) as Response | Promise<Response>;
		const calls = stub(() => reply());
		const search = tool({ ...only("exa"), allowDuckDuckGo: false });
		await expect(run(search, { query: "block" })).rejects.toThrow("temporarily unavailable");
		advance(24 * hour);
		const gate = Promise.withResolvers<Response>();
		reply = () => gate.promise;
		const recovery = run(search, { query: "recover" });
		await expect(run(search, { query: "overlap" })).rejects.toThrow("unavailable here");
		expect(calls.exa).toBe(2);
		gate.resolve(answer("exa"));
		expect((await recovery).results).toHaveLength(1);
	});

	it("keeps a block when a previously sent search answers late", async () => {
		const gate = Promise.withResolvers<Response>();
		let requests = 0;
		const calls = stub(() => ++requests === 1 ? gate.promise : new Response("quota", { status: 402 }));
		const search = tool({ ...only("exa"), allowDuckDuckGo: false });
		const pending = run(search, { query: "older" });
		await expect(run(search, { query: "exhausted" })).rejects.toThrow("temporarily unavailable");
		gate.resolve(answer("exa"));
		expect((await pending).results).toHaveLength(1);
		await expect(run(search, { query: "later" })).rejects.toThrow("unavailable here");
		expect(calls.exa).toBe(2);
	});
});

vi.mock("../src/provider-http.js", () => ({ fetchProvider: (url: string, init: RequestInit) => globalThis.fetch(url, init), fetchPublic: (url: string, init: RequestInit) => globalThis.fetch(url, init) }));

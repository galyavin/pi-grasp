import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebSearchTool } from "../src/web.js";
import { probeSearchReadiness } from "../src/host.js";
import { keys } from "./keys.js";

// Diffbot and Bright Data: parsers, health, rotation and the Bright Data zone rule. No network: every request is a stub.

const ENDPOINTS = {
	exaEndpoint: "https://exa.example/search", tavilyEndpoint: "https://tavily.example/search",
	braveEndpoint: "https://brave.example/search", parallelEndpoint: "https://parallel.example/search",
	diffbotEndpoint: "https://diffbot.example/search", brightdataEndpoint: "https://brightdata.example/request",
	duckduckgoEndpoint: "https://duckduckgo.example/search",
};
const KEYS = { exa: "SECRET-exa-1", tavily: "SECRET-tav-2", brave: "SECRET-bra-3", parallel: "SECRET-par-4", diffbot: "SECRET-dif-5", brightdata: "SECRET-bri-6" };
const all = { ...ENDPOINTS, credentials: keys(KEYS), brightdataZone: "zone_a" };
type Name = "exa" | "tavily" | "brave" | "parallel" | "diffbot" | "brightdata" | "duckduckgo";
const nameOf = (url: string): Name => (["exa", "tavily", "brave", "parallel", "diffbot", "brightdata"] as const).find((name) => url.includes(`${name}.example`)) ?? "duckduckgo";

const diffbotBody = { search_results: [{ pageUrl: "https://a.example/1", title: "A", content: "alpha text", score: 0.7, date: "2026-03-04" }, { pageUrl: "https://a.example/2", title: "B", content: "beta text" }] };
const organic = { organic: [{ link: "https://b.example/1", title: "C", description: "gamma text", rank: 1 }, { link: "https://b.example/2", title: "D", description: "delta text" }] };
/** format json: the target's reply wrapped with its own status. */
const wrap = (body: unknown, status = 200, asString = false) => Response.json({ status_code: status, headers: {}, body: asString ? JSON.stringify(body) : body });
function answer(name: Name): Response {
	const result = { title: "T", url: "https://x.example/p" };
	if (name === "exa") return Response.json({ results: [{ ...result, highlights: ["s"] }] });
	if (name === "tavily") return Response.json({ results: [{ ...result, content: "s" }] });
	if (name === "brave") return Response.json({ web: { results: [{ ...result, description: "s" }] } });
	if (name === "parallel") return Response.json({ results: [{ ...result, excerpts: ["s"] }] });
	if (name === "diffbot") return Response.json({ search_results: [{ pageUrl: result.url, title: "T", content: "s" }] });
	if (name === "brightdata") return wrap({ organic: [{ link: result.url, title: "T", description: "s" }] });
	return new Response(`<a class="result__a" href="${result.url}">T</a><a class="result__snippet" href="#">s</a>`, { headers: { "content-type": "text/html" } });
}

type Handler = (name: Name, url: string, init?: RequestInit) => Response | Promise<Response>;
function stub(handler: Handler) {
	const calls: Record<Name, number> = { exa: 0, tavily: 0, brave: 0, parallel: 0, diffbot: 0, brightdata: 0, duckduckgo: 0 };
	const seen: Array<{ url: string; init?: RequestInit }> = [];
	vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input), name = nameOf(url);
		calls[name] += 1; seen.push({ url, init });
		return handler(name, url, init);
	}));
	return { calls, seen };
}
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

async function search(options: Record<string, unknown>, input: Record<string, unknown> = { query: "q" }) {
	const tool = createWebSearchTool({ allowDuckDuckGo: false, ...options } as never);
	const result = await tool.execute("c", input as never, undefined, undefined, {} as never);
	const content = result.content[0];
	return JSON.parse((content as { text: string }).text) as Record<string, any>;
}
const onlyNew = { ...ENDPOINTS, credentials: keys({ diffbot: KEYS.diffbot, brightdata: KEYS.brightdata }), brightdataZone: "zone_a" };

describe("diffbot", () => {
	it("sends the documented GET and maps search_results", async () => {
		const { seen } = stub((name) => name === "diffbot" ? Response.json(diffbotBody) : answer(name));
		const out = await search({ credentials: keys({ diffbot: KEYS.diffbot }), diffbotEndpoint: ENDPOINTS.diffbotEndpoint }, { query: "hello world", limit: 7 });
		const request = seen[0]!;
		const url = new URL(request.url);
		expect(url.searchParams.get("text")).toBe("hello world");
		expect(url.searchParams.get("size")).toBe("7");
		expect((request.init?.method ?? "GET").toUpperCase()).toBe("GET");
		expect(new Headers(request.init?.headers).get("authorization")).toBe(`Bearer ${KEYS.diffbot}`);
		expect(out.results.map((r: any) => [r.url, r.title, r.snippet])).toEqual([["https://a.example/1", "A", "alpha text"], ["https://a.example/2", "B", "beta text"]]);
		expect(out.results[0].date_evidence).toMatchObject([{ kind: "unspecified", field: "date", value: "2026-03-04", parsed: "2026-03-04" }]);
		expect(out.results[1].date_evidence).toBeUndefined();
	});
	it("treats an empty search_results array as an answer and a malformed body as a failed lane", async () => {
		stub((name) => name === "diffbot" ? Response.json({ search_results: [] }) : answer(name));
		expect((await search({ credentials: keys({ diffbot: "k" }), diffbotEndpoint: ENDPOINTS.diffbotEndpoint })).results).toEqual([]);
		for (const body of [{ results: [] }, { search_results: "x" }, { search_results: [{ title: "no url" }] }]) {
			stub(() => Response.json(body));
			await expect(search({ credentials: keys({ diffbot: "k" }), diffbotEndpoint: ENDPOINTS.diffbotEndpoint })).rejects.toThrow(/temporarily unavailable/);
		}
		stub(() => new Response("not json"));
		await expect(search({ credentials: keys({ diffbot: "k" }), diffbotEndpoint: ENDPOINTS.diffbotEndpoint })).rejects.toThrow(/temporarily unavailable/);
	});
	it("treats a 429 without a quota signal as a rate limit, never a block; with one, a block", async () => {
		let body = "slow down";
		const { calls } = stub((name) => name === "diffbot" ? new Response(body, { status: 429 }) : answer(name));
		const tool = createWebSearchTool({ ...onlyNew, credentials: keys({ diffbot: KEYS.diffbot }), allowDuckDuckGo: false } as never);
		const run = (query: string) => tool.execute("c", { query } as never, undefined, undefined, {} as never).catch(() => undefined);
		await run("one"); await run("two");
		expect(calls.diffbot).toBe(2); // still routed on the second call
		body = "Your monthly credits are exhausted";
		await run("three");
		await run("four");
		expect(calls.diffbot).toBe(3); // blocked after the quota 429
	});
});

describe("brightdata", () => {
	it("sends the documented POST and maps organic", async () => {
		const { seen } = stub((name) => name === "brightdata" ? wrap(organic) : answer(name));
		const out = await search({ credentials: keys({ brightdata: KEYS.brightdata }), brightdataEndpoint: ENDPOINTS.brightdataEndpoint, brightdataZone: "zone_a" }, { query: "hello world", limit: 4 });
		const request = seen[0]!;
		expect(request.init?.method).toBe("POST");
		expect(new Headers(request.init?.headers).get("authorization")).toBe(`Bearer ${KEYS.brightdata}`);
		const body = JSON.parse(String(request.init?.body));
		expect(body).toEqual({ zone: "zone_a", url: expect.stringMatching(/^https:\/\/www\.google\.com\/search\?/), format: "json" });
		const target = new URL(body.url);
		expect([target.searchParams.get("q"), target.searchParams.get("num"), target.searchParams.get("brd_json")]).toEqual(["hello world", "4", "1"]);
		expect(out.results.map((r: any) => [r.url, r.title, r.snippet])).toEqual([["https://b.example/1", "C", "gamma text"], ["https://b.example/2", "D", "delta text"]]);
	});
	it("treats an empty organic array as an answer and a malformed body as a failed lane", async () => {
		const options = { credentials: keys({ brightdata: "k" }), brightdataEndpoint: ENDPOINTS.brightdataEndpoint, brightdataZone: "z" };
		stub(() => wrap({ organic: [] }));
		expect((await search(options)).results).toEqual([]);
		for (const response of [wrap({ results: [] }), wrap({ organic: {} }), wrap({ organic: [{ title: "no link" }] }), wrap("not json {"), wrap(null), Response.json({ organic: [] }), Response.json({ status_code: "200", body: {} })]) {
			stub(() => response.clone());
			await expect(search(options)).rejects.toThrow(/temporarily unavailable/);
		}
		stub(() => new Response("<html>"));
		await expect(search(options)).rejects.toThrow(/temporarily unavailable/);
	});
	it("parses a body that arrives as a string", async () => {
		stub(() => wrap(organic, 200, true));
		const out = await search({ credentials: keys({ brightdata: "k" }), brightdataEndpoint: ENDPOINTS.brightdataEndpoint, brightdataZone: "z" });
		expect(out.results.map((r: any) => r.url)).toEqual(["https://b.example/1", "https://b.example/2"]);
	});
	it("classifies the inner status as an HTTP status: 502 is transient and never blocks, 401 and a quota 429 do, and an outer 401 blocks", async () => {
		const options = { credentials: keys({ brightdata: "k" }), brightdataEndpoint: ENDPOINTS.brightdataEndpoint, brightdataZone: "z" };
		const probe = (response: () => Response) => probeSearchReadiness(options, { fetch: async (url) => nameOf(url) === "brightdata" ? response() : answer(nameOf(url)), retryDelayMs: 0 }).then((r) => r.providers.find((p) => p.name === "brightdata"));
		expect(await probe(() => wrap(organic))).toEqual({ name: "brightdata", state: "ok" });
		expect(await probe(() => wrap("bad gateway", 502))).toEqual({ name: "brightdata", state: "failed", cause: "server_error", status: 502 });
		expect(await probe(() => wrap("denied", 401))).toEqual({ name: "brightdata", state: "blocked", cause: "invalid_credentials", status: 401 });
		expect(await probe(() => wrap("monthly credits exhausted", 429))).toEqual({ name: "brightdata", state: "blocked", cause: "quota_exhausted", status: 429 });
		expect(await probe(() => wrap("slow down", 429))).toEqual({ name: "brightdata", state: "failed", cause: "rate_limited", status: 429 });
		expect(await probe(() => new Response("unauthorized", { status: 401 }))).toEqual({ name: "brightdata", state: "blocked", cause: "invalid_credentials", status: 401 });
		// A transient inner failure in a search costs that lane its place in that call only.
		let bad = true;
		const { calls } = stub((name) => name === "brightdata" ? (bad ? wrap("bad gateway", 502) : wrap(organic)) : answer(name));
		const tool = createWebSearchTool({ ...onlyNew, credentials: keys({ brightdata: KEYS.brightdata }), allowDuckDuckGo: false } as never);
		await tool.execute("c", { query: "one" } as never, undefined, undefined, {} as never).catch(() => undefined);
		bad = false;
		const out = await tool.execute("c", { query: "two" } as never, undefined, undefined, {} as never);
		expect(calls.brightdata).toBe(2);
		expect(JSON.parse((out.content[0] as { text: string }).text).results.length).toBe(2);
	});
	it("is inert without a zone: no request, never routed or probed, absent from the selection", async () => {
		const { calls } = stub((name) => answer(name));
		const options = { credentials: keys({ brightdata: KEYS.brightdata }), brightdataEndpoint: ENDPOINTS.brightdataEndpoint, duckduckgoEndpoint: ENDPOINTS.duckduckgoEndpoint };
		const out = await search({ ...options, allowDuckDuckGo: true });
		expect(out.results.length).toBeGreaterThan(0);
		expect(calls.brightdata).toBe(0);
		const probed = stub((name) => answer(name));
		const readiness = await probeSearchReadiness({ ...options, credentials: keys({ brightdata: KEYS.brightdata, exa: "k", tavily: "k" }), exaEndpoint: ENDPOINTS.exaEndpoint, tavilyEndpoint: ENDPOINTS.tavilyEndpoint }, { fetch: async (url) => { probed.calls[nameOf(url)] += 1; return answer(nameOf(url)); }, retryDelayMs: 0 });
		expect(probed.calls.brightdata).toBe(0);
		expect(readiness.providers.find((p) => p.name === "brightdata")).toEqual({ name: "brightdata", state: "blocked", cause: "no key or zone" });
		expect(readiness.selected).toEqual(["exa", "tavily"]);
	});
	it("takes the zone only from the option, never from BRIGHTDATA_SERP_ZONE", async () => {
		vi.stubEnv("BRIGHTDATA_SERP_ZONE", "zone_env");
		const { seen } = stub((name) => name === "brightdata" ? wrap(organic) : answer(name));
		const options = { credentials: keys({ brightdata: "k" }), brightdataEndpoint: ENDPOINTS.brightdataEndpoint };
		await search(options).catch(() => undefined);
		expect(seen).toHaveLength(0);
		await search({ ...options, brightdataZone: "zone_opt" });
		expect(JSON.parse(String(seen[0]!.init?.body)).zone).toBe("zone_opt");
	});
});

describe("diffbot and brightdata quota classification", () => {
	// Neither provider documents an out-of-credit status or body (docs.diffbot.com credits and rate-limit pages, docs.brightdata.com SERP API reference),
	// so the mapping is status plus the shared quota-word check; a bare rate limit and a 5xx stay non-blocking.
	const probeOf = (name: "diffbot" | "brightdata", response: () => Response) => probeSearchReadiness(
		name === "diffbot" ? { credentials: keys({ diffbot: "k" }), diffbotEndpoint: ENDPOINTS.diffbotEndpoint } : { credentials: keys({ brightdata: "k" }), brightdataEndpoint: ENDPOINTS.brightdataEndpoint, brightdataZone: "z" },
		{ fetch: async (url) => nameOf(url) === name ? response() : answer(nameOf(url)), retryDelayMs: 0 },
	).then((r) => r.providers.find((p) => p.name === name));
	it.each([
		["402 payment required", () => new Response("", { status: 402 }), "quota_exhausted", 402],
		["403 whose body says the credits are used up", () => new Response("You have no credits left", { status: 403 }), "access_denied", 403],
		["400 whose body says the credits are used up", () => new Response("Insufficient balance: out of credits", { status: 400 }), "quota_exhausted", 400],
		["429 whose body says the quota is used up", () => new Response("monthly quota exceeded", { status: 429 }), "quota_exhausted", 429],
		["401 rejected token", () => new Response("Not authorized API token.", { status: 401 }), "invalid_credentials", 401],
	] as const)("blocks diffbot on a %s", async (_label, response, cause, status) => {
		expect(await probeOf("diffbot", response)).toEqual({ name: "diffbot", state: "blocked", cause, status });
	});
	it("keeps diffbot's per-minute 429 a rate limit and its 5xx transient, even with a credits word in a 5xx body", async () => {
		expect(await probeOf("diffbot", () => new Response("Too many requests, try again later", { status: 429 }))).toEqual({ name: "diffbot", state: "failed", cause: "rate_limited", status: 429 });
		expect(await probeOf("diffbot", () => new Response("credits service down", { status: 503 }))).toEqual({ name: "diffbot", state: "failed", cause: "server_error", status: 503 });
	});
	it.each([
		["outer 402", () => new Response("", { status: 402 }), "quota_exhausted", 402],
		["inner 402", () => wrap("payment required", 402), "quota_exhausted", 402],
		["inner 400 that says the balance is insufficient", () => wrap("insufficient balance", 400), "quota_exhausted", 400],
		["outer 400 that says the account has no credit left", () => new Response("account has no credit left", { status: 400 }), "quota_exhausted", 400],
		["inner 429 that says the credits are used up", () => wrap("credits exhausted", 429), "quota_exhausted", 429],
	] as const)("blocks brightdata on a %s", async (_label, response, cause, status) => {
		expect(await probeOf("brightdata", response)).toEqual({ name: "brightdata", state: "blocked", cause, status });
	});
	it("keeps a bare brightdata rate limit and an inner 5xx transient, even when the 5xx body mentions credits", async () => {
		expect(await probeOf("brightdata", () => wrap("slow down", 429))).toEqual({ name: "brightdata", state: "failed", cause: "rate_limited", status: 429 });
		expect(await probeOf("brightdata", () => wrap("credits backend unavailable", 502))).toEqual({ name: "brightdata", state: "failed", cause: "server_error", status: 502 });
	});
	it("stops routing to either one after a search sees its quota response", async () => {
		const { calls } = stub((name) => name === "diffbot" ? new Response("out of credits", { status: 400 }) : name === "brightdata" ? wrap("insufficient balance", 400) : answer(name));
		const tool = createWebSearchTool({ ...onlyNew, allowDuckDuckGo: false } as never);
		await tool.execute("c", { query: "one" } as never, undefined, undefined, {} as never).catch(() => undefined);
		await tool.execute("c", { query: "two" } as never, undefined, undefined, {} as never).catch(() => undefined);
		expect([calls.diffbot, calls.brightdata]).toEqual([1, 1]);
	});
});

describe("routing order", () => {
	const names = ["exa", "tavily", "brave", "parallel", "diffbot", "brightdata"] as const;
	async function selection(down: readonly string[]) {
		const readiness = await probeSearchReadiness(all, { fetch: async (url) => down.includes(nameOf(url)) ? new Response("out of credits", { status: 402 }) : answer(nameOf(url)), retryDelayMs: 0 });
		return readiness.selected;
	}
	it.each([[], ["exa"], ["tavily", "brave", "brightdata"], names.filter(name => name !== "diffbot"), names].map(down => [down] as const))(
		"lists healthy providers in rotation order with %j unavailable", async (down: readonly string[]) => {
			expect(await selection(down)).toEqual(names.filter(name => !down.includes(name)));
		},
	);
	it("covers both new backends in the readiness result without leaking keys", async () => {
		const readiness = await probeSearchReadiness(all, { fetch: async (url) => nameOf(url) === "diffbot" ? new Response(`bad ${KEYS.diffbot}`, { status: 401 }) : answer(nameOf(url)), retryDelayMs: 0 });
		expect(readiness.providers.map((p) => p.name)).toEqual([...names, "duckduckgo"]);
		expect(readiness.providers.find((p) => p.name === "diffbot")).toEqual({ name: "diffbot", state: "blocked", cause: "invalid_credentials", status: 401 });
		expect(JSON.stringify(readiness)).not.toMatch(/SECRET|zone_a|https?:/);
	});
});


describe("six-key web_search", () => {
	const run = (tool: ReturnType<typeof createWebSearchTool>, query: string) =>
		tool.execute("c", { query } as never, undefined, undefined, {} as never).then((r) => JSON.parse((r.content[0] as { text: string }).text) as Record<string, any>, (e: Error) => e);
	it("rotates through all six healthy credentialed providers", async () => {
		const { calls } = stub(answer);
		const tool = createWebSearchTool({ ...all, allowDuckDuckGo: true } as never);
		for (const query of ["a", "b", "c", "d", "e", "f"]) {
			const result = await run(tool, query);
			expect(result.results).toHaveLength(1);
			expect(result.results[0].sources).toHaveLength(2);
		}
		expect(calls).toEqual({ exa: 1, tavily: 1, brave: 1, parallel: 1, diffbot: 1, brightdata: 1, duckduckgo: 6 });
	});

	it("blocks brightdata on an outer 403 and stops requesting it", async () => {
		const { calls } = stub((name) => name === "brightdata" ? new Response("forbidden", { status: 403 }) : answer(name));
		const options = { ...onlyNew, credentials: keys({ brightdata: KEYS.brightdata }), allowDuckDuckGo: false };
		const tool = createWebSearchTool(options as never);
		await run(tool, "one"); await run(tool, "two");
		expect(calls.brightdata).toBe(1);
		const readiness = await probeSearchReadiness(options, { fetch: async () => new Response("forbidden", { status: 403 }), retryDelayMs: 0 });
		expect(readiness.providers.find((p) => p.name === "brightdata")).toEqual({ name: "brightdata", state: "blocked", cause: "access_denied", status: 403 });
	});

	it("never lets a key echoed in a provider's error body reach the lane failure, the usage log or the tool result", async () => {
		const directory = mkdtempSync(join(tmpdir(), "redact-"));
		const usageLog = join(directory, "usage.jsonl");
		try {
			stub((name, url, init) => {
				if (name === "diffbot") return new Response(`rejected ${new Headers(init?.headers).get("authorization")} at ${url}`, { status: 500 });
				if (name === "brightdata") return new Response(`rejected ${new Headers(init?.headers).get("authorization")} zone_a ${String(init?.body)}`, { status: 500 });
				return answer(name);
			});
			const tool = createWebSearchTool({ ...onlyNew, usageLog, allowDuckDuckGo: true, duckduckgoEndpoint: ENDPOINTS.duckduckgoEndpoint } as never);
			// The first paid lane depends on the day and session, so two calls on one tool reach both paid lanes on any day.
			const outs = [await run(tool, "one"), await run(tool, "two")];
			const seen = outs.map((out) => JSON.stringify(out instanceof Error ? out.message : out)).join("") + (existsSync(usageLog) ? readFileSync(usageLog, "utf8") : "");
			expect(seen).toContain('"backend":"diffbot"'); // the host log does record the lanes
			expect(seen).toContain('"backend":"brightdata"');
			expect(seen).not.toMatch(/SECRET-dif-5|SECRET-bri-6|rejected|Bearer/);
			const failure = JSON.stringify(await run(createWebSearchTool({ ...onlyNew, allowDuckDuckGo: false } as never), "two"));
			expect(failure).not.toMatch(/SECRET|rejected|Bearer/);
		} finally { rmSync(directory, { recursive: true, force: true }); }
	});
});

vi.mock("../src/provider-http.js", () => ({ fetchProvider: (url: string, init: RequestInit) => globalThis.fetch(url, init), fetchPublic: (url: string, init: RequestInit) => globalThis.fetch(url, init) }));

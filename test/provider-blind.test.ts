import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { registerSearchTools, type ResearchConfiguration, type ResearchOwner } from "../src/host.js";
import { DocumentStore } from "../src/documents.js";
import { SEARCH_BACKEND_NAMES, createWebReadTool, describeSearchBackends } from "../src/web.js";
import { keys } from "./keys.js";

// The guard. Everything the model can see, across fixture runs of every result and error path of this
// package, must be free of any search or read backend name and of price, cost or quota wording. The
// caller may name a site on purpose (reddit, hn, x in `discussions`) and results carry their URLs.

vi.mock("../src/provider-http.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/provider-http.js")>()),
	fetchProvider: async (url: string) => route(url),
	fetchPublic: async (url: string) => route(url),
}));

const BACKENDS = new Set<string>([
	...SEARCH_BACKEND_NAMES,
	...describeSearchBackends({ credentials: keys({ exa: "x", tavily: "x", brave: "x", parallel: "x" }) }).map((backend) => backend.name),
	"serper", // named by the brief; not used by the code, but never allowed either
]);
const FORBIDDEN = new RegExp(`\\b(?:${[...BACKENDS].join("|")})\\b|\\b(?:paid|free|keyless|credits?|quota)\\b`, "i");
const stripUrls = (text: string) => text.replace(/https?:\/\/[^\s"'<>)\]\\]+/g, "");
/** The strings that break the rule, each shown with the word that did it. */
const leaks = (strings: string[]) => strings.flatMap((text) => {
	const match = FORBIDDEN.exec(stripUrls(text));
	return match ? [`${JSON.stringify(match[0])} in ${JSON.stringify(text.slice(Math.max(0, match.index - 40), match.index + 60))}`] : [];
});

interface Hooks {
	/** Mutant: rewrites a registered description. */
	description?: (text: string, name: string) => string;
}

const ENDPOINTS = { exa: "https://exa.example/search", tavily: "https://tavily.example/search", brave: "https://brave.example/search", parallel: "https://parallel.example/search", diffbot: "https://diffbot.example/search", brightdata: "https://brightdata.example/request", duckduckgo: "https://duckduckgo.example/search" };
type Mode = "ok" | "exa-down" | "brave-down" | "all-down" | "hn-ok" | "hn-denied";
let mode: Mode = "ok";
let directory: string;
let logPath: string;

const hit = (n: number) => ({ title: `Source ${n}`, url: `https://docs.example/${n}`, snippet: `evidence ${n}` });
function route(url: string): Response {
	if (mode === "hn-ok") return Response.json({ hits: [{ objectID: "101", _tags: ["comment"], author: "writer", comment_text: "<p>Only the body.</p>", story_title: "A story", parent_id: 100, story_id: 100, created_at: "2026-10-05T00:00:00Z", created_at_i: 1791158400, points: 0 }], page: 0, nbPages: 1, nbHits: 1 });
	if (mode === "hn-denied") return new Response("denied", { status: 403 });
	if (url.includes("duckduckgo.example")) return mode === "all-down" ? new Response("<html>challenge</html>") : new Response(`<a class="result__a" href="https://docs.example/5">Source 5</a><a class="result__snippet" href="#">evidence 5</a>`);
	if (mode === "all-down" || (mode === "exa-down" && url.includes("exa.example")) || (mode === "brave-down" && url.includes("brave.example"))) return new Response(JSON.stringify({ tag: "NO_MORE_CREDITS" }), { status: 402 });
	if (url.includes("exa.example/contents")) return Response.json({ results: [{ id: "https://blocked.example/page", url: "https://blocked.example/page", text: "Recovered page text.", publishedDate: "2020-01-01" }], statuses: [{ id: "https://blocked.example/page", status: "success", source: "crawled" }] });
	if (url.includes("exa.example")) return Response.json({ results: [{ ...hit(1), highlights: ["evidence 1"], publishedDate: "2020-01-02" }] });
	if (url.includes("tavily.example")) return Response.json({ results: [{ title: "Source 2", url: "https://docs.example/2", content: "evidence 2" }] });
	if (url.includes("brave.example")) return Response.json({ web: { results: [{ title: "Source 3", url: "https://docs.example/3", description: "evidence 3", page_age: "2026-01-01T00:00:00" }] } });
	if (url.includes("parallel.example")) return Response.json({ results: [{ title: "Source 4", url: "https://docs.example/4", excerpts: ["evidence 4"] }] });
	if (url.includes("diffbot.example")) return Response.json({ search_results: [{ pageUrl: "https://docs.example/6", title: "Source 6", content: "evidence 6", score: 0.9, date: "2026-01-02" }] });
	if (url.includes("brightdata.example")) return Response.json({ status_code: 200, headers: {}, body: { organic: [{ link: "https://docs.example/7", title: "Source 7", description: "evidence 7" }] } });
	return new Response("unexpected", { status: 500 });
}

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "t18-guard-"));
	logPath = join(directory, "usage.jsonl");
	mode = "ok";
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(directory, { recursive: true, force: true }); });

const configuration = (): ResearchConfiguration => ({
	search: {
		credentials: { exa: () => "k-exa-1", tavily: () => "k-tav-2", brave: () => "k-bra-3", parallel: () => "k-par-4", diffbot: () => "k-dif-5", brightdata: () => "k-bri-6" },
		brightdataZone: "zone-1",
		allowDuckDuckGo: true, usageLog: logPath,
		exaEndpoint: ENDPOINTS.exa, tavilyEndpoint: ENDPOINTS.tavily, braveEndpoint: ENDPOINTS.brave, parallelEndpoint: ENDPOINTS.parallel, diffbotEndpoint: ENDPOINTS.diffbot, brightdataEndpoint: ENDPOINTS.brightdata, duckduckgoEndpoint: ENDPOINTS.duckduckgo,
	},
	exaRead: { endpoint: "https://exa.example/contents", credential: () => "k-exa-1" },
});

/** Everything the model could see from one registered host: what it is told, and what each run returns. */
async function collect(hooks: Hooks = {}): Promise<string[]> {
	const seen: string[] = [];
	const add = (...values: unknown[]) => { for (const value of values) if (value !== undefined && value !== null) seen.push(typeof value === "string" ? value : JSON.stringify(value)); };
	const tools = new Map<string, ToolDefinition<any, any>>();
	const owners: ResearchOwner[] = [];
	const register = (config?: ResearchConfiguration) => {
		const registered = new Map<string, ToolDefinition<any, any>>();
		owners.push(registerSearchTools({
			registerTool: (tool: ToolDefinition<any, any>) => registered.set(tool.name, hooks.description ? { ...tool, description: hooks.description(tool.description, tool.name) } : tool),
			on: () => {},
		} as unknown as ExtensionAPI, config));
		return registered;
	};
	try {
		// What the model is told: bound host and plain Pi (environment keys) registrations.
		vi.stubEnv("EXA_API_KEY", "k-exa-1"); vi.stubEnv("TAVILY_API_KEY", "k-tav-2");
		for (const registered of [register(configuration()), register()]) for (const tool of registered.values()) {
			add(tool.name, tool.label, tool.description, (tool as { promptSnippet?: string }).promptSnippet, (tool as { promptGuidelines?: string[] }).promptGuidelines, tool.parameters);
		}
		for (const [name, tool] of register(configuration())) tools.set(name, tool);
		const call = async (name: string, input: unknown) => {
			try {
				const result = await tools.get(name)!.execute("guard", input as never, undefined, undefined, undefined!);
				add(result.content.map((block: { type: string; text?: string }) => block.type === "text" ? block.text : undefined), (result as { structuredContent?: unknown }).structuredContent, result.details);
				return result;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				add(message);
				return undefined;
			}
		};
		// Exercise the full rotation before testing denials and provider-free failure text.
		const ok = await call("web_search", { query: "retry safely" });
		await call("web_search", { queries: ["a", "b", "c"], include_domains: ["docs.example"], exclude_domains: ["spam.example"], freshness: "week", limit: 3 });
		for (const query of ["third", "fourth", "fifth", "sixth"]) await call("web_search", { query });
		mode = "exa-down";
		for (let n = 0; n < 6; n++) await call("web_search", { query: "first credential failure" });
		mode = "brave-down";
		for (let n = 0; n < 5; n++) await call("web_search", { query: "second credential failure" });
		mode = "all-down";
		await call("web_search", { query: "everything down" });
		mode = "ok";
		// Rejections before any request.
		await call("web_search", { query: "x", queries: ["y"] });
		await call("web_search", { query: "x", discussions: { platform: "x" } });
		await call("web_search", { query: "x", discussions: { platform: "reddit", type: "stories" } });
		await call("web_search", { query: "x", discussions: { platform: "hn", pages: 4 } });
		await call("web_search", { queries: ["a".repeat(1900), "b".repeat(1900)], max_chars: 2000 });
		// Discussions.
		mode = "hn-ok";
		const hn = await call("web_search", { query: "body only", discussions: { platform: "hn", type: "comments" } });
		expect(JSON.stringify(hn?.details)).toContain("Only the body.");
		mode = "hn-denied";
		await call("web_search", { query: "body only", discussions: { platform: "hn" } });
		mode = "ok";
		// Local follow-ups on a search snapshot, and rejected reads.
		const documentId = (ok?.details as { document_id?: string } | undefined)?.document_id;
		if (documentId) {
			await call("web_read", { document_id: documentId });
			await call("web_read", { document_id: documentId, metadata: "full" });
			await call("web_crawl", { mode: "discover", document_id: documentId });
		}
		await call("web_read", { document_id: "expired" });
		await call("web_read", {});
		await call("web_read", { url: "http://localhost/" });

		// web_read: direct, recovered by the host after a block, and failing after a block.
		const fetch404 = async () => new Response("denied", { status: 403, statusText: "Forbidden" });
		const direct = async () => new Response("Direct page text. ".repeat(40), { headers: { "content-type": "text/plain" } });
		const image = async () => new Response("png", { headers: { "content-type": "image/png" } });
		const read = (fetchImpl: () => Promise<Response>, input: unknown) => createWebReadTool(undefined, fetchImpl as never, new DocumentStore(), undefined, undefined, { credentials: keys({ exa: "k-exa-1" }), exaContentsEndpoint: "https://exa.example/contents", usageLog: logPath }) // the stubbed contents endpoint makes the recovered page a real successful fallback result
			.execute("guard-read", input as never, undefined, undefined, {} as never).then(
				(result) => { add(result.content.map((block: { type: string; text?: string }) => block.type === "text" ? block.text : undefined), result.details); },
				(error: Error) => { add(error.message); });
		await read(direct, { url: "https://docs.example/page" });
		await read(fetch404, { url: "https://blocked.example/page" });
		mode = "all-down";
		await read(fetch404, { url: "https://blocked.example/page" });
		await read(image, { url: "https://docs.example/image" });
	} finally {
		await Promise.all(owners.map((owner) => owner.shutdown()));
	}
	return seen;
}

describe("provider-blind guard", () => {
	it("finds no backend name or price wording in anything the model can see", async () => {
		const strings = await collect();
		expect(strings.length).toBeGreaterThan(60); // the fixture runs really happened
		// The successful web_read fallback (a stubbed contents endpoint) is among the collected strings, so its provenance is guarded too.
		expect(strings.some((text) => text.includes("Recovered page text."))).toBe(true);
		expect(leaks(strings)).toEqual([]);
	});

	it("the same runs do reach the backends: attribution lives only in the host log", async () => {
		await collect();
		const records = existsSync(logPath) ? readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
		const lanes = records.filter((record) => record.type === "lane");
		for (const name of ["exa", "tavily", "brave", "parallel", "diffbot", "brightdata", "duckduckgo", "hn"]) expect(lanes.some((lane) => lane.backend === name), name).toBe(true);
		// One fallback answered through the stubbed contents endpoint; the other failed (402). Both were sent.
		expect(records.filter((record) => record.type === "read_fallback").map((record) => [record.backend, record.kind, record.sent, record.outcome])).toEqual([
			["exa", "paid", true, "answered"], ["exa", "paid", true, "failed"],
		]);
		expect(lanes.every((lane) => typeof lane.sent === "boolean")).toBe(true);
		// The exact counting rule for a driver: paid requests are records with kind "paid" and sent true.
		expect(records.filter((record) => record.kind === "paid" && record.sent === true).length).toBeGreaterThan(0);
		expect(records.filter((record) => record.type === "search").length).toBeGreaterThanOrEqual(5);
		expect(readFileSync(logPath, "utf8")).not.toMatch(/k-(?:exa|tav|bra|par|dif|bri)-/);
	});

	it("mutant 1: a backend name re-added to a description makes the guard fail", async () => {
		const strings = await collect({ description: (text, name) => name === "web_search" ? `${text} Default uses the eligible paid pair.` : text });
		const found = leaks(strings);
		expect(found.length).toBeGreaterThan(0);
		expect(found.join("\n")).toMatch(/paid/);
		const named = await collect({ description: (text, name) => name === "web_search" ? `${text} Backed by Exa and Tavily.` : text });
		expect(leaks(named).join("\n")).toMatch(/Exa|Tavily/i);
	});

	// Mutant 2 changes the package SOURCE: a copy of src/web.ts with one error string rewritten is loaded in place
	// of the real module (relative imports point back at the real src, so the stubbed transport is shared), and the
	// error a caller would see is collected from it. The unmutated copy is the control for the harness itself.
	const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
	async function errorFromWebSource(mutate: (source: string) => string): Promise<string> {
		const original = readFileSync(join(SRC, "web.ts"), "utf8");
		const mutated = mutate(original);
		const folder = mkdtempSync(join(dirname(SRC), "test", ".mutant-"));
		const file = join(folder, "web.ts");
		try {
			mkdirSync(folder, { recursive: true });
			writeFileSync(file, mutated.replace(/(\bfrom\s+|\bimport\s*\(\s*)(["'])(\.{1,2}\/[^"']+)\2/g, (_all, lead: string, quote: string, spec: string) => `${lead}${quote}${join(SRC, spec)}${quote}`));
			const { createWebSearchTool } = await import(/* @vite-ignore */ file) as typeof import("../src/web.js");
			mode = "all-down";
			const search = createWebSearchTool({
				credentials: { exa: () => "k-exa-1", tavily: () => "k-tav-2", brave: () => "k-bra-3", parallel: () => "k-par-4" },
				allowDuckDuckGo: true, exaEndpoint: ENDPOINTS.exa, tavilyEndpoint: ENDPOINTS.tavily, braveEndpoint: ENDPOINTS.brave, parallelEndpoint: ENDPOINTS.parallel, duckduckgoEndpoint: ENDPOINTS.duckduckgo,
			});
			try { await search.execute("guard-mutant", { query: "everything down" } as never, undefined, undefined, {} as never); }
			catch (error) { return error instanceof Error ? error.message : String(error); }
			throw new Error("the search was expected to fail");
		} finally { rmSync(folder, { recursive: true, force: true }); }
	}
	const LITERAL = "search is temporarily unavailable; retry after";

	it("mutant 2 control: the unmutated source copy emits only the generic message", async () => {
		expect(readFileSync(join(SRC, "web.ts"), "utf8")).toContain(LITERAL);
		const message = await errorFromWebSource((source) => source);
		expect(message).toMatch(/^search is temporarily unavailable; retry after \d+ s$/);
		expect(leaks([message])).toEqual([]);
	});

	it("mutant 2: a backend name re-added to an error string in the source makes the guard fail", async () => {
		const message = await errorFromWebSource((source) => {
			const mutated = source.replace(LITERAL, "search is temporarily unavailable (exa and duckduckgo failed); retry after");
			expect(mutated).not.toBe(source); // the mutation really changed the source
			return mutated;
		});
		expect(message).toContain("exa and duckduckgo failed");
		const found = leaks([message]);
		expect(found.length).toBeGreaterThan(0);
		expect(found.join("\n")).toMatch(/exa|duckduckgo/);
	});

	it("the guard ignores URLs and the sites a caller names on purpose", () => {
		expect(leaks(['{"url":"https://exa.ai/docs/free-plan?quota=1"}', "Search reddit, hn or x discussions", '{"platform":"hn"}'])).toEqual([]);
		expect(leaks(["uses the free plan"])).toHaveLength(1);
		expect(leaks(["Request failed: 429"])).toEqual([]);
	});
});

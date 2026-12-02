import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { DocumentStore } from "../src/documents.js";
import { createWebSearchTool } from "../src/web.js";
import { keys } from "./keys.js";

// Every provider dispatch in this file is replaced before tool construction.
vi.mock("../src/provider-http.js", () => ({
	fetchProvider: (url: string, init: RequestInit) => globalThis.fetch(url, init),
}));
afterEach(() => { vi.unstubAllGlobals(); });

const fakeKey = "audit-synthetic-key-4827";
// The keyless lane has its own tests; here only the paid dispatch is counted.
const options = { credentials: keys({ exa: fakeKey, tavily: fakeKey, brave: fakeKey, parallel: fakeKey }), allowDuckDuckGo: false };
const logDirectory = mkdtempSync(join(tmpdir(), "t18-robust-"));
afterAll(() => rmSync(logDirectory, { recursive: true, force: true }));
const laneLog = (path: string): any[] => readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(record => record.type === "lane");
const startsLike = (text: string, queryIndex: number) => ["exa", "tavily"].some(name => { const prefix = `${name} q${queryIndex}`; return text.startsWith(prefix.slice(0, text.length)); });
const providers = ["exa", "tavily", "brave", "parallel"] as const;
const execute = (tool: ReturnType<typeof createWebSearchTool>, input: any) => tool.execute("audit", input, undefined, undefined, {} as never);

describe("generated batched search journeys", () => {
	it.each(Array.from({ length: 100 }, (_, seed) => seed))("bounds and attributes mixed provider answers for seed %i", async seed => {
		const queries = ["q0", "q1", "q2"], budget = [2000, 2500, 4000, 12000][seed % 4]!;
		const snippetBudget = [100, 101, 400, 4000][Math.floor(seed / 4) % 4]!;
		const limits = [1, 4, 8], limit = limits[Math.floor(seed / 16) % 3]!;
		const store = new DocumentStore();
		let active = 0, peak = 0;
		const dispatch = vi.fn(async (url: string, init: RequestInit) => {
			active++; peak = Math.max(peak, active);
			try {
				await Promise.resolve();
				const provider = url.includes("tavily") ? "tavily" : "exa";
				const queryIndex = Number(JSON.parse(String(init.body)).query.slice(1));
				if (provider === "exa" && queryIndex === seed % 3 && seed % 5 === 0)
					return new Response("temporary fault " + fakeKey, { status: 503 });
				const results = Array.from({ length: limit }, (_, rank) => {
					const sourceUrl = rank % 4 === 1 ? "https://blocked.allowed.test/x" : rank % 4 === 2 ? "https://outside.test/x" : `https://allowed.test/${rank}`;
					const snippet = `${provider} q${queryIndex}: caveat ${seed}; quoted "value" \\ path; İßé🧪. `.repeat(1 + (seed * 17 + rank) % 50);
					return { url: sourceUrl, title: `Title ${rank} ${fakeKey} ` + "Long title. ".repeat(seed % 40), content: snippet, highlights: [snippet] };
				});
				return Response.json({ results });
			} finally { active--; }
		});
		vi.stubGlobal("fetch", dispatch);
		const usageLog = join(logDirectory, `u-${seed}.jsonl`);
		const result = await execute(createWebSearchTool({ credentials: keys({ exa: fakeKey, tavily: fakeKey }), allowDuckDuckGo: false, usageLog }, store), {
			queries, limit, max_chars: budget, snippet_chars: snippetBudget,
			include_domains: ["allowed.test"], exclude_domains: ["blocked.allowed.test"], freshness: "week",
		});
		const details = result.details as any, output = result.content[0];
		const lanes = laneLog(usageLog);
		expect(output.type).toBe("text");
		if (output.type !== "text") throw new Error("Missing search JSON");
		expect(output.text.length).toBeLessThanOrEqual(budget);
		expect(JSON.parse(output.text)).toEqual(details);
		expect(output.text).not.toContain(fakeKey);
		expect(dispatch).toHaveBeenCalledTimes(lanes.length);
		expect(peak).toBeLessThanOrEqual(3);
		expect(active).toBe(0);
		expect(lanes).toHaveLength(lanes.some(lane => lane.outcome === "failed") ? 4 : 3);
		expect(details.freshness_verified).toBe(false);
		expect(new Set(details.results.map((row: any) => row.url)).size).toBe(details.results.length);
		expect(details.results.length).toBeLessThanOrEqual(limit);
		for (const row of details.results) {
			expect(new URL(row.url).hostname).toBe("allowed.test");
			expect(row.title.length).toBeLessThanOrEqual(300);
			expect(startsLike(row.snippet, row.query_index)).toBe(true);
			expect(row.snippet.length + (row.additional_snippets ?? []).reduce((n: number, item: any) => n + item.snippet.length, 0)).toBeLessThanOrEqual(snippetBudget);
			for (const excerpt of row.additional_snippets ?? []) {
				expect(excerpt.source_indices.length).toBeGreaterThan(0);
				for (const index of excerpt.source_indices) {
					const source = row.sources[index];
					expect(source.query_index).toBeGreaterThanOrEqual(0);
					expect(source.query_index).toBeLessThan(3);
					expect(startsLike(excerpt.snippet, source.query_index)).toBe(true);
				}
			}
		}
		for (const lane of lanes) {
			const failed = lane.backend === "exa" && lane.query_index === seed % 3 && seed % 5 === 0;
			expect(lane.outcome).toBe(failed ? "failed" : "answered");
			expect(lane.candidate_count).toBe(failed ? 0 : limit);
			expect(lane.admitted_count).toBe(failed ? 0 : details.results.length);
		}
		const retained = store.read(details.document_id, { max_chars: 200_000 });
		expect(JSON.stringify(retained)).not.toContain(fakeKey);
		expect(retained.sources_verified).toBe(false);
		expect(retained.text).not.toContain("https://outside.test");
		expect(retained.text).not.toContain("https://blocked.allowed.test");
		expect(dispatch).toHaveBeenCalledTimes(lanes.length);
		store.clear();
	});
});

describe("provider failure shapes and pre-dispatch rejection", () => {
	it.each(providers.flatMap(provider => ["malformed", "null", "missing", "wrong_array", "no_usable_urls"].map(shape => ({ provider, shape }))))("refuses $provider $shape as an answer", async ({ provider, shape }) => {
		const payload = shape === "malformed" ? '{"broken":' : JSON.stringify(shape === "null" ? null : shape === "missing" ? {} : provider === "brave" ? { web: { results: shape === "wrong_array" ? {} : [{ url: 2 }] } } : { results: shape === "wrong_array" ? {} : [{ url: 2 }] });
		const dispatch = vi.fn(async () => new Response(payload)); vi.stubGlobal("fetch", dispatch);
		const result = await execute(createWebSearchTool({ credentials: keys({ [provider]: fakeKey }), allowDuckDuckGo: false }), { query: "q" }).catch(error => error);
		expect(result).toBeInstanceOf(Error);
		expect(result.message).toBe("search is temporarily unavailable; retry after 30 s");
		expect(result.message).not.toContain(fakeKey);
		expect(dispatch).toHaveBeenCalledTimes(1);
	});
	it("rejects conflicting scopes, invalid limits and unaffordable metadata before dispatch", async () => {
		const dispatch = vi.fn(); vi.stubGlobal("fetch", dispatch);
		const tool = createWebSearchTool(options);
		for (const input of [
			{ query: "q", queries: ["r", "s", "t"] }, { queries: ["q", "q"] }, { query: " " },
			{ query: "q", discussions: { platform: "x" } }, { query: "q", discussions: { platform: "reddit", type: "stories" } },
			{ query: "q", max_chars: 1999 }, { query: "q", limit: 0 }, { query: "q", snippet_chars: 99 },
			{ query: "q", include_domains: ["https://allowed.test/path"] },
			{ queries: ["a".repeat(1000), "b".repeat(1000)], max_chars: 2000 },
		]) await expect(execute(tool, input)).rejects.toThrow();
		expect(dispatch).not.toHaveBeenCalled();
	});
});

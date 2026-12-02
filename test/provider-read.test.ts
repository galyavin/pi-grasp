import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Check } from "typebox/value";
import { DocumentStore } from "../src/documents.js";
import { BATCH_READ_CALL_ID, createWebReadTool } from "../src/web.js";
import { keys } from "./keys.js";
import { createWebCrawlTool } from "../src/web-crawl.js";

// web_read has no provider choice. When a direct read fails, the host may acquire the page text
// another way; the caller sees one provider-free result, or the direct failure.

const NAMES = /\b(?:exa|tavily|brave|parallel|duckduckgo|serper)\b|\bpaid\b|\bfree\b|\bkeyless\b|\bcredits?\b|\bquota\b/i;
const url = "https://example.com/guide";
const invoke = async (tool: any, input: any, signal?: AbortSignal): Promise<any> => (await tool.execute("read-call", input, signal)).details;
const json = (payload: unknown) => new Response(JSON.stringify(payload));
const blocked = () => vi.fn(async () => new Response("denied", { status: 403, statusText: "Forbidden" }));
let directory: string, logPath: string;
const tool = (key = "test-key", direct = blocked()) => createWebReadTool(undefined, direct, new DocumentStore(), undefined, undefined, { credentials: keys({ exa: key }), usageLog: logPath });
const log = (): Array<Record<string, any>> => existsSync(logPath) ? readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "t18-read-")); logPath = join(directory, "usage.jsonl"); });
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); rmSync(directory, { recursive: true, force: true }); });

describe("host fallback reading", () => {
	it("offers the caller no provider choice and no backend wording", () => {
		const read = tool();
		expect(Check(read.parameters, { url, provider: "exa" })).toBe(false);
		expect(`${read.name}\n${read.description}\n${JSON.stringify(read.parameters)}`).not.toMatch(NAMES);
	});

	it("recovers a blocked page, retaining text, qualification, source identity and spans without refetch", async () => {
		const source = "# Policy\n\n" + "Introduction. ".repeat(100) + "\n\nRetry safely, except for non-idempotent writes.\n\n```js\nretry();\n```\n";
		const fetch = vi.fn(async (_url, init) => {
			expect(init.redirect).toBe("error");
			expect(JSON.parse(init.body)).toEqual({ urls: [url], text: true, maxAgeHours: 0, livecrawlTimeout: 10000 });
			return json({ results: [{ id: url, url: "https://example.com/v2", text: source, publishedDate: "2020-01-01" }], statuses: [{ id: url, status: "success", source: "crawled" }], costDollars: { total: 0.001 } });
		});
		vi.stubGlobal("fetch", fetch);
		const read = tool();
		const first = await invoke(read, { url, find_text: "Retry safely", max_chars: 500 });
		expect(first.acquisition).toBe("fallback"); expect(first.extraction).toBe("fallback_text");
		expect(first.url).toBe(url); expect(first.final_url).toBeUndefined();
		expect(first.provider).toMatchObject({ source_url: "https://example.com/v2", reported_source: "crawled", reported_crawl_time: null, reported_published_date: "2020-01-01", freshness_verified: false, source_version: null, layout_verified: false, page_mapping: "unavailable" });
		expect(first.provider).not.toHaveProperty("name"); expect(first.provider).not.toHaveProperty("estimated_cost_usd"); expect(first.provider).not.toHaveProperty("result_id");
		expect(JSON.stringify(first)).not.toMatch(NAMES);
		expect(first.text.length).toBeLessThanOrEqual(500); expect(first.text).toContain("except for non-idempotent writes");
		const span = first.spans[0];
		const expanded = await invoke(read, { document_id: first.document_id, offset: span.start, end_offset: span.end });
		expect(expanded.text).toBe(source.slice(span.start, span.end));
		expect(expanded.provider).toEqual(first.provider);
		expect((await invoke(read, { document_id: first.document_id })).text).toBe(source);
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("keeps missing versus cached source information distinct", async () => {
		vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json({ results: [{ url, text: "page" }] }))
			.mockResolvedValueOnce(json({ results: [{ url, text: "page" }], statuses: [{ id: url, status: "success", source: "cached" }] })));
		const read = tool();
		expect((await invoke(read, { url })).provider).toMatchObject({ reported_status: null, reported_source: null, reported_crawl_time: null, freshness_verified: false });
		expect((await invoke(read, { url })).provider).toMatchObject({ reported_source: "cached", freshness_verified: false });
	});

	it("records each paid fallback request in the host log, and nothing else", async () => {
		vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json({ results: [{ url, text: "page" }] })).mockResolvedValueOnce(new Response("down", { status: 500 })));
		const read = tool();
		await invoke(read, { url });
		await expect(invoke(read, { url })).rejects.toThrow("Request failed: 403");
		expect(log().map((r) => [r.type, r.backend, r.kind, r.sent, r.outcome])).toEqual([["read_fallback", "exa", "paid", true, "answered"], ["read_fallback", "exa", "paid", true, "failed"]]);
		expect(log().every((r) => r.tool === "web_read" && typeof r.ms === "number")).toBe(true);
	});

	describe("which failures may take the paid fallback", () => {
		const status = (code: number, statusText: string) => vi.fn(async () => new Response("x", { status: code, statusText }));
		const answering = () => { const fetch = vi.fn(async () => json({ results: [{ url, text: "recovered page" }] })); vi.stubGlobal("fetch", fetch); return fetch; };

		it("sends no paid request for a missing page (404, 410) or a policy refusal", async () => {
			const fetch = answering();
			const refused = vi.fn(async () => { throw new Error("web_read destination is not publicly routable"); });
			for (const direct of [status(404, "Not Found"), status(410, "Gone"), status(400, "Bad Request"), refused]) {
				await expect(invoke(tool("test-key", direct), { url })).rejects.toThrow();
			}
			expect(fetch).not.toHaveBeenCalled();
			expect(log()).toEqual([]);
		});

		it("falls back when the direct read never got a page: HTTP 5xx, a network error, a DNS error or a timeout", async () => {
			const reset = vi.fn(async () => { throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) }); });
			const dns = vi.fn(async () => { throw Object.assign(new Error("getaddrinfo ENOTFOUND flaky.example"), { code: "ENOTFOUND" }); });
			const timeout = vi.fn(async () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); });
			const slow = vi.fn(async () => { throw new Error("web_read request timed out"); });
			for (const direct of [status(500, "Internal Server Error"), status(502, "Bad Gateway"), status(503, "Unavailable"), reset, dns, timeout, slow]) {
				const fetch = answering();
				const details = await invoke(tool("test-key", direct), { url });
				expect(details.acquisition).toBe("fallback");
				expect(fetch).toHaveBeenCalledTimes(1);
			}
			expect(log().length).toBe(7);
			expect(log().every((r) => r.sent === true && r.outcome === "answered")).toBe(true);
		});

		it("reports the direct failure when a 5xx page cannot be recovered either", async () => {
			vi.stubGlobal("fetch", vi.fn(async () => new Response("down", { status: 500 })));
			await expect(invoke(tool("test-key", status(503, "Unavailable")), { url })).rejects.toThrow("Request failed: 503");
			expect(log().map((r) => [r.sent, r.outcome])).toEqual([[true, "failed"]]);
		});

		it("does not fall back when the caller cancels a read that was failing", async () => {
			const fetch = answering();
			const controller = new AbortController();
			const direct = vi.fn(async () => { controller.abort(new Error("caller cancelled")); throw new TypeError("fetch failed"); });
			await expect(invoke(tool("test-key", direct), { url }, controller.signal)).rejects.toThrow("fetch failed"); // the direct failure stands; the cancel stops the fallback
			expect(fetch).not.toHaveBeenCalled();
			expect(log()).toEqual([]);
		});

		it("sends nothing for a 5xx page when no credential is available", async () => {
			const fetch = answering();
			await expect(invoke(tool("", status(503, "Unavailable")), { url })).rejects.toThrow("Request failed: 503");
			expect(fetch).not.toHaveBeenCalled();
		});

		it("falls back for a blocked or denied read: 403, 429, or a page that needs a browser", async () => {
			const shell = vi.fn(async () => new Response("<html><head><title>App</title></head><body><div id=\"root\"></div></body></html>", { headers: { "content-type": "text/html" } }));
			for (const direct of [status(403, "Forbidden"), status(429, "Too Many Requests"), shell]) {
				const fetch = answering();
				const details = await invoke(tool("test-key", direct), { url });
				expect(details.acquisition).toBe("fallback");
				expect(fetch).toHaveBeenCalledTimes(1);
			}
			expect(log().map((r) => [r.sent, r.outcome])).toEqual([[true, "answered"], [true, "answered"], [true, "answered"]]);
		});

		it("never takes the fallback for the reads web_crawl makes", async () => {
			const fetch = answering();
			await expect(tool("test-key", blocked()).execute(BATCH_READ_CALL_ID, { url } as never, undefined, undefined, undefined as never)).rejects.toThrow("Request failed: 403");
			expect(fetch).not.toHaveBeenCalled();
			expect(log()).toEqual([]);
		});

		it("sends no paid request for a crawl over dead, blocked or failing pages", async () => {
			const fetch = answering();
			for (const code of [404, 403, 503]) {
				const store = new DocumentStore();
				const direct = status(code, code === 404 ? "Not Found" : code === 403 ? "Forbidden" : "Unavailable");
				const read = createWebReadTool(undefined, direct, store, undefined, undefined, { credentials: keys({ exa: "test-key" }), usageLog: logPath });
				const crawl = createWebCrawlTool(store, async (input, signal) => (await read.execute(BATCH_READ_CALL_ID, input as never, signal, undefined, undefined as never)).details as never);
				await crawl.execute("crawl-call", { mode: "read", urls: ["https://example.com/a", "https://example.com/b", "https://example.com/c"] } as never, undefined, undefined, undefined as never).catch(() => undefined);
				expect(direct).toHaveBeenCalledTimes(3); // the crawl really tried each page
			}
			expect(fetch).not.toHaveBeenCalled();
			expect(log()).toEqual([]);
		});

		it("is wired in the host: web_crawl reads through the batch id that disables the fallback", () => {
			expect(readFileSync(new URL("../src/host.ts", import.meta.url), "utf8")).toContain("webRead.execute(BATCH_READ_CALL_ID");
		});

		it("logs a fallback request that was sent even when the caller aborts before the answer is used", async () => {
			const controller = new AbortController();
			vi.stubGlobal("fetch", vi.fn(async () => { controller.abort(new Error("caller cancelled")); return json({ results: [{ url, text: "recovered page" }] }); }));
			await expect(invoke(tool(), { url }, controller.signal)).rejects.toThrow("caller cancelled");
			expect(log()).toEqual([expect.objectContaining({ type: "read_fallback", kind: "paid", sent: true, failure: "aborted" })]);
		});
	});

	it("reports the direct failure, not the fallback's, when the fallback cannot help", async () => {
		const entry = { url, text: "evidence" };
		const payloads = [
			{ results: [{ ...entry, url: "https://other.example" }] },
			{ results: [entry, entry] },
			{ results: [entry], statuses: [{ id: url, status: "error" }] },
			{ results: [entry], statuses: [{ id: url, status: "success" }, { id: url, status: "success" }] },
			{ results: [{ url, text: "" }] },
			{ results: [{ id: url, url: "http://127.0.0.1", text: "private" }] },
			{ results: [{ id: url, url: "https://localhost.localdomain/", text: "private" }] },
		];
		const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
		for (const payload of payloads) {
			fetch.mockResolvedValueOnce(json(payload));
			const message = await invoke(tool(), { url }).then(() => "", (error: Error) => error.message);
			expect(message).toBe("Request failed: 403 Forbidden");
		}
		expect(fetch).toHaveBeenCalledTimes(payloads.length);
	});

	it("logs a page the fallback could not fetch as not retrieved, and a wrong answer as no unique result", async () => {
		const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
		fetch.mockResolvedValueOnce(json({ results: [], statuses: [{ id: url, status: "error", error: { tag: "CRAWL_LIVECRAWL_TIMEOUT", httpStatusCode: 523 } }] }));
		fetch.mockResolvedValueOnce(json({ results: [{ url: "https://other.example", text: "evidence" }], statuses: [{ id: "https://other.example", status: "success" }] }));
		for (let i = 0; i < 2; i++) await expect(invoke(tool(), { url })).rejects.toThrow("Request failed: 403 Forbidden");
		expect(log().map((r) => r.failure)).toEqual(["fallback did not retrieve the requested source", "fallback returned no unique result for the requested URL"]);
	});

	it("does not fall back for reads it cannot honour, refusals, private shapes or a missing credential", async () => {
		const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
		for (const input of [{ url, pages: [1] }, { url, content_mode: "full" }, { url, ocr: "always", pages: [1] }, { url, include_images: true, pages: [1] }]) {
			await expect(invoke(tool(), input)).rejects.toThrow();
		}
		await expect(invoke(tool(""), { url })).rejects.toThrow("Request failed: 403");
		await expect(invoke(tool(), { url: "http://localhost/" })).rejects.toThrow();
		const image = vi.fn(async () => new Response("png", { headers: { "content-type": "image/png" } }));
		await expect(invoke(tool("test-key", image), { url })).rejects.toThrow("does not support media type");
		expect(fetch).not.toHaveBeenCalled();
	});

	it("keeps ordinary reads on the direct route even when a credential is available", async () => {
		const other = vi.fn(); vi.stubGlobal("fetch", other);
		const direct = vi.fn(async () => new Response("direct evidence", { headers: { "content-type": "text/plain" } }));
		expect((await invoke(tool("test-key", direct), { url })).acquisition).toBe("static");
		expect(direct).toHaveBeenCalledTimes(1); expect(other).not.toHaveBeenCalled(); expect(log()).toEqual([]);
	});

	it("cancels an oversized fallback response and keeps the direct failure", async () => {
		const cancel = vi.fn();
		vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("x".repeat(4_000_001))); }, cancel }))));
		await expect(invoke(tool(), { url })).rejects.toThrow("Request failed: 403");
		expect(cancel).toHaveBeenCalledTimes(1);
	});

	it("joins caller cancellation and never echoes a credential", async () => {
		const controller = new AbortController();
		vi.stubGlobal("fetch", vi.fn(async (_url, init) => new Promise((_resolve, reject) => {
			init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
			controller.abort(new Error("caller cancelled"));
		})));
		await expect(invoke(tool(), { url }, controller.signal)).rejects.toThrow("caller cancelled");
		vi.stubGlobal("fetch", vi.fn(async () => new Response("test-key is invalid JSON")));
		await expect(invoke(tool(), { url })).rejects.not.toThrow("test-key");
	});
});

vi.mock("../src/provider-http.js", () => ({ fetchProvider: (url: string, init: RequestInit) => globalThis.fetch(url, init), fetchPublic: (url: string, init: RequestInit) => globalThis.fetch(url, init) }));

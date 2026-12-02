import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { probeSearchReadiness } from "../src/host.js";
import { keys } from "./keys.js";
import { assertDirectTransport } from "../src/provider-http.js";

type Name = "exa" | "tavily" | "brave" | "parallel" | "duckduckgo";
const ENDPOINTS = {
	exaEndpoint: "https://exa.example/search",
	tavilyEndpoint: "https://tavily.example/search",
	braveEndpoint: "https://brave.example/search",
	parallelEndpoint: "https://parallel.example/search",
	duckduckgoEndpoint: "https://duckduckgo.example/search",
};
const KEYS = { exa: "SECRET-exa-0001", tavily: "SECRET-tavily-0002", brave: "SECRET-brave-0003", parallel: "SECRET-parallel-0004" };
const all = { ...ENDPOINTS, credentials: keys(KEYS) };
const nameOf = (url: string): Name =>
	url.includes("exa.example") ? "exa" : url.includes("tavily.example") ? "tavily" : url.includes("brave.example") ? "brave" : url.includes("parallel.example") ? "parallel" : "duckduckgo";

function answer(name: Name): Response {
	const result = { title: "T", url: "https://x.example/p" };
	if (name === "exa") return new Response(JSON.stringify({ results: [{ ...result, highlights: ["s"] }] }));
	if (name === "tavily") return new Response(JSON.stringify({ results: [{ ...result, content: "s" }] }));
	if (name === "brave") return new Response(JSON.stringify({ web: { results: [{ ...result, description: "s" }] } }));
	if (name === "parallel") return new Response(JSON.stringify({ results: [{ ...result, excerpts: ["s"] }] }));
	return new Response(`<a class="result__a" href="${result.url}">T</a><a class="result__snippet" href="#">s</a>`, { headers: { "content-type": "text/html" } });
}
type Handler = (name: Name, attempt: number) => Response;
function probe(handler: Handler, options: Record<string, unknown> = all) {
	const calls: Record<Name, number> = { exa: 0, tavily: 0, brave: 0, parallel: 0, duckduckgo: 0 };
	const fetch = async (url: string) => {
		const name = nameOf(url);
		return handler(name, ++calls[name]);
	};
	return { calls, run: () => probeSearchReadiness(options, { fetch, retryDelayMs: 0 }) };
}
const healthy: Handler = (name) => answer(name);
const state = (r: Awaited<ReturnType<typeof probeSearchReadiness>>, name: string) => r.providers.find((p) => p.name === name);

describe("probeSearchReadiness", () => {
	it("rejects 0.2.x calls without credentials with a migration message, and keeps the keyless check", async () => {
		const untyped = probeSearchReadiness as (...args: unknown[]) => ReturnType<typeof probeSearchReadiness>;
		await expect(untyped()).rejects.toThrow("requires `credentials` resolvers since 0.3.0");
		await expect(untyped({ exaApiKey: KEYS.exa })).rejects.toThrow("requires `credentials` resolvers since 0.3.0");
		const r = await probe(healthy, { ...ENDPOINTS, credentials: {} }).run();
		expect(r.selected).toEqual([]);
		expect(state(r, "exa")).toEqual({ name: "exa", state: "blocked", cause: "no key" });
		expect(state(r, "duckduckgo")).toEqual({ name: "duckduckgo", state: "ok" });
	});

	it("is ready with every provider healthy and lists working credentialed providers in order", async () => {
		const p = probe(healthy);
		const r = await p.run();
		expect(r).toEqual({
			ready: true,
			selected: ["exa", "tavily", "brave", "parallel"],
			providers: [
				...["exa", "tavily", "brave", "parallel"].map((name) => ({ name, state: "ok" })),
				{ name: "diffbot", state: "blocked", cause: "no key" },
				{ name: "brightdata", state: "blocked", cause: "no key or zone" },
				{ name: "duckduckgo", state: "ok" },
			],
		});
		expect(Object.values(p.calls)).toEqual([1, 1, 1, 1, 1]);
	});

	it("is ready when parallel answers 402: it is blocked for quota and omitted from selection", async () => {
		const r = await probe((name) => (name === "parallel" ? new Response("out of credits", { status: 402 }) : answer(name))).run();
		expect(r.ready).toBe(true);
		expect(r.selected).toEqual(["exa", "tavily", "brave"]);
		expect(state(r, "parallel")).toEqual({ name: "parallel", state: "blocked", cause: "quota_exhausted", status: 402 });
		expect(state(r, "exa")?.state).toBe("ok");
	});

	it("omits a provider whose credential was rejected", async () => {
		const r = await probe((name) => (name === "tavily" ? new Response("", { status: 401 }) : answer(name))).run();
		expect(r.ready).toBe(true);
		expect(r.selected).toEqual(["exa", "brave", "parallel"]);
		expect(state(r, "tavily")).toEqual({ name: "tavily", state: "blocked", cause: "invalid_credentials", status: 401 });
	});

	it("is ready with only one healthy credentialed provider", async () => {
		const r = await probe(healthy, { ...ENDPOINTS, credentials: keys({ exa: KEYS.exa }) }).run();
		expect(r.ready).toBe(true);
		expect(r.selected).toEqual(["exa"]);
		for (const name of ["tavily", "brave", "parallel"]) expect(state(r, name)).toEqual({ name, state: "blocked", cause: "no key" });
	});

	it("is ready when DuckDuckGo is down but a credentialed provider works", async () => {
		const r = await probe((name) => (name === "duckduckgo" ? new Response("<html>challenge</html>") : answer(name))).run();
		expect(r.ready).toBe(true);
		expect(r.selected).toEqual(["exa", "tavily", "brave", "parallel"]);
		expect(state(r, "duckduckgo")).toEqual({ name: "duckduckgo", state: "failed", cause: "refused" });
	});

	it("does not require DuckDuckGo when the host turns it off", async () => {
		const r = await probe(healthy, { ...all, allowDuckDuckGo: false }).run();
		expect(r.ready).toBe(true);
		expect(r.providers.map((p) => p.name)).not.toContain("duckduckgo");
	});

	it("retries a transient failure once: ok on the retry", async () => {
		const p = probe((name, attempt) => (name === "brave" && attempt === 1 ? new Response("busy", { status: 503 }) : answer(name)));
		const r = await p.run();
		expect(p.calls.brave).toBe(2);
		expect(state(r, "brave")).toEqual({ name: "brave", state: "ok" });
	});

	it.each([
		["a 5xx", () => new Response("down", { status: 503 }), { cause: "server_error", status: 503 }],
		["a plain 429", () => new Response("slow down", { status: 429 }), { cause: "rate_limited", status: 429 }],
	])("fails after two transient failures (%s) and does not retry a third time", async (_label, response, expected) => {
		const p = probe((name) => (name === "parallel" ? response() : answer(name)));
		const r = await p.run();
		expect(p.calls.parallel).toBe(2);
		expect(state(r, "parallel")).toEqual({ name: "parallel", state: "failed", ...expected });
		expect(r.ready).toBe(true);
	});

	it("retries a network failure once", async () => {
		const p = probe((name, attempt) => {
			if (name === "tavily") throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
			return answer(name);
		});
		const r = await p.run();
		expect(p.calls.tavily).toBe(2);
		expect(state(r, "tavily")).toEqual({ name: "tavily", state: "failed", cause: "unreachable" });
		expect(r.selected).toEqual(["exa", "brave", "parallel"]);
	});

	it("never retries quota, credential or other client failures", async () => {
		const p = probe((name) => (name === "exa" ? new Response("", { status: 403 }) : name === "tavily" ? new Response("", { status: 400 }) : answer(name)));
		const r = await p.run();
		expect(p.calls.exa).toBe(1);
		expect(p.calls.tavily).toBe(1);
		expect(state(r, "exa")).toEqual({ name: "exa", state: "blocked", cause: "access_denied", status: 403 });
		expect(state(r, "tavily")).toEqual({ name: "tavily", state: "failed", cause: "http_error", status: 400 });
	});

	it("treats a 429 that names quota as blocked, not a rate limit", async () => {
		const r = await probe((name) => (name === "tavily" ? new Response("monthly usage limit reached", { status: 429 }) : answer(name))).run();
		expect(state(r, "tavily")).toEqual({ name: "tavily", state: "blocked", cause: "quota_exhausted", status: 429 });
	});

	it("records DuckDuckGo HTTP failures with their status", async () => {
		const p = probe((name) => (name === "duckduckgo" ? new Response("", { status: 502 }) : answer(name)));
		const r = await p.run();
		expect(p.calls.duckduckgo).toBe(2);
		expect(state(r, "duckduckgo")).toEqual({ name: "duckduckgo", state: "failed", cause: "server_error", status: 502 });
	});

	it("never puts a key, header, URL or provider text in the output", async () => {
		const echo: Handler = (name) => new Response(`bad key ${KEYS[name === "duckduckgo" ? "exa" : name]} at https://${name}.example/search`, { status: name === "exa" ? 402 : name === "tavily" ? 401 : name === "brave" ? 503 : 400 });
		const out = JSON.stringify(await probe(echo).run());
		expect(out).not.toMatch(/SECRET|https?:|example|bad key|authorization|x-api-key/i);
	});
});

describe("assertDirectTransport", () => {
	it("allows NODE_USE_SYSTEM_CA because every guarded request pins the root certificates", () => {
		expect(() => assertDirectTransport({ NODE_USE_SYSTEM_CA: "1" })).not.toThrow();
	});
	it("still refuses what bypasses the pinned direct transport", () => {
		for (const env of [
			{ HTTPS_PROXY: "http://proxy" },
			{ http_proxy: "http://proxy" },
			{ NODE_USE_ENV_PROXY: "1" },
			{ NODE_EXTRA_CA_CERTS: "/ca.pem" },
			{ SSL_CERT_FILE: "/ca.pem" },
			{ NODE_TLS_REJECT_UNAUTHORIZED: "0" },
			{ NODE_OPTIONS: "--use-openssl-ca" },
			{ NODE_OPTIONS: "--use-system-ca" },
			{ NODE_USE_SYSTEM_CA: "1", HTTPS_PROXY: "http://proxy" },
		])
			expect(() => assertDirectTransport(env), JSON.stringify(env)).toThrow(/Research transport/);
	});
	it("every module that opens an HTTPS connection pins ca: rootCertificates", () => {
		const modules = readdirSync("src").filter((name) => name.endsWith(".ts") && /from "node:https"/.test(readFileSync(`src/${name}`, "utf8")));
		expect(modules.sort()).toEqual(["github.ts", "public-web.ts"]);
		for (const name of modules) expect(readFileSync(`src/${name}`, "utf8")).toContain("rejectUnauthorized: true, ca: [...rootCertificates]");
	});
});

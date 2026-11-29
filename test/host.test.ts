import { testNativeOwner } from "./runtime-fixture.js";
import { afterEach, expect, test, vi } from "vitest";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	registerSearchTools,
	type ResearchOwner,
	type ResearchConfiguration,
} from "../src/host.js";
import { fetchProvider } from "../src/provider-http.js";
import { DocumentWorker } from "../src/document-worker.js";
import { Check } from "typebox/value";
vi.mock("../src/provider-http.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/provider-http.js")>()),
	fetchProvider: vi.fn(),
}));
const owners: ResearchOwner[] = [];
afterEach(async () => {
	await Promise.all(owners.splice(0).map((o) => o.shutdown()));
	vi.unstubAllEnvs();
	vi.resetAllMocks();
});
function fixture(
	config: ResearchConfiguration = { search: { credentials: {}, allowDuckDuckGo: false } },
) {
	const tools = new Map<string, ToolDefinition<any, any>>();
	const owner = registerSearchTools(
		{
			registerTool: (t: ToolDefinition<any, any>) => tools.set(t.name, t),
			on: () => {},
		} as unknown as ExtensionAPI,
		config,
	);
	owners.push(owner);
	return {
		owner,
		tools,
		call: (name: string, args: unknown) =>
			tools.get(name)!.execute("fixture", args, undefined, undefined, undefined!),
	};
}
test("explicit hosts never discover ambient providers or grant browser execution", async () => {
	vi.stubEnv("EXA_API_KEY", "unadmitted-fixture");
	vi.stubEnv("PI_GRASP_GITHUB_PUBLIC_TOKEN", "unadmitted-fixture");
	const f = fixture();
	expect([...f.tools.keys()].sort()).toEqual([
		"github_search",
		"web_crawl",
		"web_read",
		"web_search",
		"web_view",
	]);
	await expect(f.call("web_search", { query: "q" })).rejects.toThrow("search is unavailable here");
	expect(Check(f.tools.get("web_search")!.parameters, { query: "q", providers: ["exa"] })).toBe(false);
	expect(Check(f.tools.get("web_read")!.parameters, { url: "https://example.org", provider: "exa" })).toBe(false);
	await expect(
		f.call("web_read", { url: "https://example.org", render: "always" }),
	).rejects.toThrow(/unavailable/);
	await expect(
		f.call("web_view", { url: "https://example.org", mode: "screenshot" }),
	).rejects.toThrow(/unavailable/);
	expect(fetchProvider).not.toHaveBeenCalled();
});
test("rotation clears credential health and reflected secrets never enter retained excerpts", async () => {
	let secret = "fixture-old-key-12345";
	const f = fixture({ search: { credentials: { exa: () => secret }, allowDuckDuckGo: false } });
	vi.mocked(fetchProvider).mockResolvedValueOnce(
		new Response('{"error":"invalid API key"}', { status: 401 }),
	);
	await expect(f.call("web_search", { query: "q" })).rejects.toThrow();
	secret = "fixture-new-key-12345";
	vi.mocked(fetchProvider).mockResolvedValueOnce(
		new Response(
			JSON.stringify({
				results: [{ url: "https://example.org", title: "Source", text: `Evidence ${secret}` }],
			}),
		),
	);
	const result = await f.call("web_search", { query: "q" });
	expect(JSON.stringify(result)).not.toContain(secret);
	const document_id = result.details.document_id;
	expect(JSON.stringify(await f.call("web_read", { document_id }))).not.toContain(secret);
	await f.owner.shutdown();
	expect(f.owner.isQuiescent()).toBe(true);
	await expect(f.call("web_read", { document_id })).rejects.toThrow(/shutting down/);
	const other = fixture();
	await expect(other.call("web_read", { document_id })).rejects.toThrow(
		/expired|unknown|unavailable/i,
	);
});

test("a late old-credential failure cannot poison the rotated credential", async () => {
 let credential="fixture-before-rotation";
 const f=fixture({search:{credentials:{exa:()=>credential},allowDuckDuckGo:false}});
 let finish!: (r:Response)=>void;
 vi.mocked(fetchProvider).mockImplementationOnce(()=>new Promise<Response>(r=>{finish=r;}));
 const old=f.call("web_search",{query:"old"});
 const observed=expect(old).rejects.toThrow();
 await vi.waitFor(()=>expect(finish).toBeTypeOf("function"));
 credential="fixture-after-rotation";
 vi.mocked(fetchProvider).mockResolvedValue(new Response('{"results":[]}'));
 await f.call("web_search",{query:"new"});
 finish(new Response('{"error":"invalid API key"}',{status:401}));await observed;
 vi.mocked(fetchProvider).mockResolvedValue(new Response('{"results":[]}'));
 await f.call("web_search",{query:"still new"});expect(fetchProvider).toHaveBeenCalledTimes(3);
});

test("an older search cannot refill from a credential that rotated A to B to A", async () => {
	let credential = "reserve-a";
	const f = fixture({ search: { credentials: { exa: () => "fixed-exa", brave: () => credential }, allowDuckDuckGo: false } });
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const requests: string[] = [];
	vi.mocked(fetchProvider).mockImplementation(async (url, init) => {
		const target = new URL(url);
		const query = target.searchParams.get("q") ?? JSON.parse(String(init?.body)).query;
		requests.push(query);
		if (query === "old") {
			entered.resolve();
			await release.promise;
			return new Response("down", { status: 503 });
		}
		return target.hostname === "api.exa.ai" ? Response.json({ results: [] }) : Response.json({ web: { results: [] } });
	});
	const search = (query: string) => f.call("web_search", { query });
	// Select Exa for "old" regardless of the initial session offset.
	await search("warm up");
	if (vi.mocked(fetchProvider).mock.calls[0]![0].includes("api.exa.ai")) await search("advance");
	const observed = expect(search("old")).rejects.toThrow("temporarily unavailable");
	try {
		await entered.promise;
		credential = "reserve-b";
		await search("rotated");
		credential = "reserve-a";
		await search("rotated back");
	} finally {
		release.resolve();
		await observed;
	}
	expect(requests.filter(query => query === "old")).toEqual(["old"]);
	await search("current");
});

test("a missing admitted credential cannot disable a different admitted provider",async()=>{
 const f=fixture({search:{credentials:{exa:()=>{throw new Error("missing source");},tavily:()=>"fixture-tavily"},allowDuckDuckGo:false}});
 vi.mocked(fetchProvider).mockResolvedValue(new Response('{"results":[]}'));
 const result=await f.call("web_search",{query:"fixture"});
 // A backend with no admitted credential is unavailable from the start: it is not asked, so the search is not reported as limited.
 expect(result.details.coverage).toBeUndefined();expect(fetchProvider).toHaveBeenCalledTimes(1);
});

test("keyless search explicitly uses the provider transport", async () => {
	const f = fixture({ search: { credentials: {}, allowDuckDuckGo: true } });
	vi.mocked(fetchProvider).mockResolvedValue(new Response('<a class="result__a" href="https://example.org">Fixture</a>'));
	const result = await f.call("web_search", { query: "fixture" });
	expect(result.details.results).toEqual([expect.objectContaining({ url: "https://example.org", rank: 1 })]);
	expect(fetchProvider).toHaveBeenCalledWith("https://html.duckduckgo.com/html/", expect.objectContaining({ method: "POST" }));
});

test("a supplied document interpreter does not consult the standalone cache", async () => {
	vi.stubEnv("PI_GRASP_CACHE_DIR", "invalid-relative-cache");
	const worker = new DocumentWorker({ ...testNativeOwner, pythonExecutable: "/missing-retained-interpreter" });
	try {
		await expect(worker.extract(new Uint8Array())).rejects.toThrow(/configured interpreter/);
	} finally { await worker.stop(); }
});

test("GitHub credential bounds count bytes before any request", async () => {
	const f = fixture({ search: { credentials: {} }, githubToken: () => "é".repeat(5000) });
	await expect(f.call("github_search", { legs: [{ id: "q", scope: "repositories", query: "fixture" }] })).rejects.toThrow(/credential is unavailable or invalid/);
});

test('X uses only an explicit captured host grant and never resolves credentials for unrelated search', async () => {
	const credential = vi.fn(() => 'fixture-x');
	const config: ResearchConfiguration = { search: { credentials: { exa: () => 'fixture-exa' }, allowDuckDuckGo: false }, x: { credential } };
	const f = fixture(config);
	config.x!.fullArchive = true;
	vi.mocked(fetchProvider).mockResolvedValueOnce(Response.json({ results: [] }));
	await f.call('web_search', { query: 'unrelated' });
	expect(credential).not.toHaveBeenCalled();
	await expect(f.call('web_search', { query: 'topic', discussions: { platform: 'x' }, freshness: 'month' })).rejects.toThrow('X discussions are unavailable here for freshness month or year');
	expect(credential).not.toHaveBeenCalled();
	vi.mocked(fetchProvider).mockResolvedValueOnce(Response.json({ data: [{ id: '123', text: 'body fixture-x' }] }));
	const out = await f.call('web_search', { query: 'topic from:writer', discussions: { platform: 'x' } });
	expect(credential).toHaveBeenCalledTimes(1); expect(JSON.stringify(out)).not.toContain('fixture-x');
	expect(fetchProvider).toHaveBeenCalledTimes(2);
	await expect(fixture().call('web_search', { query: 'topic', discussions: { platform: 'x' } })).rejects.toThrow('X discussions are unavailable here');
});

test("retained local evidence remains usable under an unavailable provider policy and omitted ambient model grants", async () => {
	const { mkdtemp, rm } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os"); const { join } = await import("node:path");
	const { DocumentLibrary } = await import("../src/document-library.js");
	const directory = await mkdtemp(join(tmpdir(), "pi-retained-host-"));
	const library = new DocumentLibrary({ directory }, async () => new Response("Verified local evidence", { headers: { "content-type": "text/plain" } }), undefined);
	try {
		const source = await library.prepare({ request_key: "local", url: "https://example.org" }); await library.stop();
		vi.stubEnv("PI_GRASP_EMBEDDING_URL", "http://example.org/unadmitted");
		vi.stubEnv("PI_GRASP_DOCUMENT_STORE_DIR", "/unadmitted/store");
		const f = fixture({ search: { credentials: {}, allowDuckDuckGo: false }, unavailable: "external service disabled", documentLibrary: { directory } });
		expect(f.tools.has("document_prepare")).toBe(true);
		expect((await f.call("web_read", { source_id: source.source_id })).details.text).toContain("local evidence");
		expect((await f.call("document_search", { query: "local", source_ids: [source.source_id], mode: "literal" })).details.results).toHaveLength(1);
		await f.owner.shutdown(); expect(f.owner.isQuiescent()).toBe(true);
	} finally { await library.stop(); await rm(directory, { recursive: true, force: true }); }
});
test("a malformed embedding grant blocks vector work without disabling retained evidence", async () => {
	const { mkdtemp, rm } = await import("node:fs/promises"); const { tmpdir } = await import("node:os"); const { join } = await import("node:path"); const { DocumentLibrary } = await import("../src/document-library.js");
	const directory = await mkdtemp(join(tmpdir(), "pi-bad-embedding-"));
	const library = new DocumentLibrary({ directory }, async () => new Response("Retained claim", { headers: { "content-type": "text/plain" } }), undefined);
	try {
		const first = await library.prepare({ request_key: "claim", url: "https://example.org" }); await library.stop();
		const f = fixture({ search: { credentials: {}, allowDuckDuckGo: false }, documentLibrary: { directory, embedding: { endpoint: "http://127.0.0.1:19877", profile: "" } } });
		expect((await f.call("web_read", { source_id: first.source_id })).details.text).toBe("Retained claim");
		const result = await f.call("document_search", { query: "claim", source_ids: [first.source_id], mode: "hybrid" });
		expect(result.details.fallback).toBe("lexical"); expect(result.details.embedding_error).toContain("profile");
		await f.owner.shutdown();
	} finally { await library.stop(); await rm(directory, { recursive: true, force: true }); }
});
test("local files and the document reader use only captured host roots and work with public acquisition disabled", async () => {
	const { mkdtemp, writeFile, mkdir, rm } = await import("node:fs/promises"); const { tmpdir } = await import("node:os"); const { join } = await import("node:path");
	const directory = await mkdtemp(join(tmpdir(), "pi-local-host-"));
	try {
		const root = join(directory, "books"); await mkdir(root); const file = join(root, "book.txt"), outside = join(directory, "outside.txt"); await writeFile(file, "A saved local book and its useful qualification."); await writeFile(outside, "unadmitted");
		vi.stubEnv("PI_GRASP_DOCUMENT_ROOTS", directory);
		const roots = [root]; const f = fixture({ search: { credentials: {}, allowDuckDuckGo: false }, unavailable: "public acquisition disabled", documentLibrary: { directory: join(directory, "store"), localRoots: roots } });
		roots.push(directory);
		const captured = await f.call("document_prepare", { request_key: "file", file }); expect(captured.details.status).toBe("complete");
		expect((await f.call("document_read", { source_id: captured.details.source_id })).details.text).toContain("qualification");
		const found = await f.call("document_search", { source_ids: [captured.details.source_id], query: "qualification", mode: "literal" });
		const hit = found.details.results[0];
		expect(Check(JSON.parse(JSON.stringify(f.tools.get("document_read")!.parameters)), hit.read)).toBe(true);
		expect((await f.call("document_read", hit.read)).details.text).toContain("qualification");
		expect((await f.call("web_read", { source_id: captured.details.source_id })).details.text).toContain("qualification");
		const rejected = await f.call("document_prepare", { request_key: "outside", file: outside }); expect(JSON.stringify(rejected.details.errors)).toContain("outside");
		expect(fetchProvider).not.toHaveBeenCalled(); await f.owner.shutdown(); expect(f.owner.isQuiescent()).toBe(true);
	} finally { await rm(directory, { recursive: true, force: true }); }
});

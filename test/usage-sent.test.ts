import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Acquisition } from "../src/acquisition.js";
import { registerSearchTools, type ResearchOwner } from "../src/host.js";
import { PublicWebClient } from "../src/public-web.js";
import { fetchProvider } from "../src/provider-http.js";

// The host usage log counts requests actually sent. A request refused before any connection (a private
// address, DNS, policy) is not sent; a request that reached a connect is. Real sockets, no stubbed transport.

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

async function listener(): Promise<{ origin: string; requests: () => number }> {
	let requests = 0;
	const server: Server = createServer((_request, response) => { requests++; response.setHeader("content-type", "application/json"); response.end("{}"); });
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanup.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
	return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests: () => requests };
}
const outcomes = async (acquisition: Acquisition, url: string) => {
	const sent: boolean[] = [];
	const result = await acquisition.fetch(url, {}, true, (value) => sent.push(value)).then(() => "response", (error: Error) => error.message);
	return { sent, result };
};

describe("sent means the request reached a connect", () => {
	it("a private destination is reported sent then unsent, and no connection is made", async () => {
		const target = await listener();
		const { sent, result } = await outcomes(new Acquisition(new AbortController().signal, 5, undefined, fetchProvider), `${target.origin}/search`);
		expect(result).toMatch(/Provider endpoint requires verified HTTPS|not publicly routable/);
		expect(sent).toEqual([true, false]);
		expect(target.requests()).toBe(0);
		const secure = await outcomes(new Acquisition(new AbortController().signal, 5, undefined, fetchProvider), `https://127.0.0.1:${new URL(target.origin).port}/search`);
		expect(secure.result).toMatch(/not publicly routable/);
		expect(secure.sent).toEqual([true, false]);
		expect(target.requests()).toBe(0);
	});

	it("a real send to a local listener stays sent", async () => {
		const target = await listener();
		const client = new PublicWebClient({ allowPrivateOrigins: new Set([target.origin]) });
		const { sent, result } = await outcomes(new Acquisition(new AbortController().signal, 5, undefined, (url, init) => client.fetchProvider(url, init)), `${target.origin}/search`);
		expect(result).toBe("response");
		expect(sent).toEqual([true]);
		expect(target.requests()).toBe(1);
	});

	it("the host log writes sent:false for a lane refused before any connection", async () => {
		const directory = mkdtempSync(join(tmpdir(), "t18-sent-")); cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
		const usageLog = join(directory, "usage.jsonl");
		const tools = new Map<string, ToolDefinition>();
		const owner: ResearchOwner = registerSearchTools(
			{ registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool), on: () => {} } as unknown as ExtensionAPI,
			{ search: { credentials: { exa: () => "synthetic-test-key" }, exaEndpoint: "https://127.0.0.1/search", allowDuckDuckGo: false, usageLog } },
		);
		cleanup.push(() => owner.shutdown());
		const context = { ...({} as ExtensionContext), tools: [], executeTool: async () => { throw new Error("nested"); } };
		await expect(tools.get("web_search")!.execute("sent-test", { query: "fixture" }, undefined, undefined, context)).rejects.toThrow("search is temporarily unavailable");
		expect(existsSync(usageLog)).toBe(true);
		const lanes = readFileSync(usageLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>).filter((record) => record.type === "lane");
		expect(lanes).toHaveLength(1);
		expect(lanes[0]).toMatchObject({ backend: "exa", outcome: "failed", sent: false });
	});
});

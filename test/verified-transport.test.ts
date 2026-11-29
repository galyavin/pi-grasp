import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { request } from "node:https";
import { afterEach, expect, test, vi } from "vitest";
import { PublicWebClient } from "../src/public-web.js";
vi.mock("node:https", () => ({ request: vi.fn() }));
afterEach(() => {
	vi.resetAllMocks();
	vi.unstubAllEnvs();
});
function socket(status = 200, headers: Record<string, string> = {}) {
	const calls: any[] = [];
	vi.mocked(request).mockImplementation(((options: any, callback: any) => {
		calls.push({ options });
		const req = Object.assign(new EventEmitter(), {
			end: () =>
				queueMicrotask(() => {
					const incoming = Object.assign(new PassThrough(), {
						statusCode: status,
						statusMessage: "fixture",
						headers,
						rawHeaders: Object.entries(headers).flat(),
					});
					incoming.end(status >= 300 ? "" : "source");
					callback(incoming);
				}),
			destroy: () => {},
		});
		return req;
	}) as any);
	return calls;
}
const client = () =>
	new PublicWebClient({ lookup: async () => [{ address: "8.8.8.8", family: 4 }] });
test("direct and credentialed sockets retain hostname verification, standard roots and a pinned address", async () => {
	vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
	const calls = socket();
	await (
		await client().fetchProvider("https://example.org/search", { method: "POST", body: "{}" })
	).text();
	await (await client().fetch("https://example.org/page")).text();
	for (const call of calls) {
		expect(call.options.hostname).toBe("8.8.8.8");
		expect(call.options.servername).toBe("example.org");
		expect(call.options.headers.host).toBe("example.org");
		expect(call.options.rejectUnauthorized).toBe(true);
		expect(call.options.agent).toBe(false);
		expect(call.options.ca.length).toBeGreaterThan(0);
		expect(call.options.lookup).toBeUndefined();
	}
});
test("an HTTPS page redirect cannot downgrade the next request to HTTP", async () => {
	const calls = socket(302, { location: "http://example.org/plain" });
	await expect(client().fetch("https://example.org/page")).rejects.toThrow(/downgrade/);
	expect(calls).toHaveLength(1);
});

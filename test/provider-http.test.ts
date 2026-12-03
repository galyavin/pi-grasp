import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test } from "vitest";
import { PublicWebClient } from "../src/public-web.js";
import { assertDirectTransport } from "../src/provider-http.js";
import { redactSecrets } from "../src/public-web.js";
const servers: Server[] = [];
afterEach(async () => {
	await Promise.all(
		servers.splice(0).map(
			(s) =>
				new Promise<void>((r) => {
					s.closeAllConnections();
					s.close(() => r());
				}),
		),
	);
});
async function endpoint(handler: Parameters<typeof createServer>[0]) {
	const server = createServer(handler);
	servers.push(server);
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
test.each([301, 302, 303, 307, 308])(
	"credentialed %i redirects never reach the second origin",
	async (status) => {
		let reached = 0,
			key = "";
		const dest = await endpoint((_q, r) => {
			reached++;
			r.end();
		});
		const source = await endpoint((q, r) => {
			key = String(q.headers["x-api-key"]);
			r.writeHead(status, { location: dest });
			r.end();
		});
		const client = new PublicWebClient({ allowPrivateOrigins: new Set([source, dest]) });
		await expect(
			client.fetchProvider(source, {
				method: "POST",
				headers: { "x-api-key": "synthetic-key" },
				body: "{}",
				redirect: "follow",
			}),
		).rejects.toThrow(/redirected/);
		expect(key).toBe("synthetic-key");
		expect(reached).toBe(0);
	},
);
test("provider routes require HTTPS and publicly routable DNS answers", async () => {
	await expect(new PublicWebClient().fetchProvider("http://example.org")).rejects.toThrow(/HTTPS/);
	await expect(new PublicWebClient().fetchProvider("https://127.0.0.1")).rejects.toThrow(
		/publicly routable/,
	);
	await expect(
		new PublicWebClient({
			lookup: async () => [
				{ address: "8.8.8.8", family: 4 },
				{ address: "127.0.0.1", family: 4 },
			],
		}).fetchProvider("https://example.org"),
	).rejects.toThrow(/mixed/);
});
test("bound transport refuses ambient route or trust changes without echoing their values", () => {
	for (const env of [
		{ HTTPS_PROXY: "http://secret@proxy" },
		{ NODE_TLS_REJECT_UNAUTHORIZED: "0" },
		{ NODE_EXTRA_CA_CERTS: "/secret" },
		{ NODE_USE_ENV_PROXY: "1" },
	])
		expect(() => assertDirectTransport(env)).toThrow(/Research transport/);
	expect(() => assertDirectTransport({ NODE_USE_ENV_PROXY: "0" })).not.toThrow();
});

test("redactSecrets replaces every nonempty secret in nested strings and leaves other values", () => {
	const value = { a: "k1 and k2", list: ["x k1", 3, null], nested: { b: "k2k2" }, flag: true };
	expect(redactSecrets(value, ["k1", "k2"])).toEqual({ a: "[redacted] and [redacted]", list: ["x [redacted]", 3, null], nested: { b: "[redacted][redacted]" }, flag: true });
	expect(redactSecrets("text", ["", "x"])).toBe("te[redacted]t");
});

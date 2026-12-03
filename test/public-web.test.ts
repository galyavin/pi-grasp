import { createServer, type RequestListener, type Server } from "node:http";
import { type AddressInfo, connect, Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
	assertPublicUrlShape,
	disposePublicResponse,
	PublicConnectionGuard,
	PublicConnectProxy,
	PublicWebClient,
	readBody,
	redactSecrets,
} from "../src/public-web.js";

const servers = new Set<Server>();

async function listen(
	handler: RequestListener,
): Promise<{ server: Server; base: string }> {
	const server = createServer(handler);
	servers.add(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address() as AddressInfo;
	return { server, base: `http://127.0.0.1:${address.port}` };
}

afterEach(async () => {
	await Promise.all(
		[...servers].map(
			(server) => new Promise<void>((resolve) => server.close(() => resolve())),
		),
	);
	servers.clear();
});

describe("public web connection guard", () => {
	it("refuses an API redirect without forwarding credentials to the destination", async () => {
		let reached = false;
		const target = await listen((_request, response) => { reached = true; response.end("unexpected"); });
		const source = await listen((_request, response) => { response.writeHead(302, { location: target.base }); response.end(); });
		const client = new PublicWebClient({ allowPrivateOrigins: new Set([source.base, target.base]) });
		await expect(client.fetch(source.base, { headers: { authorization: "Bearer fixture" }, redirect: "error" })).rejects.toThrow("Redirect refused");
		expect(reached).toBe(false);
	});
	it("rejects URL credentials and private literal destinations", async () => {
		expect(() =>
			assertPublicUrlShape(new URL("https://user:secret@example.com/")),
		).toThrow("credentials");
		await expect(
			new PublicWebClient().fetch("http://127.0.0.1/private"),
		).rejects.toThrow("not publicly routable");
		await expect(
			new PublicWebClient().fetch("http://[::1]/private"),
		).rejects.toThrow("not publicly routable");
		await expect(
			new PublicWebClient().fetch("http://192.88.99.1/special"),
		).rejects.toThrow("not publicly routable");
		await expect(
			new PublicWebClient().fetch("http://[64:ff9b::c0a8:101]/translated"),
		).rejects.toThrow("not publicly routable");
		await expect(
			new PublicWebClient().fetch("http://[3fff::1]/documentation"),
		).rejects.toThrow("not publicly routable");
	});

	it("binds a controlled fixture to the exact admitted origin", async () => {
		const { base } = await listen((_request, response) => {
			response.writeHead(200, { "content-type": "text/plain" });
			response.end("fixture signal");
		});
		const client = new PublicWebClient({
			allowPrivateOrigins: new Set([base]),
		});
		const response = await client.fetch(`${base}/allowed`);
		expect(response.url).toBe(`${base}/allowed`);
		expect(await response.text()).toBe("fixture signal");
	});

	it("revalidates and rejects every redirect hop before connection", async () => {
		let blockedRequests = 0;
		const blocked = await listen((_request, response) => {
			blockedRequests += 1;
			response.end("must not be reached");
		});
		const source = await listen((_request, response) => {
			response.writeHead(302, { location: `${blocked.base}/secret` });
			response.end();
		});
		const client = new PublicWebClient({
			allowPrivateOrigins: new Set([source.base]),
		});
		await expect(client.fetch(`${source.base}/redirect`)).rejects.toThrow(
			"not publicly routable",
		);
		expect(blockedRequests).toBe(0);
	});

	it("rejects a mixed DNS answer as one indivisible destination", async () => {
		const client = new PublicWebClient({
			lookup: async () => [
				{ address: "93.184.216.34", family: 4 },
				{ address: "127.0.0.1", family: 4 },
			],
		});
		await expect(client.fetch("http://mixed.example/path")).rejects.toThrow(
			"mixed public and private",
		);
	});

	it("stops waiting for an unresolved DNS fixture when its owner aborts", async () => {
		let lookupEntered = false;
		let releaseLookup: (() => void) | undefined;
		const guard = new PublicConnectionGuard({
			lookup: async () => {
				lookupEntered = true;
				await new Promise<void>((resolve) => {
					releaseLookup = resolve;
				});
				return [{ address: "93.184.216.34", family: 4 }];
			},
		});
		const owner = new AbortController();
		const resolution = guard.resolve(
			new URL("https://pending.fixture/"),
			owner.signal,
		);
		await expect.poll(() => lookupEntered).toBe(true);
		owner.abort(new Error("fixture owner stopped"));
		await expect(resolution).rejects.toThrow("fixture owner stopped");
		releaseLookup?.();
	});

	it("settles a concurrent start and stop without leaving a listener", async () => {
		const proxy = new PublicConnectProxy(new PublicConnectionGuard());
		const starting = proxy.start();
		await proxy.stop();
		await expect(starting).rejects.toThrow("stopped during start");
		expect(proxy.hasLiveEffects()).toBe(false);
	});

	it("destroys sockets that arrive after stop instead of reacquiring custody", async () => {
		const proxy = new PublicConnectProxy(new PublicConnectionGuard());
		await proxy.stop();
		const late = new Socket();
		const admitted = (
			proxy as unknown as { track(socket: Socket): boolean }
		).track(late);
		expect(admitted).toBe(false);
		expect(late.destroyed).toBe(true);
		expect(proxy.hasLiveEffects()).toBe(false);
	});

	it("disposes a rejected guarded response without draining its body", async () => {
		let responseClosed = false;
		const { base } = await listen((_request, response) => {
			response.once("close", () => {
				responseClosed = true;
			});
			response.writeHead(503, { "content-type": "application/octet-stream" });
			response.write("unbounded prefix");
		});
		const client = new PublicWebClient({
			allowPrivateOrigins: new Set([base]),
		});
		const response = await client.fetch(`${base}/stream`);
		disposePublicResponse(response);
		await expect.poll(() => responseClosed).toBe(true);
	});

	it("cannot connect after proxy stop while DNS is still pending", async () => {
		let releaseLookup:
			| ((value: [{ address: string; family: 4 }]) => void)
			| undefined;
		let lookupEntered = false;
		const blocked = await listen((_request, response) => response.end());
		let targetConnections = 0;
		blocked.server.on("connection", () => {
			targetConnections += 1;
		});
		const targetPort = new URL(blocked.base).port;
		const guard = new PublicConnectionGuard({
			allowPrivateOrigins: new Set([`https://pending.fixture:${targetPort}`]),
			lookup: async () => {
				lookupEntered = true;
				return await new Promise((resolve) => {
					releaseLookup = resolve;
				});
			},
		});
		const proxy = new PublicConnectProxy(guard);
		const proxyUrl = new URL(await proxy.start());
		const client = connect(Number(proxyUrl.port), proxyUrl.hostname);
		client.write(
			`CONNECT pending.fixture:${targetPort} HTTP/1.1\r\nHost: pending.fixture:${targetPort}\r\n\r\n`,
		);
		await expect.poll(() => lookupEntered).toBe(true);
		await proxy.stop();
		releaseLookup?.([{ address: "127.0.0.1", family: 4 }]);
		await new Promise((resolve) => setTimeout(resolve, 25));
		expect(proxy.hasLiveEffects()).toBe(false);
		expect(targetConnections).toBe(0);
		client.destroy();
	});
});

describe("readBody", () => {
	const chunks = (...parts: string[]) => {
		let cancelled = false;
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) { const part = parts.shift(); if (part === undefined) controller.close(); else controller.enqueue(new TextEncoder().encode(part)); },
			cancel() { cancelled = true; },
		});
		return { response: new Response(stream), cancelled: () => cancelled };
	};

	it("returns the whole body when it fits", async () => {
		const { response, cancelled } = chunks("ab", "cd");
		const body = await readBody(response, 4);
		expect([body.bytes.toString(), body.complete, cancelled()]).toEqual(["abcd", true, false]);
	});

	it("throws the caller's error over the cap and cancels the body", async () => {
		const { response, cancelled } = chunks("ab", "cde");
		await expect(readBody(response, 4, { tooLarge: () => new Error("too big") })).rejects.toThrow("too big");
		expect(cancelled()).toBe(true);
		expect(response.body!.locked).toBe(false);
	});

	it("keeps exactly the first max bytes without a tooLarge error, reports incomplete and cancels", async () => {
		const { response, cancelled } = chunks("ab", "cde", "f");
		const body = await readBody(response, 3);
		expect([body.bytes.toString(), body.complete, cancelled()]).toEqual(["abc", false, true]);
	});

	it("stops at the expected length without waiting for the stream to end", async () => {
		const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("abc")); } });
		const body = await readBody(new Response(stream), 10, { expected: 3 });
		expect([body.bytes.toString(), body.complete]).toEqual(["abc", true]);
	});

	it("an abort wakes a stalled read and throws the signal's reason", async () => {
		let cancelled = false;
		const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("a")); }, cancel() { cancelled = true; } });
		const controller = new AbortController();
		const reading = readBody(new Response(stream), 10, { signal: controller.signal });
		setTimeout(() => controller.abort(new Error("stop")), 10);
		await expect(reading).rejects.toThrow("stop");
		expect(cancelled).toBe(true);
	});

	it("an empty body is complete and empty", async () => {
		const body = await readBody(new Response(null), 10);
		expect([body.bytes.length, body.complete]).toEqual([0, true]);
	});
});

it("redactSecrets replaces every nonempty secret in nested strings and leaves other values", () => {
	const value = { a: "k1 and k2", list: ["x k1", 3, null], nested: { b: "k2k2" }, flag: true };
	expect(redactSecrets(value, ["k1", "k2"])).toEqual({ a: "[redacted] and [redacted]", list: ["x [redacted]", 3, null], nested: { b: "[redacted][redacted]" }, flag: true });
	expect(redactSecrets("text", ["", "x"])).toBe("te[redacted]t");
});

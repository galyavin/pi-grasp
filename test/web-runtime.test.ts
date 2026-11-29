import type { ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { Browser } from "playwright";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	assertWebRendererReady,
	type BrowserProcessOwner,
	cleanTransportOwner,
	inspectWebRenderer,
	stopBrowserOwner,
	WebRuntime,
	type WebRuntimeBudgets,
} from "../src/web-runtime.js";

let server: Server | undefined;
let hangingRequestEntered: PromiseWithResolvers<void> | undefined;
const runtimes = new Set<WebRuntime>();

type RuntimePhase = "launch" | "extraction" | "settle";
type RuntimeInstrumentation = {
	pauseAt?(phase: RuntimePhase): Promise<void> | void;
	publicWebTestPolicy?: { allowPrivateOrigins?: ReadonlySet<string> };
};

const allowedPrivateOrigins = new Set<string>();

const TEST_BUDGETS: Partial<WebRuntimeBudgets> = {
	navigationTimeoutMs: 1_500,
	minimumDwellMs: 100,
	sampleIntervalMs: 25,
	stableWindowMs: 50,
	acquisitionDeadlineMs: 10_000,
	shutdownGraceMs: 500,
	processExitMs: 1_000,
};

async function listen(): Promise<string> {
	server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://fixture.invalid");
		if (url.pathname === "/hang") {
			hangingRequestEntered?.resolve(undefined);
			return;
		}
		response.writeHead(200, { "content-type": "text/html" });
		if (url.pathname === "/storage") {
			const value = JSON.stringify(url.searchParams.get("value") ?? "value");
			response.end(`<body><script>
				const before = localStorage.getItem("probe") || "empty";
				localStorage.setItem("probe", ${value});
				document.body.textContent = "before=" + before;
			</script></body>`);
			return;
		}
		if (url.pathname === "/changing") {
			response.end(`<body><p id="signal">a</p><script>
				let code = 97;
				setInterval(() => { code += 1; signal.textContent += String.fromCharCode(code); }, 20);
			</script></body>`);
			return;
		}
		response.end(
			"<body><h1>Fixture ready</h1><p>independent semantic content</p></body>",
		);
	});
	await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
	const address = server.address() as AddressInfo;
	const base = `http://127.0.0.1:${address.port}`;
	allowedPrivateOrigins.add(base);
	return base;
}

function runtime(instrumentation?: RuntimeInstrumentation, budgets?: Partial<WebRuntimeBudgets>): WebRuntime {
	const created = new WebRuntime({ ...TEST_BUDGETS, ...budgets }, {
		...instrumentation,
		publicWebTestPolicy: { allowPrivateOrigins: allowedPrivateOrigins },
	}, process.env.PI_GRASP_TEST_BROWSER);
	runtimes.add(created);
	return created;
}

function phaseBarrier(
	phase: RuntimePhase,
	arrivals = 1,
): {
	instrumentation: RuntimeInstrumentation;
	entered: Promise<void>;
	release: () => void;
} {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let count = 0;
	return {
		instrumentation: {
			pauseAt: async (current) => {
				if (current !== phase) return;
				count += 1;
				if (count === arrivals) entered.resolve(undefined);
				await release.promise;
			},
		},
		entered: entered.promise,
		release: () => release.resolve(undefined),
	};
}

function childOf(value: WebRuntime): ChildProcess | undefined {
	return (value as unknown as { child?: ChildProcess }).child;
}

async function waitForChild(
	value: WebRuntime,
): Promise<ChildProcess | undefined> {
	const deadline = Date.now() + 5_000;
	for (;;) {
		const child = childOf(value);
		if (child) return child;
		if (Date.now() >= deadline) return undefined;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

function expectTerminal(child: ChildProcess | undefined): void {
	expect(child).toBeDefined();
	expect(
		Boolean(child && (child.exitCode !== null || child.signalCode !== null)),
	).toBe(true);
}

afterEach(async () => {
	await Promise.allSettled([...runtimes].map((value) => value.stop()));
	runtimes.clear();
	hangingRequestEntered = undefined;
	if (!server) return;
	const closing = server;
	server = undefined;
	await new Promise<void>((resolve) => closing.close(() => resolve()));
});

// Each real-browser test includes launch, acquisition and context shutdown.
describe("WebRuntime", { timeout: 20_000 }, () => {
	it("joins context closure without waiting on a page creation that ignores cancellation", async () => {
		const web = runtime(), pageEntered = Promise.withResolvers<void>(), closeEntered = Promise.withResolvers<void>();
		const page = Promise.withResolvers<any>(), allowClose = Promise.withResolvers<void>();
		let closed = false, settled = false;
		const context = {
			clearPermissions: async () => undefined,
			newPage: () => { pageEntered.resolve(undefined); return page.promise; },
			close: async () => { closeEntered.resolve(undefined); await allowClose.promise; closed = true; },
		};
		const browser = vi.spyOn(web as any, "ensureBrowser").mockResolvedValue({ newContext: async () => context });
		(web as any).proxyUrl = "http://127.0.0.1:1";
		const controller = new AbortController();
		const operation = web.capture("https://example.test", { wait_ms: 0 }, controller.signal);
		void operation.then(() => { settled = true; }, () => { settled = true; });
		try {
			await pageEntered.promise;
			controller.abort(new Error("caller cancelled pending page"));
			await closeEntered.promise;
			await new Promise<void>(resolve => setImmediate(resolve));
			expect(settled).toBe(false);
			allowClose.resolve(undefined);
			await vi.waitFor(() => expect(settled).toBe(true), { timeout: 300 });
			await expect(operation).rejects.toThrow("caller cancelled pending page");
			expect(closed).toBe(true);
		} finally {
			allowClose.resolve(undefined); page.resolve({});
			await operation.catch(() => undefined); browser.mockRestore();
		}
	});
	it("does not start page creation when cancelled during permission clearing", async () => {
		const web = runtime(), entered = Promise.withResolvers<void>(), permissions = Promise.withResolvers<void>();
		const newPage = vi.fn(async () => ({})), close = vi.fn(async () => undefined);
		const browser = vi.spyOn(web as any, "ensureBrowser").mockResolvedValue({
			newContext: async () => ({
				clearPermissions: () => { entered.resolve(undefined); return permissions.promise; },
				newPage, close,
			}),
		});
		(web as any).proxyUrl = "http://127.0.0.1:1";
		const controller = new AbortController();
		const operation = web.capture("https://example.test", { wait_ms: 0 }, controller.signal);
		const rejected = expect(operation).rejects.toThrow("cancel before page creation");
		try {
			await entered.promise;
			controller.abort(new Error("cancel before page creation"));
			permissions.resolve(undefined);
			await rejected;
			expect(newPage).not.toHaveBeenCalled();
			expect(close).toHaveBeenCalledTimes(1);
		} finally {
			permissions.resolve(undefined); await operation.catch(() => undefined); browser.mockRestore();
		}
	});

	it("witnesses exit even when transport kill rejects and preserves both failures", async () => {
		let waits = 0;
		const owner: BrowserProcessOwner = {
			close: async () => undefined,
			kill: async () => {
				throw new Error("kill rejected");
			},
			isExited: () => false,
			waitForExit: async () => {
				waits += 1;
				await new Promise(() => undefined);
			},
		};
		const failure = await cleanTransportOwner(owner, 5).catch((error) => error);
		expect(waits).toBe(1);
		expect(failure).toBeInstanceOf(AggregateError);
		expect(String(failure)).toContain("browser transport cleanup failed");
		expect((failure as AggregateError).errors.map(String).join(" ")).toMatch(
			/kill rejected.*exit was not witnessed/,
		);
	});

	it("bounds a hung transport kill and still attempts the exit witness", async () => {
		let waits = 0;
		const owner: BrowserProcessOwner = {
			close: async () => undefined,
			kill: async () => new Promise<void>(() => undefined),
			isExited: () => false,
			waitForExit: async () => {
				waits += 1;
				await new Promise(() => undefined);
			},
		};
		const failure = await cleanTransportOwner(owner, 5).catch((error) => error);
		expect(waits).toBe(1);
		expect(failure).toBeInstanceOf(AggregateError);
		expect((failure as AggregateError).errors.map(String).join(" ")).toMatch(
			/hard kill deadline exceeded.*exit was not witnessed/,
		);
	});

	it("hard-kills and re-witnesses when graceful close leaves the process live", async () => {
		let exited = false;
		let waits = 0;
		let kills = 0;
		const owner: BrowserProcessOwner = {
			close: async () => undefined,
			kill: async () => {
				kills += 1;
				exited = true;
			},
			isExited: () => exited,
			waitForExit: async () => {
				waits += 1;
				if (!exited) await new Promise(() => undefined);
			},
		};
		await stopBrowserOwner(owner, 5, 5);
		expect(kills).toBe(1);
		expect(waits).toBe(2);
		expect(exited).toBe(true);
	});

	it("refuses recreation while an owned prior process is still live", async () => {
		const web = runtime();
		const state = web as unknown as {
			child?: {
				exitCode: number | null;
				signalCode: string | null;
				pid: number;
			};
			ensureBrowser(): Promise<unknown>;
		};
		state.child = { exitCode: null, signalCode: null, pid: 4242 };
		(web as unknown as { server?: { isExited(): boolean } }).server = { isExited: () => false };
		await expect(state.ensureBrowser()).rejects.toThrow(
			"cannot relaunch before the prior browser process exits",
		);
		state.child = undefined;
		(web as unknown as { server?: unknown }).server = undefined;
	});

	it("reports the exact package and target-local Chromium readiness", () => {
		const readiness = inspectWebRenderer(process.env.PI_GRASP_TEST_BROWSER);
		expect(readiness).toMatchObject({
			playwrightVersion: "1.62.1",
			chromiumPresent: true,
			installCommand: "npm run install:chromium",
		});
		expect(readiness.chromiumExecutable).toContain("chromium-1234");
		expect(() =>
			assertWebRendererReady({
				...readiness,
				chromiumPresent: false,
				chromiumExecutable: "/missing/chromium",
			}),
		).toThrow(
			/web_read requires Playwright 1\.62\.1.*run: npm run install:chromium/,
		);
	});

	it("rejects an already-aborted render before runtime effects begin", async () => {
		const base = await listen();
		const web = runtime();
		const controller = new AbortController();
		const reason = new Error("fixture render cancelled before start");
		controller.abort(reason);

		await expect(web.render(`${base}/good`, controller.signal)).rejects.toBe(
			reason,
		);
		expect(childOf(web)).toBeUndefined();
		expect(web.hasLiveProcess()).toBe(false);
	});

	it("releases an aborted caller while a sibling retains shared launch ownership", async () => {
		const base = await listen();
		const barrier = phaseBarrier("launch");
		const web = runtime(barrier.instrumentation);
		const controller = new AbortController();
		const cancelled = web.render(`${base}/good`, controller.signal);
		await barrier.entered;
		const child = childOf(web);
		const sibling = web.render(`${base}/good`);
		const reason = new Error("fixture render cancelled during launch");
		try {
			controller.abort(reason);
			await expect(cancelled).rejects.toBe(reason);
			expect(child?.exitCode).toBeNull();
			barrier.release();
			await expect(sibling).resolves.toMatchObject({ settled: true });
			expect(childOf(web)?.pid).toBe(child?.pid);
		} finally {
			barrier.release();
		}
	});

	it("retains cancellation cleanup through context creation without stopping a sibling", async () => {
		const base = await listen();
		const web = runtime();
		await web.render(`${base}/good`);
		const browser = (web as unknown as { browser?: Browser }).browser;
		expect(browser).toBeDefined();
		if (!browser) throw new Error("fixture browser unavailable");
		const creationStarted = Promise.withResolvers<void>();
		const releaseCreation = Promise.withResolvers<void>();
		const originalNewContext = browser.newContext.bind(browser);
		vi.spyOn(browser, "newContext").mockImplementationOnce(async (...args) => {
			creationStarted.resolve(undefined);
			await releaseCreation.promise;
			return originalNewContext(...args);
		});
		const controller = new AbortController();
		const cancelled = web.render(`${base}/good`, controller.signal);
		let cancelledSettled = false;
		void cancelled.then(
			() => {
				cancelledSettled = true;
			},
			() => {
				cancelledSettled = true;
			},
		);
		await creationStarted.promise;
		const sibling = web.render(`${base}/good`);
		const reason = new Error("fixture render cancelled during context creation");
		try {
			controller.abort(reason);
			await expect(sibling).resolves.toMatchObject({ settled: true });
			await Promise.resolve();
			expect(cancelledSettled).toBe(false);
			releaseCreation.resolve(undefined);
			await expect(cancelled).rejects.toBe(reason);
			expect(childOf(web)?.exitCode).toBeNull();
		} finally {
			releaseCreation.resolve(undefined);
		}
	});

	it("uses fresh isolated contexts for concurrent rendered reads", async () => {
		const base = await listen();
		const web = runtime();
		const [left, right] = await Promise.all([
			web.render(`${base}/storage?value=left`),
			web.render(`${base}/storage?value=right`),
		]);
		expect(left.visibleText).toContain("before=empty");
		expect(right.visibleText).toContain("before=empty");
		expect(childOf(web)?.exitCode).toBeNull();
	});

	it("mediates renderer subrequests and denies an unadmitted private target", async () => {
		let escaped = 0;
		const blocked = createServer((_request, response) => {
			escaped += 1;
			response.end("private target reached");
		});
		blocked.on("upgrade", (_request, socket) => {
			escaped += 1;
			socket.destroy();
		});
		blocked.on("connection", () => {
			escaped += 1;
		});
		await new Promise<void>((resolve) =>
			blocked.listen(0, "127.0.0.1", resolve),
		);
		const blockedAddress = blocked.address() as AddressInfo;
		const base = await listen();
		const original = server;
		original?.removeAllListeners("request");
		original?.on("request", (_request, response) => {
			response.writeHead(200, { "content-type": "text/html" });
			response.end(`<body><p id="result">waiting</p><script>
				const keepSampling = setInterval(() => result.textContent += "x", 50);
				const httpProbe = fetch("http://127.0.0.1:${blockedAddress.port}/secret", { mode: "no-cors" }).catch(() => undefined);
				const socketProbe = new Promise(resolve => {
					const socket = new WebSocket("ws://127.0.0.1:${blockedAddress.port}/socket");
					socket.onopen = () => { socket.close(); resolve(undefined); };
					socket.onerror = () => resolve(undefined);
					setTimeout(resolve, 300);
				});
				const rtcProbe = new Promise(resolve => {
					const peer = new RTCPeerConnection({ iceServers: [{
						urls: "turn:127.0.0.1:${blockedAddress.port}?transport=tcp",
						username: "fixture",
						credential: "fixture",
					}] });
					peer.createDataChannel("probe");
					void peer.createOffer().then(offer => peer.setLocalDescription(offer)).catch(() => undefined);
					setTimeout(() => { peer.close(); resolve(undefined); }, 700);
				});
				Promise.all([httpProbe, socketProbe, rtcProbe]).then(() => {
					clearInterval(keepSampling);
					result.textContent = "network probes complete";
				});
			</script></body>`);
		});
		try {
			const web = runtime(undefined, { minimumDwellMs: 1_000 });
			const acquired = await web.render(`${base}/network`);
			expect(acquired.visibleText).toContain("network probes complete");
			expect(escaped).toBe(0);
			expect(JSON.parse(childOf(web)!.spawnargs[3]!).args).toEqual(
				expect.arrayContaining([
					"--disable-quic",
					"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
				]),
			);
		} finally {
			await new Promise<void>((resolve) => blocked.close(() => resolve()));
		}
	});

	it("revalidates renderer redirect hops before the target connection", async () => {
		let escaped = 0;
		const blocked = createServer((_request, response) => {
			escaped += 1;
			response.end("private redirect target");
		});
		await new Promise<void>((resolve) =>
			blocked.listen(0, "127.0.0.1", resolve),
		);
		const blockedAddress = blocked.address() as AddressInfo;
		const base = await listen();
		server?.removeAllListeners("request");
		server?.on("request", (_request, response) => {
			response.writeHead(302, {
				location: `http://127.0.0.1:${blockedAddress.port}/secret`,
			});
			response.end();
		});
		try {
			await expect(runtime().render(`${base}/redirect`)).rejects.toThrow();
			expect(escaped).toBe(0);
		} finally {
			await new Promise<void>((resolve) => blocked.close(() => resolve()));
		}
	});

	it("keeps a healthy peer alive when one page navigation times out", async () => {
		const base = await listen();
		const web = runtime();
		const [failed, healthy] = await Promise.allSettled([
			web.render(`${base}/hang`),
			web.render(`${base}/good`),
		]);
		expect(failed.status).toBe("rejected");
		expect(healthy.status).toBe("fulfilled");
		if (healthy.status === "fulfilled") {
			expect(healthy.value.visibleText).toContain("Fixture ready");
		}
		expect((await web.render(`${base}/good`)).settled).toBe(true);
	});

	it("aborts active navigation by closing only its fresh context", async () => {
		const base = await listen();
		hangingRequestEntered = Promise.withResolvers<void>();
		const web = runtime();
		const controller = new AbortController();
		const active = web.render(`${base}/hang`, controller.signal);
		await hangingRequestEntered.promise;
		const child = childOf(web);
		const reason = new Error("fixture render cancelled during navigation");
		controller.abort(reason);

		await expect(active).rejects.toBe(reason);
		const state = web as unknown as {
			activeContexts: Set<{ close(): Promise<void> }>;
		};
		expect(state.activeContexts.size).toBe(0);
		expect(child?.exitCode).toBeNull();
		await expect(web.render(`${base}/good`)).resolves.toMatchObject({
			settled: true,
		});
		expect(childOf(web)?.pid).toBe(child?.pid);
	});

	it("does not interrupt a concurrent sibling when a navigation is cancelled", async () => {
		const base = await listen();
		hangingRequestEntered = Promise.withResolvers<void>();
		const barrier = phaseBarrier("extraction");
		const web = runtime(barrier.instrumentation);
		const controller = new AbortController();
		const sibling = web.render(`${base}/good`);
		await barrier.entered;
		const cancelled = web.render(`${base}/hang`, controller.signal);
		await hangingRequestEntered.promise;
		const child = childOf(web);
		const reason = new Error("fixture concurrent render cancelled");
		try {
			controller.abort(reason);
			await expect(cancelled).rejects.toBe(reason);
			const state = web as unknown as {
				activeContexts: Set<{ close(): Promise<void> }>;
			};
			expect(state.activeContexts.size).toBe(1);
			expect(child?.exitCode).toBeNull();
			barrier.release();
			await expect(sibling).resolves.toMatchObject({ settled: true });
			expect(childOf(web)?.pid).toBe(child?.pid);
		} finally {
			barrier.release();
		}
	});

	it("stop waits for an aborted navigation before witnessing process exit", async () => {
		const base = await listen();
		hangingRequestEntered = Promise.withResolvers<void>();
		const web = runtime();
		const controller = new AbortController();
		const active = web.render(`${base}/hang`, controller.signal);
		let settled = false;
		void active.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		await hangingRequestEntered.promise;
		const child = childOf(web);
		const reason = new Error("fixture render cancelled before shutdown");
		controller.abort(reason);
		await web.stop();

		expect(settled).toBe(true);
		await expect(active).rejects.toBe(reason);
		expectTerminal(child);
	});

	it("fails collateral reads explicitly and relaunches only after transport exit", async () => {
		const base = await listen();
		const web = runtime();
		const left = web.render(`${base}/changing`);
		const right = web.render(`${base}/changing`);
		const firstChild = await waitForChild(web);
		expect(firstChild).toBeDefined();
		firstChild?.kill("SIGKILL");
		const outcomes = await Promise.allSettled([left, right]);
		expect(outcomes.every((outcome) => outcome.status === "rejected")).toBe(
			true,
		);
		if (
			firstChild &&
			firstChild.exitCode === null &&
			firstChild.signalCode === null
		) {
			await new Promise<void>((resolve) =>
				firstChild.once("exit", () => resolve()),
			);
		}
		const recovered = await web.render(`${base}/good`);
		expect(recovered.visibleText).toContain("Fixture ready");
		expect(childOf(web)?.pid).not.toBe(firstChild?.pid);
	});

	it("stops during launch and witnesses the owned process exit before return", async () => {
		const base = await listen();
		const barrier = phaseBarrier("launch");
		const web = runtime(barrier.instrumentation);
		const active = web.render(`${base}/good`);
		let settled = false;
		void active.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		await barrier.entered;
		const child = childOf(web);
		expect(child?.exitCode).toBeNull();
		const stopping = web.stop();
		barrier.release();
		await stopping;
		expect(settled).toBe(true);
		await expect(active).rejects.toThrow();
		expectTerminal(child);
	});

	it("stops during active navigation and witnesses read settlement before return", async () => {
		const base = await listen();
		hangingRequestEntered = Promise.withResolvers<void>();
		const web = runtime();
		const active = web.render(`${base}/hang`);
		let settled = false;
		void active.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		await hangingRequestEntered.promise;
		const child = childOf(web);
		expect(child?.exitCode).toBeNull();
		await web.stop();
		expect(settled).toBe(true);
		await expect(active).rejects.toThrow();
		expectTerminal(child);
	});

	it("stops during extraction and witnesses the owned process exit before return", async () => {
		const base = await listen();
		const barrier = phaseBarrier("extraction");
		const web = runtime(barrier.instrumentation);
		const active = web.render(`${base}/good`);
		let settled = false;
		void active.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		await barrier.entered;
		const child = childOf(web);
		expect(child?.exitCode).toBeNull();
		const stopping = web.stop();
		barrier.release();
		await stopping;
		expect(settled).toBe(true);
		await expect(active).rejects.toThrow();
		expectTerminal(child);
	});

	it("rejects read settlement and retains custody when fresh-context close fails", async () => {
		const base = await listen();
		const barrier = phaseBarrier("extraction");
		const web = runtime(barrier.instrumentation);
		const active = web.render(`${base}/good`);
		await barrier.entered;
		const state = web as unknown as {
			activeContexts: Set<{ close(): Promise<void> }>;
		};
		const context = [...state.activeContexts][0];
		expect(context).toBeDefined();
		if (!context) throw new Error("fixture context unavailable");
		vi.spyOn(context, "close").mockRejectedValueOnce(
			new Error("fixture context close failure"),
		);
		barrier.release();
		await expect(active).rejects.toThrow("fixture context close failure");
		expect(state.activeContexts.size).toBe(1);
		await web.stop();
		expect(state.activeContexts.size).toBe(0);
	});

	it("stops concurrent active reads and witnesses process exit before return", async () => {
		const base = await listen();
		const barrier = phaseBarrier("extraction", 2);
		const web = runtime(barrier.instrumentation);
		const reads = [web.render(`${base}/good`), web.render(`${base}/good`)];
		let settled = 0;
		for (const read of reads) {
			void read.then(
				() => {
					settled += 1;
				},
				() => {
					settled += 1;
				},
			);
		}
		await barrier.entered;
		const child = childOf(web);
		expect(child?.exitCode).toBeNull();
		const stopping = web.stop();
		barrier.release();
		await stopping;
		expect(settled).toBe(2);
		const outcomes = await Promise.allSettled(reads);
		expect(outcomes.every((outcome) => outcome.status === "rejected")).toBe(
			true,
		);
		expectTerminal(child);
	});

	it("stops during settle and witnesses browser process exit before return", async () => {
		const base = await listen();
		const barrier = phaseBarrier("settle");
		const web = runtime(barrier.instrumentation);
		const active = web.render(`${base}/changing`);
		let settled = false;
		void active.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		await barrier.entered;
		const child = childOf(web);
		expect(child?.exitCode).toBeNull();
		const stopping = web.stop();
		barrier.release();
		await stopping;
		expect(settled).toBe(true);
		await expect(active).rejects.toThrow();
		expectTerminal(child);
		await expect(web.render(`${base}/good`)).rejects.toThrow("stopping");
	});
});

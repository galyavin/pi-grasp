import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createWebViewTool } from "../src/web-visual.js";
import { WebRuntime } from "../src/web-runtime.js";
import { inspectImage, MAX_IMAGE_BYTES } from "../src/media.js";
import { createWebReadTool } from "../src/web.js";
import { DocumentStore, prepareHtml } from "../src/documents.js";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const call = (tool: any, input: any, signal?: AbortSignal, context?: any) => tool.execute("visual", input, signal, undefined, context);

it("reads an image once, identifies its exact bytes, and keeps bytes out of metadata", async () => {
	const fetch = vi.fn(async () => new Response(png, { headers: { "content-type": "image/png" } }));
	const result = await call(createWebViewTool(undefined, fetch), { url: "https://example.test/chart.png", mode: "image" });
	expect(fetch).toHaveBeenCalledTimes(1);
	expect(result.details.image).toMatchObject({ width: 1, height: 1, mime_type: "image/png", encoded_bytes: png.length, sha256: createHash("sha256").update(png).digest("hex") });
	expect(result.details.model_visibility).toBe("not_verified");
	expect(Buffer.from(result.content[1].data, "base64")).toEqual(png);
	expect(JSON.stringify(result.details)).not.toContain(png.toString("base64"));
});

it("validates mode, selector, wait and model support before any acquisition", async () => {
	const fetch = vi.fn(), capture = vi.fn(), tool = createWebViewTool({ capture }, fetch);
	for (const input of [
		{ url: "file:///chart", mode: "image" }, { url: "https://x.test", mode: "other" },
		{ url: "https://x.test", mode: "image", wait_ms: 0 }, { url: "https://x.test", mode: "image", selector: "img" },
		{ url: "https://x.test", mode: "screenshot", selector: " " }, { url: "https://x.test", mode: "screenshot", wait_ms: 5001 },
	]) await expect(call(tool, input)).rejects.toThrow();
	await expect(call(tool, { url: "https://x.test", mode: "image" }, undefined, { model: { input: ["text"] } })).rejects.toThrow("image_input_unavailable");
	expect(fetch).not.toHaveBeenCalled(); expect(capture).not.toHaveBeenCalled();
});

it("rejects unsupported, truncated, animated and oversized encodings without decoding", () => {
	expect(() => inspectImage(Buffer.from("<svg>image</svg>"))).toThrow("unsupported_image");
	expect(() => inspectImage(png.subarray(0, -1))).toThrow("invalid_image");
	const huge = Buffer.from(png); huge.writeUInt32BE(20_000, 16); huge.writeUInt32BE(20_000, 20);
	expect(() => inspectImage(huge)).toThrow("image_pixel_limit");
	expect(() => inspectImage(Buffer.alloc(MAX_IMAGE_BYTES + 1))).toThrow("image_byte_limit");
	const animated = Buffer.from(png); animated.write("acTL", 37, "ascii");
	expect(() => inspectImage(animated)).toThrow("animated PNG");
});

it("delivers genuine JPEG and WebP encodings using magic bytes, independent of the MIME header", async () => {
	// Chromium/Pillow fixtures: a red pixel and a blue pixel, 2×1.
	for (const [filename, mime] of [["visual-2x1.jpg", "image/jpeg"], ["visual-2x1.webp", "image/webp"], ["visual-2x1-lossless.webp", "image/webp"]]) {
		const bytes = readFileSync(new URL(`fixtures/${filename}`, import.meta.url));
		const result = await call(createWebViewTool(undefined, async () => new Response(bytes, { headers: { "content-type": "application/octet-stream" } })), { url: "https://x.test/image", mode: "image" });
		expect(result.details.image).toMatchObject({ width: 2, height: 1, mime_type: mime });
		expect(Buffer.from(result.content[1].data, "base64")).toEqual(bytes);
		expect(() => inspectImage(bytes.subarray(0, -1))).toThrow();
		if (filename === "visual-2x1.webp") {
			const conflicting = Buffer.from(bytes); conflicting.writeUIntLE(3, 24, 3);
			expect(() => inspectImage(conflicting)).toThrow("inconsistent WebP dimensions");
			// Strip the extended header and color profile to exercise simple lossy WebP.
			const frame = bytes.subarray(bytes.indexOf("VP8 ", 12));
			const simple = Buffer.concat([bytes.subarray(0, 12), frame]); simple.writeUInt32LE(simple.length - 8, 4);
			expect(inspectImage(simple)).toEqual({ width: 2, height: 1, mimeType: "image/webp" });
		}
	}
});

it("bounds actual streamed bytes and joins body cancellation, even when fetch ignores abort", async () => {
	let cancelled = false;
	const oversized = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(MAX_IMAGE_BYTES + 1)); }, async cancel() { await new Promise(r => setTimeout(r, 5)); cancelled = true; } });
	await expect(call(createWebViewTool(undefined, async () => new Response(oversized)), { url: "https://x.test/image", mode: "image" })).rejects.toThrow("image_byte_limit");
	expect(cancelled).toBe(true);
	let reading!: () => void; const entered = new Promise<void>(r => { reading = r; }); cancelled = false;
	const controller = new AbortController();
	const tool = createWebViewTool(undefined, async () => new Response(new ReadableStream({ pull() { reading(); }, async cancel() { await new Promise(r => setTimeout(r, 5)); cancelled = true; } })));
	const pending = call(tool, { url: "https://x.test/image", mode: "image" }, controller.signal);
	await entered; controller.abort(new Error("caller stopped"));
	await expect(pending).rejects.toThrow("caller stopped"); expect(cancelled).toBe(true);
});

it("admits only two simultaneous visual calls and releases admission after errors", async () => {
	let release!: () => void; const barrier = new Promise<void>(r => { release = r; });
	const tool = createWebViewTool(undefined, async () => { await barrier; return new Response(png); });
	const input = { url: "https://x.test/a.png", mode: "image" };
	const calls = [call(tool, input), call(tool, input)];
	await expect(call(tool, input)).rejects.toThrow("visual_busy"); release(); await Promise.all(calls);
	await expect(call(tool, input)).resolves.toBeDefined();
});

it("retains bounded figure discovery across snapshot expansion without fetching figures", async () => {
	const store = new DocumentStore();
	const html = '<base href="https://assets.example.test/docs/"><main><h1>Results</h1><p>' + "Measured throughput context. ".repeat(40) + '</p><figure><img id="figure" src="chart.png" alt="Throughput"><figcaption>Requests per second.</figcaption></figure><canvas id="interactive"></canvas><svg id="diagram"><title>Architecture</title></svg></main>';
	const fetch = vi.fn(async () => new Response(html, { headers: { "content-type": "text/html" } }));
	const read = createWebReadTool(undefined, fetch, store);
	const first = await call(read, { url: "https://example.test/report" });
	expect(first.details.media.items).toEqual([
		{ kind: "image", url: "https://assets.example.test/docs/chart.png", selector: '[id="figure"]', alt: "Throughput", caption: "Requests per second." },
		{ kind: "canvas", selector: '[id="interactive"]' }, { kind: "svg", selector: '[id="diagram"]', alt: "Architecture" },
	]);
	const restored = await call(read, { document_id: first.details.document_id });
	expect(restored.details.media).toEqual(first.details.media); expect(fetch).toHaveBeenCalledTimes(1);
	expect(store.links(first.details.document_id).links).toEqual([]);
	const many = prepareHtml('<main>' + '<img src="/chart.png" alt="figure">'.repeat(30) + '</main>', 'https://x.test', undefined, true);
	expect(many.media?.items).toHaveLength(20); expect(many.media?.truncated).toBe(true);
	expect(JSON.stringify(many.media!.items).length).toBeLessThanOrEqual(8000);
	const unsafe = prepareHtml('<img src="data:image/svg+xml,secret"><img src="https://user:pass@example.test/x">', 'https://x.test', undefined, true);
	expect(unsafe.media!.items.every(item => !item.url)).toBe(true);
});

const chartScript = `const c=document.querySelector('canvas');const x=c.getContext('2d');x.fillStyle='white';x.fillRect(0,0,640,360);x.fillStyle='#111827';x.font='24px sans-serif';x.fillText('Requests per second',24,36);x.font='20px sans-serif';x.fillText('Alpha: 40',24,94);x.fillText('Beta: 80',24,154);x.fillStyle='#2463eb';x.fillRect(160,70,160,32);x.fillStyle='#16a34a';x.fillRect(160,130,320,32);x.fillStyle='#111827';x.fillText('Larger is better; same hardware',24,230);`;
describe("owned Chromium visual acquisition", { timeout: 20_000 }, () => {
	let base: string, runtime: WebRuntime;
	const server = createServer((req, res) => {
		if (req.url === "/direct.png") { res.writeHead(200, { "content-type": "image/png" }); res.end(png); return; }
		res.writeHead(200, { "content-type": "text/html" });
		if (req.url === "/late-element") {
			res.end(`<html><body><script>setTimeout(()=>{document.body.innerHTML='<canvas id="chart" width="640" height="360"></canvas>';${chartScript}},75)</script></body></html>`);
			return;
		}
		const below = req.url === "/below", huge = req.url === "/huge";
		res.end(`<html><body style="margin:0">${below ? '<p style="height:1800px">Article before chart</p>' : ''}<canvas id="chart" width="640" height="360" ${huge ? 'style="width:20000px;height:20000px"' : ''}></canvas><script>${req.url === "/delayed" ? `setTimeout(()=>{${chartScript}},150)` : chartScript}</script></body></html>`);
	});
	beforeAll(async () => {
		await new Promise<void>(r => server.listen(0, "127.0.0.1", r)); base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		runtime = new WebRuntime({}, { publicWebTestPolicy: { allowPrivateOrigins: new Set([base]) } }, process.env.PI_GRASP_TEST_BROWSER);
	});
	afterAll(async () => { try { await runtime?.stop(); } finally { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); } });
	it("captures a canvas-only page and a chart below the viewport, with identical chart pixels", async () => {
		const tool = createWebViewTool(runtime);
		const top = await call(tool, { url: base, mode: "screenshot", selector: "#chart", wait_ms: 0 });
		const below = await call(tool, { url: base + "/below", mode: "screenshot", selector: "#chart", wait_ms: 0 });
		expect(top.details.image).toMatchObject({ width: 640, height: 360, mime_type: "image/png" });
		expect(below.details.image.sha256).toBe(top.details.image.sha256);
		expect(below.details.region.y).toBeGreaterThan(1700);
		const delayed = await call(tool, { url: base + "/delayed", mode: "screenshot", selector: "#chart", wait_ms: 300 });
		expect(delayed.details.image.sha256).toBe(top.details.image.sha256);
		const viewport = await call(tool, { url: base, mode: "screenshot", wait_ms: 0 });
		expect(viewport.details.image).toMatchObject({ width: 1280, height: 900 });
		expect(viewport.details.visual_completeness).toBe("not_established");
	}, 20_000);
	it("rejects ambiguous or invalid selectors and excessive capture size", async () => {
		const tool = createWebViewTool(runtime);
		await expect(call(tool, { url: base, mode: "screenshot", selector: "body,canvas", wait_ms: 0 })).rejects.toThrow("visual_selector_ambiguous");
		await expect(call(tool, { url: base, mode: "screenshot", selector: "[", wait_ms: 0 })).rejects.toThrow();
		await expect(call(tool, { url: base + "/huge", mode: "screenshot", selector: "canvas", wait_ms: 0 })).rejects.toThrow("image_pixel_limit");
	});
	it("cancels a waiting capture and can immediately perform another", async () => {
		const controller = new AbortController();
		const pending = runtime.capture(base, { selector: "#missing", wait_ms: 0 }, controller.signal);
		const timer = setTimeout(() => controller.abort(new Error("stop capture")), 150);
		try { await expect(pending).rejects.toThrow("stop capture"); } finally { clearTimeout(timer); }
		expect((await runtime.capture(base, { wait_ms: 0 })).width).toBe(1280);
	});
	it("identifies a missing selector after waiting, then captures delayed and existing targets", async () => {
		// The timeout also bounds the first page load, which can exceed 500 ms on a cold browser on a slow runner.
		const bounded = new WebRuntime({ navigationTimeoutMs: 3000 }, { publicWebTestPolicy: { allowPrivateOrigins: new Set([base]) } }, process.env.PI_GRASP_TEST_BROWSER);
		try {
			await expect(bounded.capture(base, { selector: "#no-such-trial-element", wait_ms: 0 })).rejects.toThrow("visual_selector_missing");
			expect((await bounded.capture(base + "/late-element", { selector: "#chart", wait_ms: 0 })).width).toBe(640);
			expect((await bounded.capture(base, { selector: "#chart", wait_ms: 0 })).width).toBe(640);
		} finally { await bounded.stop(); }
		expect(bounded.hasLiveProcess()).toBe(false);
	}, 15_000);
	it("enforces the acquisition deadline across a pending graphic and joins runtime shutdown", async () => {
		const bounded = new WebRuntime({ acquisitionDeadlineMs: 1200 }, { publicWebTestPolicy: { allowPrivateOrigins: new Set([base]) } }, process.env.PI_GRASP_TEST_BROWSER);
		try {
			await expect(bounded.capture(base, { wait_ms: 5000 })).rejects.toThrow("visual_deadline");
		} finally { await bounded.stop(); }
		expect(bounded.hasLiveProcess()).toBe(false);
	});
});

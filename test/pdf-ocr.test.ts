import { testNativeOwner } from "./runtime-fixture.js";
import { runtimePaths } from "../src/runtime-paths.js";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Check } from "typebox/value";
import { DocumentWorker } from "../src/document-worker.js";
import { DocumentStore } from "../src/documents.js";
import { createWebReadTool } from "../src/web.js";

const runtime = runtimePaths().python;
const python = process.env.PI_GRASP_TEST_PYTHON ?? (existsSync(runtime) ? runtime : process.platform === "win32" ? "python.exe" : "/usr/bin/python3");
const workers = new Set<DocumentWorker>();
const directories = new Set<string>();
const url = "https://fixture.test/report.pdf";
type ReadTool = ReturnType<typeof createWebReadTool>;
const call = (tool: ReadTool, input: any, signal?: AbortSignal) => tool.execute("ocr-test", input, signal, undefined, {} as never);
const response = (bytes: Uint8Array) => new Response(bytes as BodyInit, { headers: { "content-type": "application/pdf" } });

function worker(workerPath?: string): DocumentWorker {
	const result = new DocumentWorker({ ...testNativeOwner, ...(workerPath ? { pythonExecutable: python, workerPath } : {}) });
	workers.add(result);
	return result;
}

async function workerFixture(source: (directory: string) => string): Promise<{ directory: string; path: string }> {
	const directory = await mkdtemp(resolve(tmpdir(), "pdf-ocr-test-"));
	directories.add(directory);
	const path = resolve(directory, "worker.py");
	await writeFile(path, source(directory));
	return { directory, path };
}

afterEach(async () => {
	await Promise.all([...workers].map((item) => item.stop()));
	workers.clear();
	await Promise.all([...directories].map((directory) => rm(directory, { recursive: true, force: true })));
	directories.clear();
});

it("admits explicit OCR in the tool schema and rejects incompatible acquisitions before IO", async () => {
	const fetch = vi.fn(async () => response(new TextEncoder().encode("%PDF-fixture")));
	const tool = createWebReadTool(undefined, fetch);
	expect(Check(tool.parameters, { url, pages: [1], ocr: "always" })).toBe(true);
	expect(Check(tool.parameters, { url, pages: [1], ocr: "sometimes" })).toBe(false);
	for (const input of [
		{ url, ocr: "always" }, { url, pages: [], ocr: "always" },
		{ document_id: "stored", pages: [1], ocr: "always" }, { cursor: "cursor", pages: [1], ocr: "always" },
		{ url, pages: [1], ocr: "always", render: "always" },
		{ url, pages: [1], ocr: "always", content_mode: "full" }, { url, pages: [1], ocr: "sometimes" },
	]) await expect(call(tool, input)).rejects.toThrow("ocr=");
	expect(fetch).not.toHaveBeenCalled();
});

it("rejects non-PDF responses instead of silently performing another representation", async () => {
	const render = vi.fn();
	const tool = createWebReadTool({ render }, async () => new Response("<html><body>Not a PDF</body></html>", { headers: { "content-type": "text/html" } }));
	await expect(call(tool, { url, pages: [1], ocr: "always" })).rejects.toThrow("PDF responses");
	expect(render).not.toHaveBeenCalled();
});

it("validates forced page selection before spawning and rejects native or missing worker output", async () => {
	const invalid = worker("does-not-exist.py");
	await expect(invalid.extract(new Uint8Array(), { forceOcr: true })).rejects.toThrow("explicit PDF pages");
	await expect(invalid.extract(new Uint8Array(), { forceOcr: true, pages: Array.from({ length: 21 }, (_, i) => i + 1) })).rejects.toThrow("at most 20");
	for (const pages of [[{ page: 1, text: "native fallback", method: "text" }], []]) {
		const fixture = await workerFixture(() => `import json,sys\nsys.stdin.buffer.read()\nprint(${JSON.stringify(JSON.stringify({ pages, total_pages: 1, warnings: [] }))})\n`);
		const tool = createWebReadTool(undefined, async () => response(new TextEncoder().encode("%PDF-fixture")), undefined, worker(fixture.path));
		await expect(call(tool, { url, pages: [1], ocr: "always" })).rejects.toThrow("missing pages or non-OCR text");
	}
});

it("cancels an active forced OCR process through web_read", async () => {
	const fixture = await workerFixture((directory) => `import pathlib,sys,time\nassert '--force-ocr' in sys.argv\nsys.stdin.buffer.read()\npathlib.Path(${JSON.stringify(resolve(directory, "started"))}).write_text('started')\ntime.sleep(30)\n`);
	const tool = createWebReadTool(undefined, async () => response(new TextEncoder().encode("%PDF-fixture")), undefined, worker(fixture.path));
	const controller = new AbortController();
	const operation = call(tool, { url, pages: [1], ocr: "always" }, controller.signal);
	const rejected = expect(operation).rejects.toThrow("caller cancelled");
	try {
		await vi.waitFor(() => expect(existsSync(resolve(fixture.directory, "started"))).toBe(true), { timeout: 3000 });
	} finally { controller.abort(new Error("caller cancelled")); }
	await rejected;
});

describe.skipIf(!existsSync(runtime))("forced OCR through web_read and the real PDF worker", () => {
	it("recovers searchable scanned text from the same bytes while preserving earlier snapshots and distinguishing changed bytes", async () => {
		// The scanned.pdf fixture with only a native 'Page 1' label added via PDFium.
		const original = await readFile("test/fixtures/documents/mixed-scan.pdf");
		let acquired = original;
		const fetch = vi.fn(async () => response(acquired));
		const tool = createWebReadTool(undefined, fetch, new DocumentStore(), worker());
		const native = await call(tool, { url, pages: [1] });
		expect(native.details.text).toBe("Page 1");
		expect((native.details.pdf as any).pages[0].method).toBe("text");
		const forced = await call(tool, { url, pages: [1], ocr: "always", include_images: true });
		expect(forced.details.text).toMatch(/SCANNED OCR SIGNAL 4827/i);
		expect((forced.details.pdf as any).pages[0].method).toBe("ocr");
		expect(forced.details.document_id).not.toBe(native.details.document_id);
		expect((forced.details.pdf as any).source_sha256).toBe((native.details.pdf as any).source_sha256);
		expect(forced.content.some((block) => block.type === "image")).toBe(true);
		const found = await call(tool, { document_id: forced.details.document_id, find_text: "4827" });
		expect(found.details.matches).toBe(1);
		expect(found.details.text).toContain("4827");
		expect((await call(tool, { document_id: native.details.document_id })).details.text).toBe("Page 1");
		expect(fetch).toHaveBeenCalledTimes(2);
		acquired = Buffer.concat([original, Buffer.from("\n% changed source bytes\n")]);
		const changed = await call(tool, { url, pages: [1], ocr: "always" });
		expect(changed.details.text).toMatch(/SCANNED OCR SIGNAL 4827/i);
		expect((changed.details.pdf as any).source_sha256).toBe(createHash("sha256").update(acquired).digest("hex"));
		expect((changed.details.pdf as any).source_sha256).not.toBe((forced.details.pdf as any).source_sha256);
	}, 30_000);

	it.each(["failure", "empty"])("reports %s OCR honestly even when images are requested", async (outcome) => {
		const fixture = await workerFixture(() => `import runpy,sys,types\nclass FixtureOCR:\n def __call__(self,image):\n  ${outcome === "failure" ? "raise RuntimeError('fixture OCR failure')" : "return types.SimpleNamespace(txts=[])"}\nsys.modules['rapidocr']=types.SimpleNamespace(RapidOCR=FixtureOCR)\nnamespace=runpy.run_path(${JSON.stringify(resolve("python/document_worker.py"))})\nraise SystemExit(namespace['main']())\n`);
		const bytes = await readFile("test/fixtures/documents/mixed-scan.pdf");
		const tool = createWebReadTool(undefined, async () => response(bytes), undefined, worker(fixture.path));
		if (outcome === "failure") {
			await expect(call(tool, { url, pages: [1], ocr: "always", include_images: true })).rejects.toThrow("OCR failed on page 1");
		} else {
			const result = await call(tool, { url, pages: [1], ocr: "always", include_images: true });
			expect(result.details.text).toBe("");
			expect((result.details.pdf as any).warnings).toContain("OCR found no text on page 1");
			expect((result.details.pdf as any).pages[0].method).toBe("ocr");
			expect(result.details.partial).toBe(true);
			expect(result.content.some((block) => block.type === "image")).toBe(true);
		}
	});
});

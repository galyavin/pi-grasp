import { testNativeOwner } from "./runtime-fixture.js";
import { runtimePaths } from "../src/runtime-paths.js";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DocumentWorker } from "../src/document-worker.js";
import { createWebReadTool } from "../src/web.js";
import { DocumentStore } from "../src/documents.js";

const call = (tool: any, input: any, context?: any) => tool.execute("test", input, undefined, undefined, context);

it("validates visual requests before IO and returns text when the model advertises no image support", async () => {
	const fetch = vi.fn(async () => new Response("%PDF-fixture", { headers: { "content-type": "application/pdf" } }));
	const extract = vi.fn(async () => ({ text: "Text survives", pages: [{ page: 1, start: 0, end: 13, method: "text" as const }], total_pages: 1, omitted_pages: 0, warnings: [] }));
	const tool = createWebReadTool(undefined, fetch, new DocumentStore(), { extract });
	for (const input of [{ url: "https://e.test/a", include_images: true }, { document_id: "x", pages: [1], include_images: true }, { url: "https://e.test/a", pages: [1, 2, 3, 4], include_images: true }, { url: "https://e.test/a", pages: [1], include_images: true, render: "always" }]) {
		await expect(call(tool, input)).rejects.toThrow();
	}
	expect(fetch).not.toHaveBeenCalled();
	const result = await call(tool, { url: "https://e.test/a", pages: [1], include_images: true }, { model: { input: ["text"] } });
	expect(result.details.text).toBe("Text survives");
	expect(extract.mock.calls[0]?.[1]).toMatchObject({ includeImages: false });
	expect(result.content.every((block: any) => block.type === "text")).toBe(true);
	expect(result.details.visual.omitted_pages[0].reason).toContain("model_does_not_advertise");
});

const runtime = runtimePaths().python;
describe.skipIf(!existsSync(runtime))("production PDF visual acquisition", () => {
	it.each([
		{ fixture: "native", signal: "31415", method: "text" },
		{ fixture: "scanned", signal: "4827", method: "ocr" },
	])("returns $fixture text and a genuine page PNG from the same bytes, without caching image payloads", async ({ fixture, signal, method }) => {
		const worker = new DocumentWorker(testNativeOwner);
		try {
			const bytes = await readFile(`test/fixtures/documents/${fixture}.pdf`);
			const fetch = vi.fn(async () => new Response(bytes, { headers: { "content-type": "application/pdf" } }));
			const store = new DocumentStore(), tool = createWebReadTool(undefined, fetch, store, worker);
			const result = await call(tool, { url: "https://e.test/a.pdf", pages: [1], include_images: true });
			const png = result.content.find((block: any) => block.type === "image");
			expect(Buffer.from(png.data, "base64").subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
			expect(result.details.text).toContain(signal);
			expect(result.details.pdf.pages[0].method).toBe(method);
			expect(result.details.pdf.source_sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
			expect(result.details.visual.attached_pages[0].page).toBe(1);
			expect(result.details.visual.model_visibility).toBe("not_verified");
			const stored = await call(tool, { document_id: result.details.document_id });
			expect(stored.details.visual).toBeUndefined();
			expect(JSON.stringify(stored)).not.toContain(png.data);
			expect(JSON.stringify(result.details)).not.toContain(png.data);
			expect(fetch).toHaveBeenCalledTimes(1);
		} finally { await worker.stop(); }
	}, 65_000);
});

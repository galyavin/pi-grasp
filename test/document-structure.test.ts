import { afterEach, expect, test, vi } from "vitest";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DocumentLibrary } from "../src/document-library.js";
import { passageRanges, structureUnits, validateLayout } from "../src/document-layout.js";
import type { DocumentLayoutPage, StructureAnchor } from "../src/document-layout.js";
import { documentTools } from "../src/document-tools.js";
import { Check } from "typebox/value";

const roots: string[] = [], owners: DocumentLibrary[] = [];
afterEach(async () => { await Promise.all(owners.splice(0).map(o => o.stop())); await Promise.all(roots.splice(0).map(r => rm(r, { recursive: true, force: true }))); });
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
function page(number = 2, profile = "layout-one"): DocumentLayoutPage {
	return { page: number, profile, width: 600, height: 800, coordinate_system: "pdf_canvas_top_left", warnings: [], blocks: [
		{ id: "table", kind: "table", text: "", provenance: "inferred", bbox: [30, 100, 500, 300], related_ids: ["caption", "note", "unrecovered-reference"], table: { rows: 2, columns: 2, cells: [
			{ row: 0, column: 0, row_span: 1, column_span: 1, text: "Model", column_header: true, row_header: false },
			{ row: 0, column: 1, row_span: 1, column_span: 1, text: "Accuracy (%)", column_header: true, row_header: false },
			{ row: 1, column: 0, row_span: 1, column_span: 1, text: "Mamba", column_header: false, row_header: true },
			{ row: 1, column: 1, row_span: 1, column_span: 1, text: "99.8", column_header: false, row_header: false },
		] } },
		{ id: "caption", kind: "caption", text: "Selective copying performance", provenance: "inferred", related_ids: [] },
		{ id: "note", kind: "paragraph", text: "Only measured with sequence length 4096.", provenance: "native", related_ids: [] },
	] };
}
async function fixture(extra: { layout?: DocumentLayoutPage; missing?: boolean; embed?: boolean } = {}) {
	const directory = await mkdtemp(join(tmpdir(), "pi-structure-")); roots.push(directory);
	const native = "Flat source text without table associations.";
	const worker = { layoutProfile: extra.missing ? undefined : extra.layout?.profile ?? "layout-one",
		file: vi.fn(async (_path: string, request: any) => request.operation === "inventory" ? { total_pages: 2, outline: [], warnings: [] } : request.operation === "render" ? { total_pages: 2, image: { page: request.page, width: 1, height: 1, data: "AA==", mimeType: "image/png" as const }, warnings: [] } : { page: request.page, total_pages: 2, text: native, start: 0, end: native.length, total_chars: native.length, revision: sha(native), method: "text" as const, warnings: [] }),
		layout: vi.fn(async (_path: string, number: number) => extra.layout ?? page(number)),
	};
	const embedText = vi.fn(async (texts: string[], kind: string) => texts.map(t => kind === "query" || t.includes("99.8") ? [0, 1] : [1, 0]));
	const embedding = extra.embed ? { profile: "eg2-test", dimensions: 2, embedText, embedImage: async () => [0, 1] } : undefined;
	const fetch = vi.fn(async () => new Response("%PDF-test", { headers: { "content-type": "application/pdf" } }));
	const construct = () => { const o = new DocumentLibrary({ directory }, fetch, worker, embedding); owners.push(o); return o; };
	const library = construct();
	return { library, construct, directory, worker, fetch, embedText };
}
async function prepare(f: Awaited<ReturnType<typeof fixture>>, views: Array<"text" | "structure" | "semantic"> = ["structure"]) {
	let r = await f.library.prepare({ request_key: "prepare", url: "https://example.org/paper.pdf", pages: [2], views, max_units: 256 });
	for (let n = 0; r.status === "more" && n < 20; n++) r = await f.library.prepare({ action: "resume", request_key: "prepare", max_units: 256 });
	return r;
}
test("selected-page structure preserves relations, separates coverage and survives restart/index eviction", async () => {
	const f = await fixture({ embed: true }), r = await prepare(f, ["structure", "semantic"]);
	expect(r.status).toBe("complete"); expect(f.worker.layout).toHaveBeenCalledTimes(1);
	expect(f.worker.file.mock.calls.filter(([, req]) => req.operation !== "inventory").every(([, req]) => req.page === 2)).toBe(true);
	expect(r.available_coverage).toMatchObject({ structure: { complete: { ranges: [[2, 2]] }, missing: { count: 1 } }, semantic: { structure: { complete: { count: 1 } } } });
	const found = await f.library.search({ query: "accuracy of Mamba", source_ids: [r.source_id as string], mode: "semantic" });
	const hit = (found.results as any[]).find(h => h.structure_anchor?.object_id === "table"); expect(hit).toBeDefined();
	const read = await f.construct().read(hit.read);
	expect(read.details.text).toContain("99.8"); expect(read.details.related_parts).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "headers", text: expect.stringContaining("Accuracy (%)") }), expect.objectContaining({ id: "note", text: expect.stringContaining("Only measured") })]));
	expect(read.details.unresolved_related_ids).toEqual(["unrecovered-reference"]); expect(read.details.semantic_completeness).toBe("unverified");
	await f.library.prepare({ action: "evict_index", source_id: r.source_id as string });
	expect((await f.construct().read(hit.read)).details.text).toBe(read.details.text);
	expect((await f.library.prepare({ action: "inspect" })).sources).toMatchObject([{ available_coverage: { semantic: { structure: { missing: { count: 2 } } }, structure: { complete: { count: 1 } } } }]);
	await f.library.prepare({ action: "release", source_id: r.source_id as string });
	await expect(f.construct().read(hit.read)).rejects.toThrow();
});
test("long headers/notes stay readable with exact continuations while every embedding stays bounded", async () => {
	const layout = page(); layout.blocks[0]!.table!.cells[1]!.text = "HEADER ".repeat(1800) + "HEADER_END";
	layout.blocks[2]!.text = "qualification ".repeat(1600) + "NOTE_END";
	const f = await fixture({ layout, embed: true }), r = await prepare(f, ["structure", "semantic"]);
	expect(r.status).toBe("complete"); expect(f.embedText.mock.calls.every(([texts]) => texts.every(t => t.length <= 6500))).toBe(true);
	const inventory = await f.library.read({ source_id: r.source_id as string, metadata: "full" });
	const anchor = (inventory.details.structures as any[])[0].objects.find((b: any) => b.id === "table").anchor;
	const read = await f.library.read({ source_id: r.source_id as string, structure_anchor: anchor, max_chars: 500 });
	const parts = read.details.related_parts as any[];
	expect((read.details.text as string).length + parts.reduce((n, p) => n + p.text.length, 0)).toBeLessThanOrEqual(500);
	expect(parts.find(p => p.kind === "headers").next_structure_anchor).toMatchObject({ part: "headers", start: 0 });
	let cursor: StructureAnchor = parts.find(p => p.kind === "headers").next_structure_anchor, assembled = "";
	for (let n = 0; n < 40; n++) { const x = await f.library.read({ source_id: r.source_id as string, structure_anchor: cursor, max_chars: 500 }); assembled += x.details.text; if (!x.details.next_structure_anchor) break; cursor = x.details.next_structure_anchor as StructureAnchor; }
	expect(assembled).toContain("HEADER_END");
	const note = await f.library.read({ source_id: r.source_id as string, structure_anchor: { ...anchor, object_id: "note", start: layout.blocks[2]!.text.length - 100 }, max_chars: 500 }); expect(note.details.text).toContain("NOTE_END");
});
test("public structured anchors and part continuations use the same read call and retain exact revisions", async () => {
	const layout = page(); layout.blocks[0]!.table!.cells[1]!.text = "HEADER ".repeat(150) + "HEADER_END";
	layout.blocks[0]!.table!.cells[3]!.text = "99.8 ".repeat(300) + "BODY_END";
	layout.blocks[2]!.text = "qualification ".repeat(100) + "NOTE_END";
	const f = await fixture({ layout, embed: true }), source = await prepare(f, ["structure", "semantic"]);
	let library = f.library;
	const tools = documentTools(() => library), search = tools.find(t => t.name === "document_search")!, read = tools.find(t => t.name === "document_read")!;
	const found = await search.execute("search", { query: "99.8", source_ids: [source.source_id as string], mode: "semantic" }, undefined, undefined, undefined!);
	const hit = (found.details.results as any[]).find(h => h.anchor?.object_id === "table");
	expect(hit.anchor).toMatchObject({ view: "structure" }); expect(hit.structure_anchor).toBeUndefined(); expect(hit.read).toEqual({ anchor: hit.anchor });
	expect(read.parameters.properties).not.toHaveProperty("structure_anchor");
	const call = async (input: any) => {
		expect(Check(JSON.parse(JSON.stringify(read.parameters)), input)).toBe(true);
		const result = await read.execute("read", input, undefined, undefined, undefined!);
		expect(JSON.parse(result.content[0]!.text)).toEqual(result.details);
		return result.details;
	};
	const first = await call({ ...hit.read, context: "passage", max_chars: 500 });
	expect(first.anchor).toMatchObject({ view: "structure", revision: hit.anchor.revision }); expect(first.structure_anchor).toBeUndefined(); expect(first.next_structure_anchor).toBeUndefined();
	const calls = f.worker.file.mock.calls.length;
	await library.stop(); library = f.construct(); await library.prepare({ action: "evict_index", source_id: source.source_id as string });
	let body = first.text as string, next = first.next_read as any;
	for (let n = 0; next && n < 20; n++) { const result = await call(next); body += result.text; next = result.next_read; }
	expect(next).toBeUndefined(); expect(body).toContain("BODY_END");
	for (const part of (first.related_parts as any[]).filter(p => p.kind === "headers" || p.id === "note")) {
		let text = part.text, pending = part.next_read;
		for (let n = 0; pending && n < 20; n++) { expect(pending.max_chars).toBe(500); expect(pending.anchor.revision).toBe(hit.anchor.revision); const result = await call(pending); text += result.text; pending = result.next_read; }
		expect(pending).toBeUndefined(); expect(text.length).toBe(part.total_chars); expect(text).toContain(part.kind === "headers" ? "HEADER_END" : "NOTE_END");
	}
	expect(f.worker.file).toHaveBeenCalledTimes(calls); expect(f.fetch).toHaveBeenCalledTimes(1);
	await library.prepare({ action: "release", source_id: source.source_id as string });
	await expect(call(hit.read)).rejects.toThrow(); expect(f.fetch).toHaveBeenCalledTimes(1);
});
test("changed parser profiles retain old cited structure while new indexes use new extraction", async () => {
	const f = await fixture(), r = await prepare(f), inventory = await f.library.read({ source_id: r.source_id as string, metadata: "full" });
	const old = (inventory.details.structures as any[])[0].objects[0].anchor;
	f.worker.layoutProfile = "layout-two"; f.worker.layout.mockImplementation(async () => { const p = page(2, "layout-two"); p.blocks[0]!.table!.cells[3]!.text = "98.0"; return p; });
	const next = await f.library.prepare({ request_key: "new-profile", source_id: r.source_id as string, pages: [2], views: ["structure"] }); expect(next.status).toBe("complete");
	expect((await f.construct().read({ source_id: r.source_id as string, structure_anchor: old })).details.text).toContain("99.8");
	expect(JSON.parse(await readFile(join(f.directory, "catalog.json"), "utf8")).sources[r.source_id as string].layouts).toHaveProperty(old.revision);
});
test("missing structure runtime blocks only requested enrichment and never invokes setup", async () => {
	const f = await fixture({ missing: true }), r = await prepare(f);
	expect(r.status).toBe("blocked"); expect(f.worker.layout).not.toHaveBeenCalled();
	expect((await f.library.read({ source_id: r.source_id as string, pages: [2] })).details.text).toContain("Flat source");
	await f.library.prepare({ action: "resume", request_key: "prepare" }); expect(f.fetch).toHaveBeenCalledTimes(1); expect(f.worker.layout).not.toHaveBeenCalled();
});
test("a structure-vector deadline resumes indexing while a parser deadline needs explicit retry", async () => {
	for (const stage of ["index", "parser"] as const) {
		const f = await fixture({ embed: true }), r = await prepare(f, stage === "index" ? ["structure"] : ["text"]);
		const deadline = new AbortController(), timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
		if (stage === "parser") f.worker.layout.mockImplementationOnce(async () => { deadline.abort(new Error("trial deadline")); throw deadline.signal.reason; });
		else f.embedText.mockImplementation(async texts => {
			if (texts.some(t => t.includes("[row")) && !deadline.signal.aborted) { deadline.abort(new Error("trial deadline")); throw deadline.signal.reason; }
			return texts.map(() => [0, 1]);
		});
		let stopped;
		try { stopped = await f.library.prepare({ request_key: `deadline-${stage}`, source_id: r.source_id as string, pages: [2], views: [stage === "index" ? "semantic" : "structure"], max_units: 256 }); }
		finally { timeout.mockRestore(); }
		expect(stopped.status).toBe(stage === "index" ? "more" : "blocked");
		expect(stopped.errors).toEqual(stage === "index" ? [] : [expect.objectContaining({ unit: "structure-2", reason: expect.stringContaining("explicit retry") })]);
		const resumed = await f.library.prepare({ action: "resume", request_key: `deadline-${stage}`, max_units: 256 });
		expect(resumed.status).toBe(stage === "index" ? "complete" : "blocked");
		if (stage === "parser") expect(f.worker.layout).toHaveBeenCalledTimes(1);
	}
});
test("malformed geometry/profile/cells cannot become committed structure", async () => {
	for (const change of [(p: DocumentLayoutPage) => p.page = 1, (p: DocumentLayoutPage) => p.profile = "wrong", (p: DocumentLayoutPage) => p.blocks[0]!.bbox = [0, 0, 900, 100], (p: DocumentLayoutPage) => p.blocks[0]!.table!.cells[3]!.column = 9]) { const p = page(); change(p); expect(() => validateLayout(p, 2, "layout-one")).toThrow(); }
	const layout = page(); layout.blocks[0]!.bbox = [0, 0, 900, 100]; const f = await fixture({ layout }); expect((await prepare(f)).status).toBe("blocked");
	const catalog = JSON.parse(await readFile(join(f.directory, "catalog.json"), "utf8")); expect(Object.values(catalog.sources)[0]).toMatchObject({ layouts: {} });
});
test("structure table results do not crowd out other objects with repeated header fragments", async () => {
	const layout = page(); layout.blocks[0]!.table!.cells[3]!.text = "99.8 ".repeat(3000);
	layout.blocks[1]!.related_ids = ["table"];
	const f = await fixture({ layout, embed: true }), r = await prepare(f, ["structure", "semantic"]);
	const found = await f.library.search({ source_ids: [r.source_id as string], query: "99.8", mode: "semantic", limit: 25 });
	expect((found.results as any[]).filter(h => h.structure_anchor?.object_id === "table")).toHaveLength(1);
	expect((found.results as any[]).filter(h => h.structure_anchor?.object_id === "caption")).toHaveLength(0);
	// The caption remains separately readable without becoming another copy of the table in ranking.
	expect(structureUnits(layout.blocks[1]!, layout)[0]!.text).not.toContain("99.8");
	const hit = (found.results as any[]).find(h => h.structure_anchor?.object_id === "table");
	expect((await f.library.read(hit.read)).details.related_parts).toEqual(expect.arrayContaining([expect.objectContaining({ id: "caption" })]));
});
test("literal result limit bounds native and structured scanning together", async () => {
	const layout = page(); layout.blocks[0]!.table!.cells[3]!.text = "Flat ".repeat(500);
	const f = await fixture({ layout }), r = await prepare(f);
	const found = await f.library.search({ source_ids: [r.source_id as string], query: "Flat", mode: "literal", limit: 1 });
	expect(found.search_scan).toMatchObject({ complete: false, stop_reason: "result_limit", candidate_blocks: 1 });
	expect(found.results).toHaveLength(1);
});
test("passage boundaries preserve all UTF-16 units and respect hard bounds", () => {
	const text = ("Sentence ends here.\n\n".repeat(60) + "😀".repeat(600)).repeat(4), ranges = passageRanges(text);
	expect(ranges.map(r => text.slice(r.start, r.end)).join("")).toBe(text); expect(ranges.every(r => r.end - r.start <= 1800)).toBe(true);
	expect(ranges.every(r => !/[\uD800-\uDBFF]/.test(text[r.end - 1] ?? ""))).toBe(true);
	const p = page(); expect(structureUnits(p.blocks[0]!, p)[0]!.text).toContain("Accuracy (%)");
});

test("repeated passage bodies retain distinct local sections and literal body access", async () => {
	const layout = page();
	layout.blocks = [
		{ id: "carbon", kind: "heading", text: "Carbon isotope", provenance: "inferred", related_ids: [] },
		{ id: "oxygen", kind: "heading", text: "Oxygen isotope", provenance: "inferred", related_ids: [] },
		...[["p-carbon", "carbon"], ["p-oxygen", "oxygen"]].map(([id, section]) => ({ id: id!, kind: "paragraph" as const, text: "The detection threshold is 2.7 measured units.", provenance: "inferred" as const, related_ids: [], section_ids: [section!] })),
	];
	const f = await fixture({ layout }), r = await prepare(f);
	const found = await f.library.search({ source_ids: [r.source_id as string], query: "carbon isotope detection threshold", mode: "lexical" });
	expect((found.results as any[])[0].structure_anchor.object_id).toBe("p-carbon");
	const read = await f.library.read((found.results as any[])[0].read);
	expect(read.details.text).toBe(layout.blocks[2]!.text);
	expect(read.details.related_parts).toEqual([expect.objectContaining({ id: "carbon", relation: "section", text: "Carbon isotope", anchor: expect.objectContaining({ object_id: "carbon", start: 0, end: 14 }) })]);
	const literal = await f.library.search({ source_ids: [r.source_id as string], query: "detection threshold", mode: "literal" });
	expect((literal.results as any[]).map(h => h.structure_anchor.object_id)).toEqual(["p-carbon", "p-oxygen"]);
	expect(f.worker.file.mock.calls.filter(([, req]) => req.operation !== "inventory").every(([, req]) => req.page === 2)).toBe(true);
});

test("local headings share a bounded prefix while all related evidence has independent recovery", async () => {
	const layout = page();
	layout.blocks.push({ id: "chapter", kind: "heading", text: "GENERIC_CHAPTER ".repeat(1000), provenance: "inferred", related_ids: [] }, { id: "local", kind: "heading", text: "LOCAL_DISCRIMINATOR " + "local description ".repeat(1000) + "HEADING_END", provenance: "inferred", related_ids: [] });
	layout.blocks[0]!.section_ids = ["chapter", "local"];
	const f = await fixture({ layout, embed: true }), r = await prepare(f, ["structure", "semantic"]);
	const input = f.embedText.mock.calls.flatMap(([texts]) => texts).find(t => t.includes("[row") && t.includes("99.8"))!;
	expect(input).toContain("LOCAL_DISCRIMINATOR"); expect(input).not.toContain("GENERIC_CHAPTER"); expect(input).toContain("Selective copying performance"); expect(input).toContain("Accuracy (%)"); expect(input.length).toBeLessThanOrEqual(6500);
	const inventory = await f.library.read({ source_id: r.source_id as string, metadata: "full" });
	const anchor = (inventory.details.structures as any[])[0].objects[0].anchor;
	const read = await f.library.read({ source_id: r.source_id as string, structure_anchor: anchor, max_chars: 500 });
	const parts = read.details.related_parts as any[];
	expect((read.details.text as string).length + parts.reduce((n, p) => n + p.text.length, 0)).toBeLessThanOrEqual(500);
	const restarted = f.construct();
	for (const part of parts) {
		let assembled = part.text, cursor = part.next_structure_anchor;
		for (let n = 0; cursor && n < 60; n++) { const next = await restarted.read({ source_id: r.source_id as string, structure_anchor: cursor, max_chars: 1500 }); expect((next.details.text as string).length + (next.details.related_parts as any[]).reduce((n, p) => n + p.text.length, 0)).toBeLessThanOrEqual(1500); assembled += next.details.text; cursor = next.details.next_structure_anchor; }
		const expected = part.kind === "headers" ? part.total_chars : layout.blocks.find(b => b.id === part.id)!.text.length;
		expect(cursor).toBeUndefined(); expect(assembled.length).toBe(expected);
		if (part.id === "local") expect(assembled).toContain("HEADING_END");
	}
});

test("context revisions rebuild vectors, retain old heading citations and survive index eviction", async () => {
	const layout = page(); layout.blocks.push({ id: "section", kind: "heading", text: "Original section", provenance: "inferred", related_ids: [] }); layout.blocks[0]!.section_ids = ["section"];
	const f = await fixture({ layout, embed: true }), r = await prepare(f, ["structure", "semantic"]);
	const hit = (await f.library.search({ source_ids: [r.source_id as string], query: "99.8", mode: "semantic" })).results as any[];
	const old = hit.find(h => h.structure_anchor?.object_id === "table").read;
	const count = f.embedText.mock.calls.filter(([, kind]) => kind === "document").length;
	f.worker.layoutProfile = "layout-two";
	f.worker.layout.mockImplementation(async () => ({ ...layout, profile: "layout-two", blocks: layout.blocks.map(b => b.id === "section" ? { ...b, text: "Replacement section" } : b) }));
	let updated = await f.library.prepare({ request_key: "changed-context", source_id: r.source_id as string, pages: [2], views: ["structure", "semantic"], max_units: 256 });
	for (let n = 0; updated.status === "more" && n < 10; n++) updated = await f.library.prepare({ action: "resume", request_key: "changed-context", max_units: 256 });
	expect(updated.status).toBe("complete");
	expect(f.embedText.mock.calls.filter(([, kind]) => kind === "document").length).toBeGreaterThan(count);
	expect(f.embedText.mock.calls.flatMap(([texts]) => texts).some(t => t.includes("Replacement section") && t.includes("99.8"))).toBe(true);
	await f.library.prepare({ action: "evict_index", source_id: r.source_id as string });
	const read = await f.construct().read(old);
	expect(read.details.related_parts).toEqual(expect.arrayContaining([expect.objectContaining({ relation: "section", text: "Original section", anchor: expect.objectContaining({ revision: old.structure_anchor.revision }) })]));
	expect(read.details.text).toContain("99.8"); expect(f.fetch).toHaveBeenCalledTimes(1);
});

test("legacy vectors need exact-input rebuild; unchanged input resumes without embedding again", async () => {
	const f = await fixture({ embed: true }), r = await prepare(f, ["structure", "semantic"]);
	const path = join(f.directory, "catalog.json"), catalog = JSON.parse(await readFile(path, "utf8")), source = catalog.sources[r.source_id as string];
	for (const record of [...Object.values(source.pages), ...Object.values(source.layouts)] as any[]) for (const vectors of Object.values(record.vectors) as any[][]) for (const vector of vectors) delete vector.input_sha256;
	await writeFile(path, JSON.stringify(catalog));
	const legacy = await f.library.search({ source_ids: [r.source_id as string], query: "99.8", mode: "semantic" });
	expect(legacy.results).toEqual([]); expect(legacy.searched_coverage).toMatchObject([{ available_coverage: { semantic: { structure: { missing: { count: 2 } } } } }]);
	const before = f.embedText.mock.calls.filter(([, kind]) => kind === "document").length;
	await f.library.prepare({ request_key: "exact-input", source_id: r.source_id as string, pages: [2], views: ["semantic"], max_units: 256 });
	const rebuilt = f.embedText.mock.calls.filter(([, kind]) => kind === "document").length; expect(rebuilt).toBeGreaterThan(before);
	await f.library.prepare({ action: "resume", request_key: "exact-input", max_units: 256 });
	expect(f.embedText.mock.calls.filter(([, kind]) => kind === "document").length).toBe(rebuilt);
});

test("invalid section references are rejected without inventing missing hierarchy", async () => {
	const layout = page(); layout.blocks[0]!.section_ids = ["note"]; expect(() => validateLayout(layout, 2, "layout-one")).toThrow("heading");
	layout.blocks[0]!.section_ids = ["missing"]; expect(() => validateLayout(layout, 2, "layout-one")).toThrow("heading");
	delete layout.blocks[0]!.section_ids;
	const f = await fixture({ layout }), r = await prepare(f), inventory = await f.library.read({ source_id: r.source_id as string, metadata: "full" });
	const read = await f.library.read({ source_id: r.source_id as string, structure_anchor: (inventory.details.structures as any[])[0].objects[0].anchor });
	expect(read.details.section_context).toMatchObject({ membership: "unresolved", scope: "page_local" });
});

test("native input excludes ambiguous outline labels and reuse checks the complete title/body input", async () => {
	const f = await fixture({ embed: true }), original = f.worker.file.getMockImplementation()!;
	f.worker.file.mockImplementation(async (path, request) => request.operation === "inventory" ? { total_pages: 2, outline: [{ title: "UNSUPPORTED_OUTLINE_MEMBERSHIP", page: 2, level: 1 }], warnings: [] } : original(path, request));
	const r = await prepare(f, ["semantic"]);
	expect(f.embedText.mock.calls.flatMap(([texts]) => texts).every(t => !t.includes("UNSUPPORTED_OUTLINE_MEMBERSHIP"))).toBe(true);
	const path = join(f.directory, "catalog.json"), before = JSON.parse(await readFile(path, "utf8")), source = before.sources[r.source_id as string];
	const old = source.pages["text-2"].vectors["eg2-test"][0]; source.title = "Changed retained title";
	await writeFile(path, JSON.stringify(before));
	expect((await f.library.search({ source_ids: [r.source_id as string], query: "source text", mode: "semantic" })).results).toEqual([]);
	const prepared = await f.library.prepare({ request_key: "changed-title", source_id: r.source_id as string, pages: [2], views: ["semantic"], max_units: 256 }); expect(prepared.status).toBe("complete");
	const after = JSON.parse(await readFile(path, "utf8")).sources[r.source_id as string].pages["text-2"].vectors["eg2-test"][0];
	expect(after.input_sha256).not.toBe(old.input_sha256); expect(after.file).not.toBe(old.file);
	expect(f.embedText.mock.calls.flatMap(([texts]) => texts).some(t => t.startsWith("title: Changed retained title | text:"))).toBe(true);
});

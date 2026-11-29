/** Source geometry uses displayed-page PDF canvas units, origin at its top left. */
export interface DocumentRegion { page: number; bbox: [number, number, number, number]; unit: "pdf_canvas_top_left" }
export interface LayoutCell {
	row: number; column: number; row_span: number; column_span: number; text: string;
	column_header: boolean; row_header: boolean;
}
export interface LayoutBlock {
	id: string; kind: "paragraph" | "heading" | "table" | "figure" | "caption" | "formula";
	text: string; bbox?: [number, number, number, number]; provenance: "native" | "authored" | "inferred";
	related_ids: string[];
	/** Parser-supported local ancestry, outermost first. Omission means unresolved. */
	section_ids?: string[];
	/** Meaningful parser level only; a default flat PDF level is not hierarchy evidence. */
	heading_level?: number;
	table?: { rows: number; columns: number; cells: LayoutCell[] };
}
export interface DocumentLayoutPage {
	page: number; width: number; height: number; coordinate_system: "pdf_canvas_top_left";
	profile: string; blocks: LayoutBlock[]; warnings: string[];
	/** Logical body order adds context; it never replaces the retained inventory. */
	reading_order?: string[];
}
export interface StructureAnchor {
	source_id: string; revision: string; page: number; object_id: string;
	start: number; end?: number; unit: "utf16"; view: "structure";
	part?: "headers";
}

/** Covers every UTF-16 unit once; prefers prose boundaries without asserting paragraphs. */
export function passageRanges(text: string, maximum = 1800): Array<{ start: number; end: number }> {
	const ranges: Array<{ start: number; end: number }> = [];
	for (let start = 0; start < text.length;) {
		let end = Math.min(text.length, start + maximum);
		if (end < text.length) {
			const tail = text.slice(start + Math.floor(maximum / 2), end);
			const boundaries = [...tail.matchAll(/\n\s*\n|[.!?。！？]\s+/gu)];
			const last = boundaries.at(-1);
			if (last) end = start + Math.floor(maximum / 2) + last.index! + last[0].length;
			if (/[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
		}
		ranges.push({ start, end }); start = end;
	}
	return ranges;
}

/** Resolve one-hop links without rebuilding the selected object or excluded search context. */
export function relatedBlocks(block: LayoutBlock, page: DocumentLayoutPage): LayoutBlock[] {
	const parts: LayoutBlock[] = [];
	for (const id of block.related_ids) {
		const related = page.blocks.find(b => b.id === id);
		if (related && related.id !== block.id) parts.push(related);
	}
	return parts;
}

export function sectionBlocks(block: LayoutBlock, page: DocumentLayoutPage): LayoutBlock[] {
	return (block.section_ids ?? []).map(id => page.blocks.find(b => b.id === id)!).filter(Boolean);
}

/** Avoid cutting surrogate pairs in bounded retrieval/reading text. */
export function textPrefix(text: string, maximum: number): string {
	const value = text.slice(0, maximum);
	return /[\uD800-\uDBFF]/.test(value.at(-1) ?? "") ? value.slice(0, -1) : value;
}

export function documentEmbeddingInput(title: string, text: string): string {
	return `title: ${textPrefix(title, 300)} | text: ${text}`;
}

function cellText(cell: LayoutCell): string {
	return `[row ${cell.row + 1}, column ${cell.column + 1}${cell.row_span > 1 ? `, spans ${cell.row_span} rows` : ""}${cell.column_span > 1 ? `, spans ${cell.column_span} columns` : ""}${cell.column_header ? ", column header" : ""}${cell.row_header ? ", row header" : ""}] ${cell.text}`;
}
export function blockText(block: LayoutBlock): string {
	return block.table ? block.table.cells.map(cellText).join("\n") : block.text;
}
export function blockHeaders(block: LayoutBlock): string { return block.table?.cells.filter(c => c.column_header || c.row_header).map(cellText).join("\n") ?? ""; }

/** Bounded search passages; full headers and related parts have separate read anchors. */
export function structureUnits(block: LayoutBlock, page: DocumentLayoutPage): Array<{ text: string; start: number; end: number }> {
	const full = blockText(block), ranges = passageRanges(full);
	const headerPrefix = textPrefix(blockHeaders(block), 900);
	// Reverse links are for reading. A caption must not inherit the object's rows as its own search text.
	const context = relatedBlocks(block, page).filter(p => p.kind !== "table" && p.kind !== "figure").map(blockText).join("\n");
	// The existing 600-character context allowance is shared, local heading first.
	// Preserve half for captions/notes when both kinds are present; headers/body keep their allowances.
	const sections = sectionBlocks(block, page).reverse().map(blockText).join("\n");
	const section = textPrefix(sections, context ? 300 : 600);
	const prefix = [section, textPrefix(context, Math.max(0, 600 - section.length - (section ? 1 : 0)))].filter(Boolean).join("\n");
	// Headers come from body cells; an empty body can only contribute context.
	if (!full && prefix.trim()) return [{ start: 0, end: 0, text: prefix.trim() }];
	return ranges.map(({ start, end }) => {
		const core = full.slice(start, end);
		// Context prefixes nominate evidence; the reader exposes separate parts and continuations.
		return { start, end, text: `${headerPrefix}\n${prefix}\n${core}`.trim() };
	});
}

/** A recovered object and its single associated caption/note share one result slot. */
export function structureIdentity(block: LayoutBlock, page: DocumentLayoutPage): string | undefined {
	if (block.kind === "table" || block.kind === "figure") return `object:${block.id}`;
	if (!block.related_ids.length) return undefined;
	const objects = page.blocks.filter(b => block.related_ids.includes(b.id) && (b.kind === "table" || b.kind === "figure"));
	return objects.length === 1 ? `object:${objects[0]!.id}` : undefined;
}

/** Validate before committing even when a host supplies its own worker. */
export function validateLayout(value: DocumentLayoutPage, expectedPage: number, expectedProfile: string): void {
	if (!value || value.page !== expectedPage || value.profile !== expectedProfile || value.coordinate_system !== "pdf_canvas_top_left" || ![value.width, value.height].every(n => Number.isFinite(n) && n > 0 && n <= 100000)) throw new Error("invalid structure page identity/geometry");
	if (!Array.isArray(value.blocks) || value.blocks.length > 10000 || !Array.isArray(value.warnings) || value.warnings.length > 100 || value.warnings.some(w => typeof w !== "string" || w.length > 1000)) throw new Error("invalid structure page bounds");
	const ids = new Set<string>();
	let chars = 0, cells = 0;
	for (const block of value.blocks) {
		if (typeof block.id !== "string" || !block.id || block.id.length > 250 || ids.has(block.id) || !["paragraph", "heading", "table", "figure", "caption", "formula"].includes(block.kind) || !["native", "authored", "inferred"].includes(block.provenance) || typeof block.text !== "string") throw new Error("invalid structure block");
		ids.add(block.id); chars += block.text.length;
		if (block.heading_level !== undefined && (block.kind !== "heading" || !Number.isSafeInteger(block.heading_level) || block.heading_level < 1 || block.heading_level > 32)) throw new Error("invalid heading level");
		if (block.section_ids !== undefined && (!Array.isArray(block.section_ids) || block.section_ids.length > 32 || new Set(block.section_ids).size !== block.section_ids.length || block.section_ids.some(id => typeof id !== "string" || id === block.id || id.length > 250))) throw new Error("invalid local section references");
		if (!Array.isArray(block.related_ids) || block.related_ids.length > 100 || block.related_ids.some(id => typeof id !== "string" || id.length > 250)) throw new Error("invalid structure relationships");
		if (block.bbox && (block.bbox.length !== 4 || !block.bbox.every(Number.isFinite) || block.bbox[0] < 0 || block.bbox[1] < 0 || block.bbox[2] > value.width || block.bbox[3] > value.height || block.bbox[0] >= block.bbox[2] || block.bbox[1] >= block.bbox[3])) throw new Error("invalid structure bounding box");
		if (block.table) {
			const table = block.table;
			if (block.kind !== "table" || ![table.rows, table.columns].every(n => Number.isSafeInteger(n) && n > 0 && n <= 10000) || !Array.isArray(table.cells)) throw new Error("invalid structure table");
			for (const cell of table.cells) {
				cells++; chars += typeof cell.text === "string" ? cell.text.length : 0;
				if (![cell.row, cell.column, cell.row_span, cell.column_span].every(Number.isSafeInteger) || cell.row < 0 || cell.column < 0 || cell.row_span < 1 || cell.column_span < 1 || cell.row + cell.row_span > table.rows || cell.column + cell.column_span > table.columns || typeof cell.text !== "string" || typeof cell.column_header !== "boolean" || typeof cell.row_header !== "boolean") throw new Error("invalid structure cell");
			}
		}
		if (chars > 2000000 || cells > 100000) throw new Error("structure page exceeds supported content bound");
	}
	if (value.reading_order !== undefined && (!Array.isArray(value.reading_order) || value.reading_order.length > value.blocks.length || new Set(value.reading_order).size !== value.reading_order.length || value.reading_order.some(id => !ids.has(id)))) throw new Error("invalid reading order");
	const byId = new Map(value.blocks.map(block => [block.id, block]));
	for (const block of value.blocks) for (const id of block.section_ids ?? []) if (byId.get(id)?.kind !== "heading") throw new Error("section reference is not a retained heading");
}

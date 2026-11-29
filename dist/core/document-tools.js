import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
const closed = { additionalProperties: false };
export const DOCUMENT_ANCHOR = Type.Object({
    source_id: Type.String({ pattern: "^src_[a-f0-9]{64}$" }), revision: Type.String({ pattern: "^[a-f0-9]{64}$" }),
    page: Type.Integer({ minimum: 1, maximum: 10000 }), start: Type.Integer({ minimum: 0 }),
    end: Type.Optional(Type.Integer({ minimum: 0 })), unit: Type.Literal("utf16"),
}, closed);
const STRUCTURE_ANCHOR = Type.Object({
    source_id: Type.String({ pattern: "^src_[a-f0-9]{64}$" }), revision: Type.String({ pattern: "^[a-f0-9]{64}$" }),
    page: Type.Integer({ minimum: 1, maximum: 10000 }), object_id: Type.String({ minLength: 1, maxLength: 250 }),
    start: Type.Integer({ minimum: 0 }), end: Type.Optional(Type.Integer({ minimum: 0 })),
    unit: Type.Literal("utf16"), view: Type.Literal("structure"), part: Type.Optional(Type.Literal("headers")),
}, closed);
const REGION = Type.Object({ page: Type.Integer({ minimum: 1, maximum: 10000 }), bbox: Type.Tuple([Type.Number(), Type.Number(), Type.Number(), Type.Number()]), unit: Type.Literal("pdf_canvas_top_left") }, closed);
const textResult = (details) => ({ details, content: [{ type: "text", text: JSON.stringify(details) }] });
export const DOCUMENT_READ_PARAMETERS = Type.Object({
    source_id: Type.Optional(Type.String({ pattern: "^src_[a-f0-9]{64}$", description: "For page, region or inventory reads. An anchor already contains its source ID." })),
    anchor: Type.Optional(Type.Union([DOCUMENT_ANCHOR, STRUCTURE_ANCHOR], { description: "Copy the returned anchor unchanged to read its exact saved extraction." })),
    region: Type.Optional(REGION),
    context: Type.Optional(Type.Enum(["passage", "page"], { type: "string" })),
    pages: Type.Optional(Type.Array(Type.Integer({ minimum: 1, maximum: 10000 }), { minItems: 1, maxItems: 20, uniqueItems: true, description: "One-based PDF positions, possibly different from printed labels; selected pages share the text budget." })),
    text_method: Type.Optional(Type.Enum(["text", "ocr"], { type: "string", description: "Prepared page extraction: default nonempty native text, then OCR. Anchors select exact revisions." })),
    metadata: Type.Optional(Type.Literal("full")),
    include_images: Type.Optional(Type.Boolean({ description: "Render original retained PDF pages; 1–3 pages, no implicit OCR. Pi may resize or filter images." })),
    offset: Type.Optional(Type.Integer({ minimum: 0 })), end_offset: Type.Optional(Type.Integer({ minimum: 0 })),
    max_chars: Type.Optional(Type.Integer({ minimum: 500, maximum: 200000 })),
}, closed);
/** Continuations are ordinary calls, not new cursors or retained state. */
function documentReadDetails(details, maxChars, endOffset) {
    const { structure_anchor, next_anchor, next_structure_anchor, ...rest } = details;
    const next = (next_structure_anchor ?? next_anchor);
    const result = { ...rest, ...(structure_anchor ? { anchor: structure_anchor } : {}),
        ...(next && (endOffset === undefined || next.start < endOffset) ? { next_read: { anchor: next, max_chars: maxChars, ...(endOffset !== undefined ? { end_offset: endOffset } : {}) } } : {}),
    };
    // An explicit end bound selects the main passage, not its independent parts.
    for (const key of ["additional_pages", "related_parts"])
        if (Array.isArray(details[key]))
            result[key] = details[key].map(part => documentReadDetails(part, maxChars));
    return result;
}
/** One delivery adapter for document_read and existing web_read consumers. */
export async function readRetainedDocument(library, input, signal, context) {
    const unsupportedModel = Boolean(input.include_images && context?.model && !context.model.input.includes("image"));
    const read = await library.read({ ...input, ...(unsupportedModel ? { region: undefined } : {}), include_images: input.include_images && !unsupportedModel }, signal);
    if (unsupportedModel)
        read.details.visual = { attached_pages: [], omitted_pages: (input.pages ?? [input.anchor?.page ?? input.structure_anchor?.page ?? input.region?.page ?? 1]).map(page => ({ page, reason: "model_does_not_advertise_image_input" })), model_visibility: "not_verified" };
    return { details: read.details, content: [{ type: "text", text: JSON.stringify(read.details) }, ...read.images.flatMap(({ page, data, mimeType }) => [{ type: "text", text: `Retained PDF page ${page}; ${input.source_id}` }, { type: "image", data, mimeType }])] };
}
export function documentTools(get) {
    return [defineTool({
            name: "document_prepare", label: "Prepare a retained document",
            description: "Capture one granted absolute host file/public PDF, HTML or text url, or reuse source_id. New captures read current bytes; IDs/resumed keys reuse saved bytes. Choose request_key before capture. pages selects PDF positions; omit for whole-document work. Text/OCR/semantic/visual/structure preparation is explicit, bounded and resumable; no background indexing or implicit OCR. Structure needs a configured offline parser with prefetched models; each parser page has its own call budget. Complete/more/blocked refer to requested scope, not research completeness. inspect finds paginated saved versions by title/file/origin, not current-file freshness. release invalidates citations; evict_index preserves evidence.",
            parameters: Type.Object({
                action: Type.Optional(Type.Enum(["prepare", "resume", "inspect", "release", "evict_index"], { type: "string" })),
                request_key: Type.Optional(Type.String({ minLength: 1, maxLength: 128, pattern: "^[\\w.-]+$" })),
                url: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
                file: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
                source_id: Type.Optional(Type.String({ pattern: "^src_[a-f0-9]{64}$" })),
                pages: Type.Optional(Type.Array(Type.Integer({ minimum: 1, maximum: 10000 }), { minItems: 1, maxItems: 256, uniqueItems: true, description: "Requested PDF positions; fixed for this recovery key. Omit for whole-document preparation." })),
                filter: Type.Optional(Type.String({ maxLength: 500, description: "Inspect only: literal case-insensitive match on retained title, filename or origin." })),
                after_source_id: Type.Optional(Type.String({ pattern: "^src_[a-f0-9]{64}$" })),
                limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
                views: Type.Optional(Type.Array(Type.Enum(["text", "semantic", "visual", "ocr", "structure"], { type: "string" }), { minItems: 1, maxItems: 5, uniqueItems: true })),
                max_units: Type.Optional(Type.Integer({ minimum: 1, maximum: 256, description: "Per-call work units, default 32; parsing/vectors count separately. Work deadline: 60 seconds." })),
                retry_failed: Type.Optional(Type.Boolean({ description: "Explicitly retry recorded failures after correcting their cause. Unchanged limits do not repair an unsupported page." })),
            }, closed),
            execute: async (_id, input, signal) => textResult(await get().prepare(input, signal)),
        }), defineTool({
            name: "document_search", label: "Search retained documents",
            description: "Search explicit retained sources without acquiring, extracting or indexing. Literal/lexical need no model; hybrid combines lexical and EG2 ranks. Semantic/visual need a local model unless lexical_fallback is explicit. Read returned anchors with document_read. available_coverage reports per-view/profile page coverage; search_scan bounds this call, not document readiness. No matches prove neither absence nor agreement. Search works separately for comparisons.",
            parameters: Type.Object({
                query: Type.String({ minLength: 1, maxLength: 1000 }),
                source_ids: Type.Array(Type.String({ pattern: "^src_[a-f0-9]{64}$" }), { minItems: 1, maxItems: 20, uniqueItems: true }),
                mode: Type.Optional(Type.Enum(["literal", "lexical", "semantic", "hybrid", "visual"], { type: "string" })),
                limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 25 })),
                lexical_fallback: Type.Optional(Type.Boolean()),
            }, closed),
            execute: async (_id, input, signal) => {
                const result = await get().search(input, signal);
                return textResult({ ...result, results: result.results.map(hit => {
                        const { structure_anchor, ...rest } = hit, anchor = structure_anchor ?? hit.anchor;
                        return anchor ? { ...rest, anchor, read: { anchor } } : rest;
                    }) });
            },
        }), defineTool({
            name: "document_read", label: "Read retained document evidence",
            description: "Read saved evidence without acquisition/indexing: anchor selects its exact native/structured revision; source_id selects pages, regions or inventory. Follow next_read unchanged, including additional_pages/related_parts; it preserves budget/range. Exhaustion does not prove complete extraction. Structured max_chars covers objects, headers, headings and captions/notes. Section/association inference is unverified; search prefixes are context, not one quotation. Pages prefer native text then prepared OCR. Verify critical values/notation with original images or regions in displayed-page top-left PDF canvas units. PDF positions may differ from printed labels; empty text does not prove blank pages.",
            parameters: DOCUMENT_READ_PARAMETERS,
            execute: async (_id, input, signal, _onUpdate, context) => {
                const { anchor, ...options } = input, source_id = input.source_id ?? anchor?.source_id;
                if (!source_id)
                    throw new Error("Supply anchor or source_id");
                if (anchor && anchor.source_id !== source_id)
                    throw new Error("anchor and source_id must identify the same retained source");
                if (anchor && input.metadata)
                    throw new Error("metadata requires source_id without an anchor");
                const selection = { ...options, source_id, ...(anchor ? "view" in anchor ? { structure_anchor: anchor } : { anchor } : {}) };
                const result = await readRetainedDocument(get(), selection, signal, context);
                const details = documentReadDetails(result.details, input.max_chars ?? 40000, input.end_offset);
                return { details, content: [{ type: "text", text: JSON.stringify(details) }, ...result.content.slice(1)] };
            },
        })];
}

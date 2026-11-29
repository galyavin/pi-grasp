/** Source geometry uses displayed-page PDF canvas units, origin at its top left. */
export interface DocumentRegion {
    page: number;
    bbox: [number, number, number, number];
    unit: "pdf_canvas_top_left";
}
export interface LayoutCell {
    row: number;
    column: number;
    row_span: number;
    column_span: number;
    text: string;
    column_header: boolean;
    row_header: boolean;
}
export interface LayoutBlock {
    id: string;
    kind: "paragraph" | "heading" | "table" | "figure" | "caption" | "formula";
    text: string;
    bbox?: [number, number, number, number];
    provenance: "native" | "authored" | "inferred";
    related_ids: string[];
    /** Parser-supported local ancestry, outermost first. Omission means unresolved. */
    section_ids?: string[];
    /** Meaningful parser level only; a default flat PDF level is not hierarchy evidence. */
    heading_level?: number;
    table?: {
        rows: number;
        columns: number;
        cells: LayoutCell[];
    };
}
export interface DocumentLayoutPage {
    page: number;
    width: number;
    height: number;
    coordinate_system: "pdf_canvas_top_left";
    profile: string;
    blocks: LayoutBlock[];
    warnings: string[];
    /** Logical body order adds context; it never replaces the retained inventory. */
    reading_order?: string[];
}
export interface StructureAnchor {
    source_id: string;
    revision: string;
    page: number;
    object_id: string;
    start: number;
    end?: number;
    unit: "utf16";
    view: "structure";
    part?: "headers";
}
/** Covers every UTF-16 unit once; prefers prose boundaries without asserting paragraphs. */
export declare function passageRanges(text: string, maximum?: number): Array<{
    start: number;
    end: number;
}>;
/** Resolve one-hop links without rebuilding the selected object or excluded search context. */
export declare function relatedBlocks(block: LayoutBlock, page: DocumentLayoutPage): LayoutBlock[];
export declare function sectionBlocks(block: LayoutBlock, page: DocumentLayoutPage): LayoutBlock[];
/** Avoid cutting surrogate pairs in bounded retrieval/reading text. */
export declare function textPrefix(text: string, maximum: number): string;
export declare function documentEmbeddingInput(title: string, text: string): string;
export declare function blockText(block: LayoutBlock): string;
export declare function blockHeaders(block: LayoutBlock): string;
/** Bounded search passages; full headers and related parts have separate read anchors. */
export declare function structureUnits(block: LayoutBlock, page: DocumentLayoutPage): Array<{
    text: string;
    start: number;
    end: number;
}>;
/** A recovered object and its single associated caption/note share one result slot. */
export declare function structureIdentity(block: LayoutBlock, page: DocumentLayoutPage): string | undefined;
/** Validate before committing even when a host supplies its own worker. */
export declare function validateLayout(value: DocumentLayoutPage, expectedPage: number, expectedProfile: string): void;

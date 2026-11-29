import type { CheerioAPI } from "cheerio";
type Field = "title" | "authors" | "language" | "canonical_url" | "published_time" | "modified_time";
type CitationField = "title" | "author" | "date" | "publication_date" | "online_date" | "doi" | "arxiv_id" | "pdf_url";
export interface CitationDeclaration {
    field: CitationField;
    source: string;
    value: string;
    resolved_url?: string;
}
export interface PageMetadata {
    /** All values are declarations by this source, not independently verified facts. */
    status: "source_declared";
    title?: string;
    authors?: string[];
    language?: string;
    canonical_url?: string;
    published_time?: string;
    modified_time?: string;
    sources: Partial<Record<Field, string>>;
    /** Raw, attributed citation_* declarations; distinct date keys are not interchangeable. */
    citation_declarations?: CitationDeclaration[];
    citation_declarations_omitted?: true;
    json_ld: {
        status: "absent" | "matched" | "unavailable";
        reason?: string;
        script_index?: number;
        pointer?: string;
    };
    issues?: string[];
}
/** Pure extraction from the existing DOM, before scripts are removed. No JSON-LD context is fetched. */
export declare function pageMetadata($: CheerioAPI, acquiredUrl: string, linkBase?: string): PageMetadata;
export {};

import { type DocumentView } from "./document-embedding.js";
import type { DocumentEmbeddingClient } from "./document-embedding.js";
import type { DocumentWorker, PdfPageImage } from "./document-worker.js";
import type { StructureAnchor, DocumentRegion } from "./document-layout.js";
type View = DocumentView;
type LibraryWorker = Pick<DocumentWorker, "file"> & Partial<Pick<DocumentWorker, "layout" | "layoutProfile">>;
export interface DocumentLibraryConfiguration {
    directory: string;
    maxBytes?: number;
    maxSourceBytes?: number;
    localRoots?: readonly string[];
    allowedViews?: readonly DocumentView[];
}
export interface PrepareInput {
    action?: "prepare" | "resume" | "inspect" | "release" | "evict_index";
    request_key?: string;
    url?: string;
    file?: string;
    source_id?: string;
    pages?: number[];
    views?: View[];
    max_units?: number;
    retry_failed?: boolean;
    filter?: string;
    after_source_id?: string;
    limit?: number;
}
export interface DocumentAnchor {
    source_id: string;
    revision: string;
    page: number;
    start: number;
    end?: number;
    unit: "utf16";
}
export interface LibraryReadInput {
    source_id: string;
    anchor?: DocumentAnchor;
    structure_anchor?: StructureAnchor;
    region?: DocumentRegion;
    pages?: number[];
    text_method?: "text" | "ocr";
    offset?: number;
    end_offset?: number;
    max_chars?: number;
    context?: "passage" | "page";
    include_images?: boolean;
    metadata?: "full";
}
export interface LibrarySearchInput {
    query: string;
    source_ids: string[];
    mode?: "literal" | "lexical" | "semantic" | "hybrid" | "visual";
    limit?: number;
    lexical_fallback?: boolean;
}
/** Serialized preparation; operation-local committed readers pin immutable evidence. */
export declare class DocumentLibrary {
    private fetchSource;
    private worker;
    private embedding?;
    private embeddingError?;
    private catalog;
    private root;
    private readonly maxBytes;
    private readonly maxSourceBytes;
    private readonly localRoots;
    private readonly assertViews;
    private lifetime;
    private active;
    private queued;
    private cleanup;
    private readonly directorySync;
    private accountedBytes;
    constructor(config: DocumentLibraryConfiguration, fetchSource: (url: string, init?: RequestInit) => Promise<Response>, worker: LibraryWorker | undefined, embedding?: DocumentEmbeddingClient | undefined, embeddingError?: string | undefined);
    hasActiveEffect(): boolean;
    stop(): Promise<void>;
    private maintenance;
    private releaseCustody;
    private custody;
    private committed;
    private references;
    private owned;
    private decode;
    private ownedPath;
    private readOwned;
    private syncDirectory;
    private used;
    private retainedIdentical;
    private capacity;
    private publish;
    private save;
    private source;
    private acquire;
    private layoutRecords;
    private structureCoverage;
    private summary;
    prepare(input: PrepareInput, signal?: AbortSignal): Promise<Record<string, unknown>>;
    /** One lazy eligibility path drives work and determines more/blocked, avoiding a second progress approximation. */
    private workUnits;
    private renderImages;
    private readStructure;
    read(input: LibraryReadInput, signal?: AbortSignal): Promise<{
        details: Record<string, unknown>;
        images: PdfPageImage[];
    }>;
    search(input: LibrarySearchInput, signal?: AbortSignal): Promise<Record<string, unknown>>;
}
export {};

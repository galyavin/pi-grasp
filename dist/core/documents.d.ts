import { type PageMetadata } from "./page-metadata.js";
import { type MediaDiscovery } from "./media.js";
import type { RecordSpan } from "./source-records.js";
export interface DocumentLink {
    url: string;
    text: string;
    kind: "link" | "sitemap" | "declared";
    relations?: string[];
    declared_by?: Array<"http_link" | "html">;
    media_type?: string;
    lastmod?: string;
    lastmod_conflict?: boolean;
    sitemap_url?: string;
}
export interface SourceSpan {
    start: number;
    end: number;
    heading?: string;
}
export interface DocumentInput {
    text: string;
    format?: "literal";
    metadata: Record<string, unknown>;
    links?: DocumentLink[];
    linksTruncated?: boolean;
    records?: RecordSpan[];
}
export interface ReadViewInput {
    max_chars?: number;
    offset?: number;
    end_offset?: number;
    find?: string;
    focus?: string;
    find_text?: string;
    case_sensitive?: boolean;
    start_line?: number;
    end_line?: number;
}
export interface CrawlLinkSelection {
    eligible: (target: URL, source: URL) => boolean;
    score: (url: URL, label: string) => number;
    receive: (links: DocumentLink[], truncated: boolean) => void;
}
export declare class DocumentStorageLimitError extends Error {
    constructor(reason: string);
}
/** Parse only already-acquired markup: no helper is allowed to fetch a URL. */
export declare function prepareHtml(html: string, finalUrl: string, linkHeader?: string | null, captureMetadata?: boolean, crawl?: CrawlLinkSelection): {
    html: string;
    links: DocumentLink[];
    linksTruncated: boolean;
    baseUrl: string;
    pageMetadata?: PageMetadata;
    media?: MediaDiscovery;
};
export declare function validateReadSelection(input: ReadViewInput): void;
export declare class DocumentStore {
    private readonly limits;
    private readonly documents;
    private readonly secret;
    private readonly retention;
    private readonly crawlSelection;
    private readonly scopes;
    private retainedBytes;
    constructor(limits?: {
        documents: number;
        bytes: number;
    });
    clear(): void;
    /** All writers respect these temporary protections; failed calls discard their unpublished sources. */
    withRetention<T>(work: () => Promise<T>, options?: {
        fullHtml?: boolean;
    }): Promise<T>;
    /** A crawl requests one HTML representation without bypassing structured source readers. */
    get prefersFullHtml(): boolean;
    get crawlLinks(): CrawlLinkSelection | undefined;
    withCrawlLinks<T>(selection: CrawlLinkSelection, read: () => Promise<T>): Promise<T>;
    has(id: string): boolean;
    put(input: DocumentInput): string;
    /** Validate the initial view and admit a main/full pair together, before evicting anything. */
    acquire(input: DocumentInput, viewInput: ReadViewInput, full?: DocumentInput, retryFullOnMiss?: boolean): Record<string, unknown>;
    private prepare;
    private remove;
    private commit;
    private get;
    links(id: string): {
        url?: string;
        links: DocumentLink[];
        truncated: boolean;
    };
    metadata(id: string): Record<string, unknown>;
    read(id: string, input?: ReadViewInput): Record<string, unknown>;
    resume(cursor: string, repeated?: {
        document_id?: string;
        max_chars?: number;
    }): Record<string, unknown>;
    private window;
}

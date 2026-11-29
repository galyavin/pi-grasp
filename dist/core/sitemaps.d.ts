import type { DocumentLink } from "./documents.js";
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
/** Dedupe retains publisher claims; conflicting dates are not silently selected. */
export declare function mergeSitemapLink(prior: DocumentLink, next: DocumentLink): DocumentLink;
/** Data-only XML parsing. Reject DTDs, excessive nesting and malformed documents. */
export declare function parseSitemap(raw: string, source: string): {
    links: DocumentLink[];
    truncated: boolean;
    kind: "urlset" | "sitemapindex";
} | undefined;
/** Also handles .gz files (distinct from HTTP Content-Encoding decompression). */
export declare function sitemapText(response: Response, signal?: AbortSignal, maxBytes?: number): Promise<string>;
export interface SitemapMapInput {
    url?: string;
    sitemap_url?: string;
    same_origin?: boolean;
    max_pages?: number;
    max_depth?: number;
    path_prefix?: string;
}
/** Bounded explicit manifest acquisition, using the caller's guarded transport. Never reads leaf pages. */
export declare function discoverSitemaps(fetch: Fetch, input: SitemapMapInput, parent?: AbortSignal): Promise<{
    links: DocumentLink[];
    acquisitions: {
        url: string;
        final_url?: string;
        status: string;
    }[];
    acquisition_attempts: number;
    limit_reached: boolean;
    outside_origin_references: number;
    path_filtered_references: number;
    deadline_reached: boolean;
    references_verified: boolean;
    completeness: string;
    source_url: string;
}>;
export {};

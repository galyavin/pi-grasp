/** Keep source claims/diagnostics intact; verbose navigation fields expand by ID. */
export declare function presentReadMetadata(metadata: Record<string, unknown>, continuation?: boolean): Record<string, unknown>;
/** Crawl fallback removes previews, while preserving all source identity and diagnostics. */
export declare function omitReadBody(response: Record<string, unknown>): Record<string, unknown>;

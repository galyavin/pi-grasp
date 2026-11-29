export interface DateEvidence {
    kind: "published" | "modified" | "unspecified";
    field: string;
    value: string;
    parsed?: string;
    invalid?: true;
    truncated?: true;
    collection_truncated?: true;
}
/** Bounded top-level extraction from a raw provider result; no traversal, precedence or merging.
 * Null/undefined mean missing. Arrays preserve competing declarations in order, including duplicates.
 * Clipped declarations are explicitly invalid and are never parsed. Unknown date-like fields remain
 * unspecified regardless of their spelling. Non-string declarations are invalid (no epoch guessing).
 */
export declare function providerDateEvidence(provider: string, entry: Record<string, unknown>): DateEvidence[];

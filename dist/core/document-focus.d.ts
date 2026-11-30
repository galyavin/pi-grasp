/** A pattern source that matches value literally. */
export declare const escapeRegExp: (value: string) => string;
/** Native BM25 is unchanged; literal Han overlap adds a local BM25 score. */
export declare function rankFocusPassages(passages: Array<{
    text: string;
    heading?: string;
}>, query: string): Array<{
    index: number;
    score: number;
}>;
/** Earliest body hit, measured in original UTF-16, not a lowercased copy. */
export declare function focusHitOffset(body: string, query: string): number | undefined;
/** Retained-corpus ranking yields between bounded batches; short-read ranking (rankFocusPassages) does not. */
export declare function assertFocusQueryBounds(query: string): void;
export declare function supportsFocusQuery(query: string): boolean;
/** Keep the match and its neighboring text in an ordinary preview budget. */
export declare function focusPreview(body: string, query: string, limit: number): string;
export declare function rankFocusPassagesBounded(passages: Array<{
    text: string;
    heading?: string;
}>, query: string, signal: AbortSignal): Promise<{
    results: Array<{
        index: number;
        score: number;
    }>;
    complete: boolean;
}>;

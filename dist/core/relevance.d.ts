export declare function terms(text: string): string[];
/** Heading-aware BM25, adapted from Hound's focus kernel; callers own boundaries. */
export declare function rankPassages(passages: Array<{
    text: string;
    heading?: string;
}>, query: string): Array<{
    index: number;
    score: number;
}>;

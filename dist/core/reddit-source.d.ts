import { Acquisition } from "./acquisition.js";
import { type SourceRecord } from "./source-records.js";
import type { DocumentInput } from "./documents.js";
export { htmlBody as redditBody } from "./html-body.js";
export interface RedditRef {
    subreddit: string;
    post: string;
    comment?: string;
}
export interface RedditSelection {
    type: "posts" | "comments";
    subreddit?: string;
    pages?: number;
}
export declare function redditRef(raw: string): RedditRef | undefined;
export declare function redditIdentity(url: string): string | undefined;
export declare function parseRedditComments(html: string): SourceRecord[];
export declare function parseRedditFeed(raw: string): SourceRecord[];
export declare function parseRedditSearch(html: string, type: RedditSelection['type']): {
    records: SourceRecord[];
    titles: string[];
    next?: string;
};
export declare function searchReddit(query: string, selection: RedditSelection, limit: number, scope: Acquisition, freshness?: string): Promise<{
    records: SourceRecord[];
    titles: string[];
    incomplete: boolean;
}>;
export declare function readReddit(url: string, scope: Acquisition): Promise<DocumentInput>;

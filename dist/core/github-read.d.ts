import type { DocumentLink } from "./documents.js";
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
export interface GitHubDocument {
    text: string;
    metadata: Record<string, unknown>;
    links: DocumentLink[];
    literal?: boolean;
    selection?: {
        start_line: number;
        end_line: number;
    };
    linksTruncated?: boolean;
}
interface Target {
    owner: string;
    repo: string;
    kind: "pull" | "issues";
    number: string;
    anchor: string;
}
export declare function githubTarget(value: string): Target | undefined;
/** pi-web-access's structured GitHub kernel, reimplemented with owned REST IO.
 * Fixed destinations, at most eleven issue/PR requests (36 for file/ref traversal), one deadline.
 * Only explicit public-only credentials are accepted; never ambient gh auth.
 */
export declare function createGitHubReader(fetch: Fetch, tokenSource?: string | (() => string | undefined)): (url: string, parent?: AbortSignal) => Promise<GitHubDocument | undefined>;
export {};

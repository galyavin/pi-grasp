import type { GitHubDocument } from "./github-read.js";
type Get = (suffix: string) => Promise<{
    value: any;
}>;
interface RepositoryTarget {
    owner: string;
    repo: string;
    kind: "repo" | "tree" | "blob";
    tail: string[];
    anchor: string;
}
/** Semantic errors must not become an apparently successful HTML file read. */
export declare class GitHubSourceError extends Error {
}
export declare class GitHubRefNotFoundError extends Error {
}
export declare function repositoryTarget(value: string): RepositoryTarget | undefined;
/** Public-repository verification, HTTP limits and cancellation are owned by the caller. */
export declare function readRepository(target: RepositoryTarget, repository: {
    default_branch?: unknown;
}, get: Get): Promise<GitHubDocument>;
export {};

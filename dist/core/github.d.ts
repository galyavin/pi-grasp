import { Type } from "typebox";
import { type PublicWebTestPolicy } from "./public-web.js";
export declare const GITHUB_SEARCH_BOUNDS: Readonly<{
    maximumLegs: 3;
    maximumResultsPerLeg: 25;
    maximumResponseBytes: 4000000;
    callDeadlineMs: 20000;
    maximumSerializedCharacters: 40000;
    providerResultCap: 1000;
    providerRepositoryScopeCap: 4000;
}>;
export type GitHubScope = "repositories" | "code" | "issues" | "pull_requests";
export type GitHubSort = "best_match" | "stars" | "updated" | "interactions";
export type GitHubLegStatus = "answered" | "answered_empty" | "invalid" | "auth_required" | "auth_rejected" | "rate_limited" | "refused" | "timed_out" | "cancelled" | "failed" | "not_attempted";
export type GitHubLegFailureCode = "invalid_query" | "program_invalid" | "auth_missing" | "auth_rejected" | "rate_exhausted" | "ambiguous_refusal" | "organism_busy" | "leg_deadline_exhausted" | "shared_deadline_exhausted" | "cancelled_before_start" | "cancelled_in_flight" | "backend_schema_changed" | "api_version_unsupported" | "response_too_large" | "public_policy_violation" | "transport_failure";
export interface GitHubSearchLegInput {
    id: string;
    scope: GitHubScope;
    query: string;
    sort?: Exclude<GitHubSort, "best_match">;
    page?: number;
    result_limit?: number;
}
export interface GitHubSearchRequest {
    legs: GitHubSearchLegInput[];
}
export interface GitHubToolsOptions {
    /** Caller assertion: this credential cannot access private repositories. */
    publicToken?: string;
    resolvePublicToken?: () => string | undefined;
}
export interface GitHubRateObservation {
    resource?: string;
    limit?: number;
    remaining?: number;
    reset_at?: string;
    retry_at?: string;
}
export interface GitHubLegCoverage {
    provider_total_count?: number;
    backend_items_returned: number;
    eligible_hits: number;
    incomplete_results?: boolean;
    provider_result_cap: 1000;
    provider_repository_scope_cap: 4000;
    code_default_branch_only?: true;
    code_file_limit?: "smaller_than_384_KB";
}
export interface GitHubLegOutcome {
    id: string;
    scope: GitHubScope;
    authored_query: string;
    executed_query: string | null;
    sort: GitHubSort;
    page: number;
    per_page: number;
    request_attempt_started: boolean;
    observed_at?: string;
    status: GitHubLegStatus;
    failure_code?: GitHubLegFailureCode;
    public_policy: "require_response_private_false" | "provider_is_public_filter";
    next_page?: number;
    coverage: GitHubLegCoverage;
    rate?: GitHubRateObservation;
}
export type GitHubRepositoryKey = {
    kind: "github_repository_id";
    id: number;
} | {
    kind: "repository_api_url";
    repository_api_url: string;
    stability: "provisional_rename_sensitive";
};
interface GitHubHitBase {
    leg_id: string;
    backend_rank: number;
    repository_api_url: string;
    repository_id?: number;
    url: string;
    match_fragments: string[];
    fragments_truncated: boolean;
}
export type GitHubHit = (GitHubHitBase & {
    kind: "repository";
    description: string | null;
    language: string | null;
    topics: string[];
    archived: boolean;
    fork: boolean;
    updated_at: string;
    stargazers_count?: number;
}) | (GitHubHitBase & {
    kind: "code";
    path: string;
    search_blob_sha: string;
}) | (GitHubHitBase & {
    kind: "issue" | "pull_request";
    number: number;
    title: string;
    state: string;
    updated_at: string;
    comment_count: number;
    reaction_count?: number;
});
export interface GitHubRepositoryGroup {
    key: GitHubRepositoryKey;
    observed_repository_api_urls: string[];
    observed_full_names: string[];
    observed_repository_html_urls: string[];
    producing_legs: string[];
    hits: GitHubHit[];
    omitted_hit_count: number;
    excerpts_truncated: boolean;
}
export interface GitHubSearchResponse {
    outcome: "answered" | "partial" | "failed";
    api_version: "2026-03-10";
    access: Array<{
        scope: GitHubScope;
        mode: "anonymous" | "credentialed";
        readiness: "attemptable" | "not_configured";
    }>;
    legs: GitHubLegOutcome[];
    groups: GitHubRepositoryGroup[];
    presentation: {
        observed_groups: number;
        admitted_groups: number;
        omitted_groups: number;
        omitted_hits: number;
        excerpt_truncations: number;
    };
    presentation_truncated: boolean;
}
interface GitHubRuntimeInstrumentation {
    /** Controlled fixtures only; production always uses https://api.github.com. */
    origin?: string;
    publicWebTestPolicy?: PublicWebTestPolicy;
    now?: () => number;
    callDeadlineMs?: number;
}
export declare class GitHubSearchRuntime {
    private token?;
    private readonly resolveToken?;
    private readonly origin;
    private readonly guard;
    private readonly now;
    private readonly deadlineMs;
    private readonly lifetime;
    private readonly exhaustedByResource;
    private readonly exhaustedWithoutResource;
    private active?;
    private stopPromise?;
    constructor(options?: Readonly<GitHubToolsOptions>, instrumentation?: GitHubRuntimeInstrumentation);
    createTool(): import("@earendil-works/pi-coding-agent").ToolDefinition<Type.TObject<{
        legs: Type.TArray<Type.TUnion<[Type.TObject<{
            page: Type.TOptional<Type.TInteger>;
            result_limit: Type.TOptional<Type.TInteger>;
            id: Type.TString;
            scope: Type.TLiteral<"repositories">;
            query: Type.TString;
            sort: Type.TOptional<Type.TEnum<["stars", "updated"]>>;
        }>, Type.TObject<{
            page: Type.TOptional<Type.TInteger>;
            result_limit: Type.TOptional<Type.TInteger>;
            id: Type.TString;
            scope: Type.TLiteral<"code">;
            query: Type.TString;
        }>, Type.TObject<{
            page: Type.TOptional<Type.TInteger>;
            result_limit: Type.TOptional<Type.TInteger>;
            id: Type.TString;
            scope: Type.TEnum<["issues", "pull_requests"]>;
            query: Type.TString;
            sort: Type.TOptional<Type.TEnum<["updated", "interactions"]>>;
        }>]>>;
    }>, GitHubSearchResponse, any> & import("@earendil-works/pi-coding-agent").ToolDefinition<any, any, any>;
    search(request: GitHubSearchRequest, callSignal?: AbortSignal): Promise<GitHubSearchResponse>;
    stop(): Promise<void>;
    hasActiveEffect(): boolean;
    private finishStop;
    private executeProgram;
    private rememberExhaustion;
    private executeOne;
    private request;
    private requestOnce;
    private responseText;
}
export declare function createGitHubSearchRuntime(options?: Readonly<GitHubToolsOptions>): GitHubSearchRuntime;
export {};

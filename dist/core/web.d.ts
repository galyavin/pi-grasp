import { Type } from "typebox";
import { DocumentStore } from "./documents.js";
import { type DocumentWorker } from "./document-worker.js";
import type { RenderedAcquirer } from "./web-runtime.js";
import { type GitHubDocument } from "./github-read.js";
import { type DateEvidence } from "./date-evidence.js";
import { type SourceContext } from "./source-records.js";
import { type XConfiguration } from "./x-source.js";
import type { DocumentLibrary } from "./document-library.js";
interface ParsedSearchResult {
    title: string;
    url: string;
    snippet: string;
}
declare const PAID_ORDER: readonly ["exa", "tavily", "brave", "parallel", "diffbot", "brightdata"];
type PaidBackendName = (typeof PAID_ORDER)[number];
/** Every search or read backend this package can use. Nothing the model sees may name one; the guard test reads this list. */
export declare const SEARCH_BACKEND_NAMES: readonly ["exa", "tavily", "brave", "parallel", "diffbot", "brightdata", "duckduckgo"];
export interface WebSearchResult extends ParsedSearchResult {
    backend: (typeof SEARCH_BACKEND_NAMES)[number] | "reddit" | "x" | "hn";
    source_id?: string;
    date_evidence?: Array<DateEvidence & {
        source_indices?: number[];
    }>;
    source_context?: Array<SourceContext & {
        source_indices?: number[];
    }>;
    backend_rank: number;
    query_index?: number;
    sources?: Array<{
        backend: WebSearchResult["backend"];
        backend_rank: number;
        query_index?: number;
    }>;
    /** Distinct excerpts; source_indices are zero-based positions in sources. */
    additional_snippets?: Array<{
        snippet: string;
        source_indices: number[];
    }>;
}
export interface WebToolOptions {
    x?: XConfiguration;
    /** Explicit host mode: no ambient credential discovery. Resolvers are synchronous and host-owned. */
    credentials?: Partial<Record<"exa" | "brave" | "tavily" | "parallel" | "diffbot" | "brightdata", () => string | undefined>>;
    allowDuckDuckGo?: boolean;
    /** Host-only JSONL of backend requests and per-call summaries; absent means no log. Never model-visible. */
    usageLog?: string;
    /** Host callback: `null` when usage records are being written, else a one-line operator note. Never model-visible. */
    onUsageNotice?: (note: string | null) => void;
    exaContentsEndpoint?: string;
    braveApiKey?: string;
    braveEndpoint?: string;
    tavilyApiKey?: string;
    tavilyEndpoint?: string;
    exaApiKey?: string;
    exaEndpoint?: string;
    parallelApiKey?: string;
    parallelEndpoint?: string;
    diffbotApiKey?: string;
    diffbotEndpoint?: string;
    brightdataApiKey?: string;
    brightdataEndpoint?: string;
    /** The Bright Data SERP zone. Without one that backend holds no admitted credential. Direct mode falls back to BRIGHTDATA_SERP_ZONE. */
    brightdataZone?: string;
    duckduckgoEndpoint?: string;
}
export declare function decodeEntities(value: string): string;
/**
 * Reduce an HTML document to readable text. This is a deliberate
 * dependency-free approximation: it removes non-rendered elements, keeps block
 * boundaries as newlines, and never attempts semantic article extraction.
 */
export declare function htmlToText(html: string): string;
/**
 * Reduce a document to structured text: fenced code, markdown headings, and
 * list markers, with page chrome removed. Code is lifted out before any
 * whitespace handling and reinjected afterwards, because collapsing
 * indentation would leave a block that looks like code but is not the code.
 */
export declare function reduceDocument(html: string): string;
export interface DocumentHeading {
    level: number;
    title: string;
    offset: number;
}
export declare function readHeadings(text: string): DocumentHeading[];
/** The sections whose heading matches, each running to the next peer heading. */
export declare function findSections(text: string, query: string, budget: number, from?: number): {
    matches: number;
    returned: number;
    truncated: boolean;
    text: string;
};
/**
 * DuckDuckGo's keyless HTML endpoint wraps outbound links in a redirector.
 * Recover the real target so results are directly usable by `web_read`.
 */
export declare function unwrapDuckDuckGoUrl(href: string): string;
export declare function parseDuckDuckGoHtml(html: string, limit: number): ParsedSearchResult[];
type FetchByUrl = (target: string, init?: RequestInit) => Promise<Response>;
/** Tool-call id of the reads web_crawl makes through web_read; those never use a paid fallback. */
export declare const BATCH_READ_CALL_ID = "batch-read";
/** Which backends are configured, for readiness reporting. Never exposes keys. */
export declare function describeSearchBackends(options?: WebToolOptions): Array<{
    name: string;
    keyed: boolean;
}>;
export interface SearchProbeProvider {
    name: (typeof SEARCH_BACKEND_NAMES)[number];
    state: "ok" | "blocked" | "failed";
    /** Fixed vocabulary only: a ProviderHealthCause, "no key", or a failure class. Never provider text, a header or a URL. */
    cause?: string;
    status?: number;
}
export interface SearchReadiness {
    /** At least one admitted search backend answered. */
    ready: boolean;
    /** Working credentialed backends in rotation order. */
    selected: PaidBackendName[];
    providers: SearchProbeProvider[];
}
type ProbeOptions = {
    fetch?: FetchByUrl;
    signal?: AbortSignal;
    retryDelayMs?: number;
    once?: boolean;
    timeoutMs?: number;
};
/**
 * One cheap query per configured backend, blocked or not, through the package's own request path, so readiness and routing share
 * endpoints, transport and failure classification. Quota and credential failures block a backend; a transient
 * failure (5xx, 429 without a quota signal, timeout, network) is retried once. Sends one query per backend and
 * returns names, states and fixed causes only. `probe.fetch` replaces the provider transport (tests).
 */
export declare function probeSearchReadiness(options?: WebToolOptions, probe?: ProbeOptions): Promise<SearchReadiness>;
export declare function createWebSearchTool(options?: WebToolOptions, store?: DocumentStore): import("@earendil-works/pi-coding-agent").ToolDefinition<Type.TObject<{
    query: Type.TOptional<Type.TString>;
    queries: Type.TOptional<Type.TArray<Type.TString>>;
    discussions: Type.TOptional<Type.TObject<{
        platform: Type.TEnum<["reddit", "hn", "x"]>;
        type: Type.TOptional<Type.TEnum<["posts", "comments", "stories"]>>;
        subreddit: Type.TOptional<Type.TString>;
        pages: Type.TOptional<Type.TInteger>;
    }>>;
    include_domains: Type.TOptional<Type.TArray<Type.TString>>;
    exclude_domains: Type.TOptional<Type.TArray<Type.TString>>;
    freshness: Type.TOptional<Type.TEnum<["day", "week", "month", "year"]>>;
    snippet_chars: Type.TOptional<Type.TInteger>;
    max_chars: Type.TOptional<Type.TInteger>;
    limit: Type.TOptional<Type.TInteger>;
}>, unknown, any> & import("@earendil-works/pi-coding-agent").ToolDefinition<any, any, any>;
export declare function parseRedditAtom(raw: string): {
    text: string;
    returnedComments: number;
};
export type PdfExtractor = Pick<DocumentWorker, "extract">;
export declare function createWebReadTool(renderer?: RenderedAcquirer, fetchImpl?: FetchByUrl, store?: DocumentStore, pdf?: PdfExtractor, githubRead?: ((url: string, signal?: AbortSignal) => Promise<GitHubDocument | undefined>) | undefined, options?: Pick<WebToolOptions, "exaApiKey" | "credentials" | "exaContentsEndpoint" | "x" | "usageLog">, library?: Pick<DocumentLibrary, "read">): import("@earendil-works/pi-coding-agent").ToolDefinition<Type.TObject<{
    url: Type.TOptional<Type.TString>;
    source_id: Type.TOptional<Type.TString>;
    anchor: Type.TOptional<Type.TObject<{
        source_id: Type.TString;
        revision: Type.TString;
        page: Type.TInteger;
        start: Type.TInteger;
        end: Type.TOptional<Type.TInteger>;
        unit: Type.TLiteral<"utf16">;
    }>>;
    text_method: Type.TOptional<Type.TEnum<["text", "ocr"]>>;
    context: Type.TOptional<Type.TEnum<["passage", "page"]>>;
    document_id: Type.TOptional<Type.TString>;
    cursor: Type.TOptional<Type.TString>;
    metadata: Type.TOptional<Type.TLiteral<"full">>;
    focus: Type.TOptional<Type.TString>;
    find_text: Type.TOptional<Type.TString>;
    case_sensitive: Type.TOptional<Type.TBoolean>;
    end_offset: Type.TOptional<Type.TInteger>;
    start_line: Type.TOptional<Type.TInteger>;
    end_line: Type.TOptional<Type.TInteger>;
    pages: Type.TOptional<Type.TArray<Type.TInteger>>;
    ocr: Type.TOptional<Type.TLiteral<"always">>;
    include_images: Type.TOptional<Type.TBoolean>;
    content_mode: Type.TOptional<Type.TEnum<["main", "full"]>>;
    max_chars: Type.TOptional<Type.TInteger>;
    offset: Type.TOptional<Type.TInteger>;
    find: Type.TOptional<Type.TString>;
    render: Type.TOptional<Type.TEnum<["auto", "always"]>>;
}>, unknown, any> & import("@earendil-works/pi-coding-agent").ToolDefinition<any, any, any>;
export {};

import { Type } from "typebox";
import { DocumentStore } from "./documents.js";
export type ReadDocument = (input: {
    url: string;
    max_chars?: number;
    focus?: string;
}, signal?: AbortSignal) => Promise<Record<string, unknown>>;
export declare function createWebCrawlTool(store: DocumentStore, read: ReadDocument, fetch?: (url: string, init?: RequestInit) => Promise<Response>): import("@earendil-works/pi-coding-agent").ToolDefinition<Type.TObject<{
    mode: Type.TEnum<["discover", "read", "crawl", "map"]>;
    url: Type.TOptional<Type.TString>;
    sitemap_url: Type.TOptional<Type.TString>;
    document_id: Type.TOptional<Type.TString>;
    urls: Type.TOptional<Type.TArray<Type.TString>>;
    same_origin: Type.TOptional<Type.TBoolean>;
    offset: Type.TOptional<Type.TInteger>;
    limit: Type.TOptional<Type.TInteger>;
    max_total_chars: Type.TOptional<Type.TInteger>;
    focus: Type.TOptional<Type.TString>;
    max_pages: Type.TOptional<Type.TInteger>;
    max_depth: Type.TOptional<Type.TInteger>;
    path_prefix: Type.TOptional<Type.TString>;
}>, Record<string, unknown>, any> & import("@earendil-works/pi-coding-agent").ToolDefinition<any, any, any>;

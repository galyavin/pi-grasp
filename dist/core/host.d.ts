import { type DocumentWorkerConfig } from "./document-worker.js";
import type { LocalEmbeddingConfiguration } from "./document-embedding.js";
import type { DocumentLibraryConfiguration } from "./document-library.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { WebToolOptions } from "./web.js";
import type { XConfiguration } from "./x-source.js";
import { type ResearchToolLoading } from "./tool-loading.js";
export interface ResearchConfiguration {
    /** SDK hosts remain eager by default; lazy loading requires Pi 1.6+. */
    toolLoading?: ResearchToolLoading;
    x?: XConfiguration;
    search: Pick<WebToolOptions, "credentials" | "allowDuckDuckGo" | "exaEndpoint" | "tavilyEndpoint" | "braveEndpoint" | "parallelEndpoint" | "diffbotEndpoint" | "brightdataEndpoint" | "brightdataZone" | "duckduckgoEndpoint" | "usageLog" | "onUsageNotice">;
    exaRead?: {
        endpoint: string;
        credential: () => string | undefined;
    };
    githubToken?: () => string | undefined;
    browser?: {
        executablePath: string;
        nativeOwnerHelperPath?: string;
    };
    documents?: DocumentWorkerConfig & {
        pythonExecutable: string;
    };
    documentLibrary?: DocumentLibraryConfiguration & {
        embedding?: LocalEmbeddingConfiguration;
    };
    unavailable?: string;
}
export interface ResearchOwner {
    shutdown(): Promise<void>;
    isQuiescent(): boolean;
}
export type StandaloneRuntimeConfiguration = Pick<ResearchConfiguration, "browser" | "documents" | "documentLibrary" | "toolLoading">;
export declare function registerSearchTools(pi: ExtensionAPI, configuration?: ResearchConfiguration): ResearchOwner;
export declare function registerStandaloneSearchTools(pi: ExtensionAPI, runtime?: StandaloneRuntimeConfiguration): ResearchOwner;
export { assertDirectTransport } from "./provider-http.js";
export { probeSearchReadiness } from "./web.js";
export type { SearchReadiness, SearchProbeProvider } from "./web.js";
export type { DocumentWorkerConfig } from "./document-worker.js";
export type { DocumentLibraryConfiguration } from "./document-library.js";
export type { DocumentView, LocalEmbeddingConfiguration } from "./document-embedding.js";
export type { ResearchToolLoading } from "./tool-loading.js";

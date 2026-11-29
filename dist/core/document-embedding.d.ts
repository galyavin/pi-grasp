export declare const DOCUMENT_VIEWS: readonly ["text", "semantic", "visual", "ocr", "structure"];
export type DocumentView = typeof DOCUMENT_VIEWS[number];
/** Frozen execution authority, independent of saved coverage or encoder capability.
 * Omission preserves ordinary-Pi defaults. Visual means image-vector indexing/
 * retrieval, not permission to attach original evidence images to Pi.
 */
export declare function documentViewAuthority(allowedViews?: readonly DocumentView[]): (views: readonly DocumentView[]) => void;
export interface DocumentEmbeddingClient {
    /** Identity of weights, precision, projection, task formatting and dimensions. */
    profile: string;
    dimensions: number;
    embedText(texts: string[], kind: "query" | "document", signal?: AbortSignal): Promise<number[][]>;
    embedImage(data: string, signal?: AbortSignal): Promise<number[]>;
}
export interface LocalEmbeddingConfiguration {
    endpoint: string;
    /** An explicit revision/precision identity; changing it rebuilds derived vectors. */
    profile: string;
    dimensions?: number;
    /** Explicit per-request budget for both text and images; defaults are 30s text / 120s image. */
    timeoutMs?: number;
    /** Optional frozen authority; omission retains standalone defaults. */
    allowedViews?: readonly DocumentView[];
}
export declare function normalizedVector(value: unknown, dimensions: number): number[];
/** A host-granted loopback client, separate from public-source transport. */
export declare function createLocalEmbeddingClient(config: LocalEmbeddingConfiguration): DocumentEmbeddingClient;

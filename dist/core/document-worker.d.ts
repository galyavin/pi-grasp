import type { DocumentLayoutPage, DocumentRegion } from "./document-layout.js";
export declare const MAX_PDF_BYTES = 20000000;
export declare const MAX_RETAINED_PDF_BYTES = 128000000;
export declare const MAX_PDF_IMAGE_PAGES = 3;
export declare const MAX_PDF_IMAGE_BYTES = 3000000;
export interface PdfPageImage {
    page: number;
    width: number;
    height: number;
    data: string;
    mimeType: "image/png";
    region?: DocumentRegion;
}
export interface PdfDocument {
    text: string;
    pages: Array<{
        page: number;
        start: number;
        end: number;
        method: "text" | "ocr";
    }>;
    total_pages: number;
    omitted_pages: number;
    warnings: string[];
    images?: PdfPageImage[];
    image_omissions?: Array<{
        page: number;
        reason: string;
    }>;
}
export interface DocumentWorkerConfig {
    /** Required on Windows; explicitly supplied absolute trusted native owner executable. */
    nativeOwnerHelperPath?: string;
    layout?: {
        pythonExecutable: string;
        artifactsPath: string;
        profile: string;
    };
    pythonExecutable?: string;
    workerPath?: string;
    timeoutMs?: number;
    maxStdoutBytes?: number;
    maxStderrBytes?: number;
}
export declare class DocumentWorker {
    private readonly config;
    private readonly layoutConfig;
    readonly layoutProfile: string | undefined;
    private readonly operations;
    private readonly lifetime;
    constructor(config?: DocumentWorkerConfig);
    extract(body: Uint8Array, options?: {
        signal?: AbortSignal;
        pages?: number[];
        includeImages?: boolean;
        forceOcr?: boolean;
    }): Promise<PdfDocument>;
    hasActiveEffect(): boolean;
    layout(path: string, page: number, signal?: AbortSignal): Promise<DocumentLayoutPage>;
    /** Only the retained-source owner supplies this file; no agent-supplied paths. */
    file(path: string, request: RetainedPdfRequest, signal?: AbortSignal): Promise<RetainedPdfResult>;
    private admit;
    stop(): Promise<void>;
    private runProcess;
    private launch;
    private collect;
}
export interface RetainedPdfRequest {
    operation: "inventory" | "text" | "ocr" | "render";
    page?: number;
    offset?: number;
    region?: DocumentRegion;
}
export interface RetainedPdfResult {
    total_pages: number;
    page?: number;
    text?: string;
    start?: number;
    end?: number;
    total_chars?: number;
    revision?: string;
    method?: "text" | "ocr";
    next_offset?: number;
    image?: PdfPageImage;
    outline?: Array<{
        title: string;
        page: number;
        level: number;
    }>;
    warnings: string[];
}
/** One finite native creation call, not a worker Job. Only an exact successful
 * receipt and joined pipes confer directory custody. Unknown creation leaves
 * native scratch retained; never derive a deletion target from a bad frame. */
export declare function protectedNativeScratch(helper: string, workerPath: string, executable: string, timeoutMs: number, signal: AbortSignal): Promise<string>;
export interface NativeReceipt {
    op: "settled";
    activeProcesses: 0;
    exitCode: number | null;
}
interface NativeWorkerLaunch {
    executable: string;
    args: string[];
    cwd: string;
    env: Record<string, string>;
    input: Uint8Array;
}
interface NativeWorkerBounds {
    timeoutMs: number;
    maxStdoutBytes: number;
    maxStderrBytes: number;
}
/** Only helper stderr is authority. Child stdout (even receipt-shaped output) is data.
 * Missing/invalid receipts keep custody and admission until an exact-job join succeeds.
 * This is a protocol implementation, not native Windows qualification.
 */
export declare function runNativeOwnedWorker(helper: string, launch: NativeWorkerLaunch, bounds: NativeWorkerBounds, signal: AbortSignal): Promise<Buffer>;
/** Strict diagnostics may accompany one zero; malformed protocol invalidates its receipt. */
export declare function observeNativeFrames(stream: NodeJS.ReadableStream, stderr: (data: Buffer) => void, invalid: (error: Error) => void, diagnostic?: (error: Error, code: string, settled: boolean) => void): () => NativeReceipt | undefined;
export declare function joinExactNativeJob(helper: string, jobId: string, timeoutMs: number): Promise<void>;
export {};

/** Host-admitted input only. Workers receive the retained copy, never this path. */
export declare function openDocumentFile(path: string, roots: readonly string[], maxBytes: number): Promise<{
    file: import("fs/promises").FileHandle;
    canonical: string;
    size: number;
    bytes: (signal: AbortSignal) => AsyncGenerator<Buffer<ArrayBuffer>, void, unknown>;
}>;

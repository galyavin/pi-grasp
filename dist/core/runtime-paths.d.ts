export declare function canonicalPath(path: string): string;
export declare function packageRoot(): string;
export declare function installationIdentity(root?: string): string;
export type RuntimeFeature = "documents" | "chromium";
export interface RuntimeSelection {
    python?: string;
    generations?: Record<string, string>;
}
export declare function readRuntimeSelection(base: string, feature: RuntimeFeature): RuntimeSelection | undefined;
export declare function runtimeGeneration(base: string, feature: RuntimeFeature, identity: string, generation: string): string;
export declare function runtimePython(directory: string): string;
/** True when path is root itself or lies beneath it. */
export declare function contains(root: string, path: string): boolean;
/** Per-checkout ownership; independent of Pi profile, npm dependencies and git clean. */
export declare function runtimePaths(root?: string): {
    root: string;
    cache: string;
    base: string;
    documentIdentity: string;
    chromiumIdentity: string;
    readonly documents: string;
    readonly python: string;
    readonly chromium: string;
    worker: string;
};

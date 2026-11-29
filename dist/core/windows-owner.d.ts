export declare function bundledNativeHelper(): string | undefined;
export declare function normalizeWindowsEnvironment(env: NodeJS.ProcessEnv): Record<string, string>;
export declare function prepareBundledJobs(helper: string, jobId: string): {
    settle(): Promise<void>;
} | undefined;

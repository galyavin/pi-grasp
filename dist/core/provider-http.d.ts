export declare const fetchPublic: (url: string, init?: RequestInit) => Promise<Response>;
export declare const fetchProvider: (url: string, init?: RequestInit) => Promise<Response>;
/**
 * Bound hosts cannot silently inherit a different route or trust configuration. NODE_USE_SYSTEM_CA is allowed: every
 * guarded request goes through PublicWebClient or the GitHub client, which pin `ca: rootCertificates`.
 */
export declare function assertDirectTransport(env?: NodeJS.ProcessEnv): void;

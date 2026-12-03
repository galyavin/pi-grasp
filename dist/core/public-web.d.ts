import { type Socket } from "node:net";
export interface PublicWebTestPolicy {
    /** Exact private origins admitted only by controlled local fixtures. */
    allowPrivateOrigins?: ReadonlySet<string>;
    /** Deterministic DNS fixture; production construction never supplies it. */
    lookup?: (hostname: string) => Promise<ResolvedAddress[]>;
}
export interface ResolvedAddress {
    address: string;
    family: 4 | 6;
}
export declare function assertPublicUrlShape(url: URL): void;
/** Reject visibly local provider targets; provider DNS and redirects are not observable here. */
export declare function assertPublicProviderUrl(url: URL): void;
export declare function wasNeverSent(error: unknown): boolean;
/** A destination refused by public-address admission (mixed or non-public DNS answers). */
export declare class PublicAddressRefusal extends Error {
}
export declare class PublicConnectionGuard {
    private readonly testPolicy?;
    constructor(testPolicy?: PublicWebTestPolicy | undefined);
    resolve(url: URL, signal?: AbortSignal): Promise<ResolvedAddress>;
    connect(url: URL, signal?: AbortSignal): Promise<Socket>;
}
export declare class PublicWebClient {
    private readonly testPolicy?;
    readonly guard: PublicConnectionGuard;
    constructor(testPolicy?: PublicWebTestPolicy | undefined);
    /** Credentialed API calls never redirect, downgrade TLS or use ambient agents. */
    fetchProvider(target: string, init?: RequestInit): Promise<Response>;
    fetch(target: string, init?: RequestInit): Promise<Response>;
    private requestOnce;
}
/** Abort only a response created by the guarded client; injected test/native
 * responses remain untouched and their body is never inspected. */
export declare function disposePublicResponse(response: Response): boolean;
/** Replaces every nonempty secret with [redacted] in a string, or in the strings inside arrays and plain objects. */
export declare function redactSecrets<T>(value: T, secrets: readonly string[]): T;
export interface BodyLimit {
    /** An abort cancels a pending read and throws the signal's reason. */
    signal?: AbortSignal;
    /** Over the cap, throw this; without it, keep the first `max` bytes and report complete=false. */
    tooLarge?: () => Error;
    /** A declared length: stop once this many bytes arrived, without waiting for the stream to end. */
    expected?: number;
}
/** Reads a response body up to `max` bytes. A body that did not end is disposed and cancelled; the reader is always released. */
export declare function readBody(response: Response, max: number, limit?: BodyLimit): Promise<{
    bytes: Buffer;
    complete: boolean;
}>;
export declare class PublicConnectProxy {
    private readonly guard;
    private readonly server;
    private readonly sockets;
    private readonly lifetime;
    private startPromise?;
    private stopPromise?;
    private stopped;
    constructor(guard: PublicConnectionGuard);
    private track;
    start(): Promise<string>;
    stop(): Promise<void>;
    private finishStop;
    hasLiveEffects(): boolean;
    private forwardConnect;
    private forwardHttp;
}

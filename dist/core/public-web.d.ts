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

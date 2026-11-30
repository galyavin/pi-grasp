/** Browser-like user agent for public page and Reddit requests. */
export declare const BROWSER_USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36";
/** One tool invocation owns the total, including pagination and context lookups. */
export declare class Acquisition {
    readonly signal: AbortSignal;
    readonly maximum: number;
    private readonly publicFetch;
    private readonly providerFetch;
    used: number;
    private pending;
    private queued;
    constructor(signal: AbortSignal, maximum?: number, publicFetch?: (url: string, init?: RequestInit) => Promise<Response>, providerFetch?: (url: string, init?: RequestInit) => Promise<Response>);
    get remaining(): number;
    reserveInitial(count: number): void;
    beginInitial(): void;
    /** `onSend(true)` runs where a request is committed to the network; `onSend(false)` follows if the transport refused it before any
     * connection (private address, DNS, policy, abort), so a caller can tell a request actually sent from one that never left. */
    fetch(url: string, init?: RequestInit, provider?: boolean, onSend?: (sent: boolean) => void): Promise<Response>;
}
export declare function sourceText(response: Response, maximum?: number): Promise<string>;

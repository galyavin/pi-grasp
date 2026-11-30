import { setTimeout as delay } from "node:timers/promises";
import { fetchPublic, fetchProvider } from "./provider-http.js";
import { disposePublicResponse, wasNeverSent } from "./public-web.js";
/** Browser-like user agent for public page and Reddit requests. */
export const BROWSER_USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36";
let redditNext = 0;
let redditCooldown = 0;
/** One tool invocation owns the total, including pagination and context lookups. */
export class Acquisition {
    signal;
    maximum;
    publicFetch;
    providerFetch;
    used = 0;
    pending = 0;
    queued = 0;
    constructor(signal, maximum = 6, publicFetch = (url, init) => fetchPublic(url, init), providerFetch = (url, init) => fetchProvider(url, init)) {
        this.signal = signal;
        this.maximum = maximum;
        this.publicFetch = publicFetch;
        this.providerFetch = providerFetch;
    }
    get remaining() { return this.maximum - this.used - this.pending - this.queued; }
    reserveInitial(count) { this.pending += count; }
    beginInitial() { if (this.pending)
        this.pending--; }
    /** `onSend(true)` runs where a request is committed to the network; `onSend(false)` follows if the transport refused it before any
     * connection (private address, DNS, policy, abort), so a caller can tell a request actually sent from one that never left. */
    async fetch(url, init = {}, provider = false, onSend) {
        this.signal.throwIfAborted();
        if (this.remaining < 1)
            throw new Error("acquisition_limit: per-call request allowance exhausted");
        const reddit = new URL(url).hostname === "www.reddit.com";
        this.queued++;
        try {
            if (reddit) {
                if (redditCooldown > Date.now())
                    throw new Error("reddit_throttled: Retry-After cooldown is active");
                const at = Math.max(Date.now(), redditNext);
                redditNext = at + 1000;
                if (at > Date.now())
                    await delay(at - Date.now(), undefined, { signal: this.signal });
            }
        }
        finally {
            this.queued--;
        }
        this.signal.throwIfAborted();
        this.used++;
        onSend?.(true);
        // A transport-followed redirect would spend an unobserved extra request.
        let response;
        try {
            response = await (provider ? this.providerFetch : this.publicFetch)(url, { ...init, signal: this.signal, redirect: "error" });
        }
        catch (error) {
            if (wasNeverSent(error))
                onSend?.(false);
            throw error;
        }
        if (this.signal.aborted) {
            if (!disposePublicResponse(response))
                await response.body?.cancel();
            this.signal.throwIfAborted();
        }
        // Provider consumers own error classification and disposal (including health).
        if (!response.ok && !provider) {
            if (reddit && response.status === 429) {
                const value = response.headers.get("retry-after") ?? "";
                const milliseconds = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
                redditCooldown = Date.now() + (Number.isFinite(milliseconds) ? Math.max(1000, Math.min(milliseconds, 300000)) : 10000);
            }
            if (!disposePublicResponse(response))
                await response.body?.cancel();
            throw new Error(`acquisition_http_${response.status}: source request failed`);
        }
        if (reddit && response.url && !['www.reddit.com', 'reddit.com'].includes(new URL(response.url).hostname)) {
            if (!disposePublicResponse(response))
                await response.body?.cancel();
            throw new Error('reddit_redirect_unavailable: source redirected outside Reddit');
        }
        return response;
    }
}
export async function sourceText(response, maximum = 4_000_000) {
    const reader = response.body?.getReader();
    if (!reader)
        return "";
    const chunks = [];
    let bytes = 0;
    try {
        for (;;) {
            const part = await reader.read();
            if (part.done)
                break;
            bytes += part.value.length;
            if (bytes > maximum)
                throw new Error("source_truncated: acquisition exceeds byte limit");
            chunks.push(part.value);
        }
        return Buffer.concat(chunks).toString("utf8");
    }
    catch (error) {
        if (!disposePublicResponse(response))
            await reader.cancel().catch(() => { });
        throw error;
    }
    finally {
        reader.releaseLock();
    }
}

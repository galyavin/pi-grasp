import { lookup as dnsLookup } from "node:dns";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, connect as netConnect } from "node:net";
import { Readable } from "node:stream";
import { rootCertificates } from "node:tls";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
const MAX_REDIRECTS = 20;
const PUBLIC_REQUEST_TIMEOUT_MS = 20_000;
const responseOwners = new WeakMap();
const deniedV4 = new BlockList();
for (const [network, prefix] of [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.88.99.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4],
]) {
    deniedV4.addSubnet(network, prefix, "ipv4");
}
const deniedV6 = new BlockList();
for (const [network, prefix] of [
    ["2001::", 23],
    ["2001:db8::", 32],
    ["2002::", 16],
    ["3fff::", 20],
]) {
    deniedV6.addSubnet(network, prefix, "ipv6");
}
const publicV6 = new BlockList();
publicV6.addSubnet("2000::", 3, "ipv6");
function unbracket(hostname) {
    return hostname.startsWith("[") && hostname.endsWith("]")
        ? hostname.slice(1, -1)
        : hostname;
}
function isPublicAddress(address, family) {
    if (family === 4)
        return !deniedV4.check(address, "ipv4");
    // Public unicast IPv6 is currently allocated from 2000::/3. Keeping this
    // allow rule narrow makes unknown/special ranges fail closed.
    return publicV6.check(address, "ipv6") && !deniedV6.check(address, "ipv6");
}
function normalizedOrigin(url) {
    return `${url.protocol}//${url.hostname.toLowerCase()}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;
}
export function assertPublicUrlShape(url) {
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error(`web_read supports only http and https: ${url.toString()}`);
    }
    if (url.username || url.password) {
        throw new Error("web_read URL credentials are not allowed");
    }
    if (!url.hostname)
        throw new Error("web_read URL has no hostname");
}
/** Reject visibly local provider targets; provider DNS and redirects are not observable here. */
export function assertPublicProviderUrl(url) {
    assertPublicUrlShape(url);
    const hostname = unbracket(url.hostname).toLowerCase().replace(/\.$/, "");
    const family = isIP(hostname);
    if (family ? !isPublicAddress(hostname, family) : !hostname.includes(".") || /(?:^|\.)(?:localhost|localdomain|local|internal|home\.arpa)$/.test(hostname)) {
        throw new Error("Provider source URL must identify a public host");
    }
}
const refusedBeforeConnect = new WeakSet();
/** Marks an error thrown before any connection was attempted for a request (policy, DNS, guard or abort), so callers can tell it was never sent. */
function neverSentError(error) {
    if (typeof error === "object" && error !== null)
        refusedBeforeConnect.add(error);
    return error;
}
export function wasNeverSent(error) {
    return typeof error === "object" && error !== null && refusedBeforeConnect.has(error);
}
/** A destination refused by public-address admission (mixed or non-public DNS answers). */
export class PublicAddressRefusal extends Error {
}
export class PublicConnectionGuard {
    testPolicy;
    constructor(testPolicy) {
        this.testPolicy = testPolicy;
    }
    async resolve(url, signal) {
        assertPublicUrlShape(url);
        const privateFixture = this.testPolicy?.allowPrivateOrigins?.has(normalizedOrigin(url));
        const hostname = unbracket(url.hostname);
        const literalFamily = isIP(hostname);
        const resolution = literalFamily
            ? Promise.resolve([{ address: hostname, family: literalFamily }])
            : this.testPolicy?.lookup
                ? this.testPolicy.lookup(hostname)
                : new Promise((resolve, reject) => {
                    dnsLookup(hostname, { all: true, verbatim: true }, (error, records) => {
                        if (error)
                            reject(error);
                        else
                            resolve(records);
                    });
                });
        const answers = await abortable(resolution, signal);
        if (answers.length === 0) {
            throw new Error("web_read hostname resolved to no addresses");
        }
        if (!privateFixture) {
            const publicCount = answers.filter(({ address, family }) => isPublicAddress(address, family)).length;
            // Reject mixed answers rather than silently selecting a public member: a
            // later family fallback must not turn DNS rebinding into policy choice.
            if (publicCount > 0 && publicCount < answers.length) {
                throw new PublicAddressRefusal("web_read hostname has mixed public and private answers");
            }
            if (publicCount === 0) {
                throw new PublicAddressRefusal("web_read destination is not publicly routable");
            }
        }
        return answers[0];
    }
    async connect(url, signal) {
        const selected = await this.resolve(url, signal);
        if (signal?.aborted)
            throw signal.reason;
        const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
        return new Promise((resolve, reject) => {
            const socket = netConnect({
                host: selected.address,
                port,
                family: selected.family,
            });
            const aborted = () => {
                socket.off("error", failed);
                socket.destroy();
                reject(signal?.reason);
            };
            const failed = (error) => {
                signal?.removeEventListener("abort", aborted);
                reject(error);
            };
            socket.once("error", failed);
            signal?.addEventListener("abort", aborted, { once: true });
            socket.once("connect", () => {
                socket.off("error", failed);
                signal?.removeEventListener("abort", aborted);
                resolve(socket);
            });
        });
    }
}
function abortable(promise, signal) {
    if (!signal)
        return promise;
    if (signal.aborted)
        return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
        const aborted = () => reject(signal.reason);
        signal.addEventListener("abort", aborted, { once: true });
        void promise.then((value) => {
            signal.removeEventListener("abort", aborted);
            resolve(value);
        }, (error) => {
            signal.removeEventListener("abort", aborted);
            reject(error);
        });
    });
}
function responseBody(message) {
    const encoding = String(message.headers["content-encoding"] ?? "")
        .trim()
        .toLowerCase();
    let body = message;
    if (encoding === "gzip")
        body = message.pipe(createGunzip());
    else if (encoding === "deflate")
        body = message.pipe(createInflate());
    else if (encoding === "br")
        body = message.pipe(createBrotliDecompress());
    else if (encoding && encoding !== "identity") {
        message.destroy();
        throw new Error(`web_read unsupported content encoding: ${encoding}`);
    }
    return Readable.toWeb(body);
}
function responseHeaders(message) {
    const headers = new Headers();
    for (let index = 0; index < message.rawHeaders.length; index += 2) {
        const name = message.rawHeaders[index];
        const value = message.rawHeaders[index + 1];
        if (name && value !== undefined)
            headers.append(name, value);
    }
    if (message.headers["content-encoding"] &&
        message.headers["content-encoding"] !== "identity") {
        headers.delete("content-encoding");
        headers.delete("content-length");
    }
    return headers;
}
export class PublicWebClient {
    testPolicy;
    guard;
    constructor(testPolicy) {
        this.testPolicy = testPolicy;
        this.guard = new PublicConnectionGuard(testPolicy);
    }
    /** Credentialed API calls never redirect, downgrade TLS or use ambient agents. */
    async fetchProvider(target, init = {}) {
        let url, selected;
        try {
            url = new URL(target);
            assertPublicUrlShape(url);
            if (url.protocol !== "https:" && !this.testPolicy?.allowPrivateOrigins?.has(normalizedOrigin(url))) {
                throw new Error("Provider endpoint requires verified HTTPS");
            }
            if (init.method && !["GET", "POST"].includes(init.method.toUpperCase()))
                throw new Error("Unsupported provider method");
            if (init.body !== undefined && typeof init.body !== "string")
                throw new Error("Provider body must be a string");
            selected = await this.guard.resolve(url, init.signal ?? undefined);
        }
        catch (error) {
            throw neverSentError(error);
        }
        const response = await this.requestOnce(url, selected, init);
        if (response.status >= 300 && response.status < 400) {
            disposePublicResponse(response);
            throw new Error("Credentialed endpoint redirected; request refused");
        }
        Object.defineProperty(response, "url", { value: url.toString() });
        return response;
    }
    async fetch(target, init = {}) {
        let current;
        try {
            current = new URL(target);
            if (init.method && init.method.toUpperCase() !== "GET") {
                throw new Error(`web_read public client does not support ${init.method}`);
            }
        }
        catch (error) {
            throw neverSentError(error);
        }
        for (let redirects = 0;; redirects += 1) {
            let selected;
            try {
                assertPublicUrlShape(current);
                if (redirects > MAX_REDIRECTS) {
                    throw new Error(`web_read exceeded ${MAX_REDIRECTS} redirects`);
                }
                selected = await this.guard.resolve(current, init.signal ?? undefined);
            }
            catch (error) {
                // Only the first hop's refusal means nothing was sent; a later hop follows a request that already went out.
                throw redirects === 0 ? neverSentError(error) : error;
            }
            const response = await this.requestOnce(current, selected, init);
            if (![301, 302, 303, 307, 308].includes(response.status) ||
                !response.headers.has("location")) {
                Object.defineProperty(response, "url", { value: current.toString() });
                return response;
            }
            await response.body?.cancel().catch(() => undefined);
            if (init.redirect === "error")
                throw new Error("Redirect refused by request policy");
            const next = new URL(response.headers.get("location"), current);
            if (current.protocol === "https:" && next.protocol !== "https:")
                throw new Error("HTTPS redirect cannot downgrade verified TLS");
            current = next;
        }
    }
    requestOnce(url, selected, init) {
        return new Promise((resolve, reject) => {
            const headers = new Headers(init.headers);
            if (!headers.has("accept-encoding")) {
                headers.set("accept-encoding", "gzip, deflate, br");
            }
            const request = (url.protocol === "https:" ? httpsRequest : httpRequest)({
                protocol: url.protocol,
                hostname: selected.address,
                family: selected.family,
                port: url.port || undefined,
                method: init.method ?? "GET",
                agent: false,
                ...(url.protocol === "https:" ? { rejectUnauthorized: true, ca: [...rootCertificates] } : {}),
                path: `${url.pathname}${url.search}`,
                headers: { ...Object.fromEntries(headers), host: url.host },
                servername: url.protocol === "https:" && isIP(unbracket(url.hostname)) === 0
                    ? url.hostname
                    : undefined,
                timeout: PUBLIC_REQUEST_TIMEOUT_MS,
                signal: init.signal ?? AbortSignal.timeout(PUBLIC_REQUEST_TIMEOUT_MS),
            }, (message) => {
                try {
                    const empty = [204, 205, 304].includes(message.statusCode ?? 0);
                    const response = new Response(empty ? null : responseBody(message), {
                        status: message.statusCode,
                        statusText: message.statusMessage,
                        headers: responseHeaders(message),
                    });
                    if (empty)
                        message.resume();
                    responseOwners.set(response, message);
                    resolve(response);
                }
                catch (error) {
                    message.destroy();
                    reject(error);
                }
            });
            request.once("timeout", () => request.destroy(new Error("web_read request timed out")));
            request.once("error", reject);
            request.end(init.body);
        });
    }
}
/** Abort only a response created by the guarded client; injected test/native
 * responses remain untouched and their body is never inspected. */
export function disposePublicResponse(response) {
    const owner = responseOwners.get(response);
    owner?.destroy();
    return owner !== undefined;
}
/** Replaces every nonempty secret with [redacted] in a string, or in the strings inside arrays and plain objects. */
export function redactSecrets(value, secrets) {
    if (typeof value === "string")
        return secrets.reduce((text, secret) => secret ? text.split(secret).join("[redacted]") : text, value);
    if (Array.isArray(value))
        return value.map(item => redactSecrets(item, secrets));
    if (value && typeof value === "object")
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactSecrets(item, secrets)]));
    return value;
}
/** Reads a response body up to `max` bytes. A body that did not end is disposed and cancelled; the reader is always released. */
export async function readBody(response, max, limit = {}) {
    const reader = response.body?.getReader();
    if (!reader)
        return { bytes: Buffer.alloc(0), complete: true };
    const { signal, tooLarge, expected } = limit;
    const chunks = [];
    let total = 0, complete = false;
    let cancellation;
    const cancel = () => { cancellation ??= reader.cancel().catch(() => { }); };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
        for (;;) {
            signal?.throwIfAborted();
            if (expected !== undefined && total === expected) {
                complete = true;
                break;
            }
            const { done, value } = await reader.read();
            signal?.throwIfAborted();
            if (done) {
                complete = true;
                break;
            }
            if (total + value.byteLength > max) {
                if (tooLarge)
                    throw tooLarge();
                chunks.push(value.subarray(0, max - total));
                total = max;
                break;
            }
            chunks.push(value);
            total += value.byteLength;
        }
    }
    finally {
        signal?.removeEventListener("abort", cancel);
        if (!complete) {
            disposePublicResponse(response);
            cancel();
        }
        await cancellation;
        reader.releaseLock();
    }
    return { bytes: Buffer.concat(chunks, total), complete };
}
export class PublicConnectProxy {
    guard;
    server = createServer();
    sockets = new Set();
    lifetime = new AbortController();
    startPromise;
    stopPromise;
    stopped = false;
    constructor(guard) {
        this.guard = guard;
        this.server.on("connection", (socket) => {
            this.track(socket);
        });
        this.server.on("request", (request, response) => {
            void this.forwardHttp(request, response);
        });
        this.server.on("connect", (request, browserSocket, head) => {
            void this.forwardConnect(request, browserSocket, head);
        });
        // Plain ws:// proxy upgrades are intentionally denied. Secure wss:// uses
        // CONNECT and remains mediated by the guarded tunnel.
        this.server.on("upgrade", (_request, socket) => {
            socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        });
        this.server.on("clientError", (_error, socket) => socket.destroy());
    }
    track(socket) {
        if (this.stopped) {
            socket.destroy();
            return false;
        }
        if (this.sockets.has(socket))
            return true;
        this.sockets.add(socket);
        socket.once("close", () => this.sockets.delete(socket));
        return true;
    }
    start() {
        if (this.stopped)
            return Promise.reject(new Error("public proxy is stopped"));
        this.startPromise ??= new Promise((resolve, reject) => {
            this.server.once("error", reject);
            this.server.listen(0, "127.0.0.1", () => {
                this.server.off("error", reject);
                if (this.stopped) {
                    reject(new Error("public proxy stopped during start"));
                    return;
                }
                const address = this.server.address();
                if (!address || typeof address === "string") {
                    reject(new Error("public proxy exposed no TCP address"));
                    return;
                }
                resolve(`http://127.0.0.1:${address.port}`);
            });
        });
        return this.startPromise;
    }
    stop() {
        this.stopPromise ??= this.finishStop().catch(error => { this.stopPromise = undefined; throw error; });
        return this.stopPromise;
    }
    async finishStop() {
        this.stopped = true;
        this.lifetime.abort(new Error("public proxy is stopping"));
        await this.startPromise?.catch(() => undefined);
        const closed = [...this.sockets].map((socket) => new Promise((resolve) => {
            if (socket.closed) {
                resolve();
                return;
            }
            socket.once("close", resolve);
            socket.destroy();
        }));
        if (this.server.listening)
            await new Promise((resolve, reject) => {
                this.server.close((error) => (error ? reject(error) : resolve()));
                this.server.closeAllConnections();
            });
        await Promise.all(closed);
    }
    hasLiveEffects() {
        return this.server.listening || this.sockets.size > 0;
    }
    async forwardConnect(request, browserSocket, head) {
        const interrupted = new AbortController();
        browserSocket.once("close", () => interrupted.abort());
        try {
            const authority = request.url ?? "";
            const url = new URL(`https://${authority}`);
            const upstream = await this.guard.connect(url, AbortSignal.any([
                this.lifetime.signal,
                interrupted.signal,
                AbortSignal.timeout(PUBLIC_REQUEST_TIMEOUT_MS),
            ]));
            if (browserSocket.destroyed) {
                upstream.destroy();
                return;
            }
            if (!this.track(upstream))
                return;
            browserSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            if (head.length > 0)
                upstream.write(head);
            upstream.once("error", () => browserSocket.destroy());
            browserSocket.once("error", () => upstream.destroy());
            browserSocket.once("close", () => upstream.destroy());
            browserSocket.pipe(upstream).pipe(browserSocket);
        }
        catch {
            browserSocket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        }
    }
    async forwardHttp(request, response) {
        const interrupted = new AbortController();
        request.once("aborted", () => interrupted.abort());
        response.once("close", () => interrupted.abort());
        try {
            const target = new URL(request.url ?? "");
            if (target.protocol !== "http:")
                throw new Error("CONNECT required");
            const selected = await this.guard.resolve(target, AbortSignal.any([
                this.lifetime.signal,
                interrupted.signal,
                AbortSignal.timeout(PUBLIC_REQUEST_TIMEOUT_MS),
            ]));
            if (this.stopped || request.destroyed || response.destroyed)
                return;
            const upstream = httpRequest({
                host: selected.address,
                family: selected.family,
                port: target.port || 80,
                path: `${target.pathname}${target.search}`,
                method: request.method,
                headers: { ...request.headers, host: target.host },
            }, (upstreamResponse) => {
                response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
                upstreamResponse.pipe(response);
            });
            upstream.once("socket", (socket) => {
                if (!this.track(socket))
                    upstream.destroy();
            });
            upstream.once("error", () => response.destroy());
            request.once("aborted", () => upstream.destroy());
            response.once("close", () => upstream.destroy());
            request.pipe(upstream);
        }
        catch {
            response.writeHead(403, { connection: "close" });
            response.end();
        }
    }
}

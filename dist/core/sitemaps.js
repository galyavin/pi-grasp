import { load } from "cheerio";
import { XMLValidator } from "fast-xml-parser";
import { createGunzip } from "node:zlib";
import { finished } from "node:stream/promises";
import { assertPublicUrlShape, disposePublicResponse } from "./public-web.js";
const MAX_BYTES = 4_000_000;
const MAX_LINKS = 5000;
const MAX_LINK_BYTES = 1_000_000;
function urlAt(value, base) {
    try {
        const url = new URL(value, base);
        assertPublicUrlShape(url);
        url.hash = "";
        if (url.href.length <= 4096)
            return url.href;
    }
    catch { /* Invalid declarations are not acquisition targets. */ }
    return undefined;
}
/** Dedupe retains publisher claims; conflicting dates are not silently selected. */
export function mergeSitemapLink(prior, next) {
    return { ...prior,
        ...(!prior.lastmod && next.lastmod ? { lastmod: next.lastmod } : {}),
        ...(!prior.sitemap_url && next.sitemap_url ? { sitemap_url: next.sitemap_url } : {}),
        ...(prior.lastmod_conflict || next.lastmod_conflict || (prior.lastmod && next.lastmod && prior.lastmod !== next.lastmod) ? { lastmod_conflict: true } : {}),
    };
}
/** Data-only XML parsing. Reject DTDs, excessive nesting and malformed documents. */
export function parseSitemap(raw, source) {
    if (!/^\uFEFF?\s*(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<(?:[\w.-]+:)?(?:urlset|sitemapindex)(?:\s|>)/.test(raw))
        return;
    if (Buffer.byteLength(raw) > MAX_BYTES || /<!\s*(?:DOCTYPE|ENTITY)\b/i.test(raw))
        throw new Error("Sitemap XML limit or forbidden declaration");
    let depth = 0, tags = 0;
    const xml = raw.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<\/?[\w:.-]+\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/g, (token) => {
        // Processing instructions contain no references; Cheerio can mistake a > inside one for its end.
        if (token.startsWith("<?"))
            return "";
        if (token.startsWith("<!"))
            return token;
        if (++tags > 60_000)
            throw new Error("Sitemap XML structure limit");
        if (token.startsWith("</"))
            depth--;
        else if (!token.endsWith("/>"))
            depth++;
        if (depth > 64)
            throw new Error("Sitemap XML nesting limit");
        return token;
    });
    if (XMLValidator.validate(raw) !== true)
        throw new Error("Invalid sitemap XML");
    const $ = load(xml, { xmlMode: true });
    const root = $.root().children().first();
    const name = (node) => typeof node?.name === "string" ? node.name.split(":").at(-1) : "";
    const kind = name(root[0]);
    if (kind !== "urlset" && kind !== "sitemapindex")
        return;
    const links = new Map();
    let bytes = 2, truncated = false;
    root.children().each((_i, element) => {
        if (name(element) !== (kind === "urlset" ? "url" : "sitemap"))
            return;
        const children = $(element).children();
        const loc = children.filter((_j, node) => name(node) === "loc").first().text().trim();
        const url = urlAt(loc, source);
        if (!loc || !url)
            return;
        const date = children.filter((_j, node) => name(node) === "lastmod").first().text().trim();
        const link = { url, text: "", kind: kind === "urlset" ? "link" : "sitemap", sitemap_url: source, ...(date ? { lastmod: date.slice(0, 100) } : {}) };
        const prior = links.get(url), merged = prior ? mergeSitemapLink(prior, link) : link;
        const size = JSON.stringify(merged).length - (prior ? JSON.stringify(prior).length : -1);
        if ((!prior && links.size >= MAX_LINKS) || bytes + size > MAX_LINK_BYTES) {
            truncated = true;
            return;
        }
        links.set(url, merged);
        bytes += size;
    });
    return { links: [...links.values()], truncated, kind };
}
async function readBytes(response, maxBytes, signal) {
    const reader = response.body?.getReader();
    if (!reader) {
        disposePublicResponse(response);
        return Buffer.alloc(0);
    }
    const parts = [];
    let bytes = 0;
    let cancellation;
    const cancel = () => { cancellation ??= reader.cancel(signal?.reason).catch(() => { }); };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
        while (true) {
            signal?.throwIfAborted();
            const item = await reader.read();
            if (item.done)
                break;
            bytes += item.value.length;
            if (bytes > maxBytes)
                throw new Error("Sitemap response byte limit");
            parts.push(item.value);
        }
        return Buffer.concat(parts);
    }
    finally {
        signal?.removeEventListener("abort", cancel);
        cancel();
        await cancellation;
        reader.releaseLock();
        disposePublicResponse(response);
    }
}
/** Also handles .gz files (distinct from HTTP Content-Encoding decompression). */
export async function sitemapText(response, signal, maxBytes = MAX_BYTES) {
    let bytes = await readBytes(response, maxBytes, signal);
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
        const gunzip = createGunzip();
        const chunks = [];
        let length = 0;
        const settled = finished(gunzip).catch(() => { });
        const abort = () => gunzip.destroy(new Error("Sitemap decompression cancelled"));
        signal?.addEventListener("abort", abort, { once: true });
        try {
            signal?.throwIfAborted();
            gunzip.end(bytes);
            for await (const part of gunzip) {
                length += part.length;
                if (length > maxBytes)
                    throw new Error("Sitemap decompressed byte limit");
                chunks.push(part);
            }
            bytes = Buffer.concat(chunks);
        }
        finally {
            signal?.removeEventListener("abort", abort);
            gunzip.destroy();
            await settled;
        }
    }
    signal?.throwIfAborted();
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}
/** Bounded explicit manifest acquisition, using the caller's guarded transport. Never reads leaf pages. */
export async function discoverSitemaps(fetch, input, parent) {
    const maxAttempts = input.max_pages ?? 8, maxDepth = input.max_depth ?? 3;
    if (Number(Boolean(input.url)) + Number(Boolean(input.sitemap_url)) !== 1 || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 12 || !Number.isInteger(maxDepth) || maxDepth < 0 || maxDepth > 3)
        throw new Error("Map requires one site url or sitemap_url, 1–12 acquisitions and depth 0–3");
    const seed = new URL((input.url ?? input.sitemap_url));
    assertPublicUrlShape(seed);
    seed.hash = "";
    const origin = seed.origin;
    if (input.path_prefix && (!input.path_prefix.startsWith("/") || /[?#]/.test(input.path_prefix)))
        throw new Error("path_prefix must be an absolute URL path");
    const deadline = AbortSignal.timeout(120_000), signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
    const acquired = [];
    const visited = new Set(), leaves = new Map();
    let bytes = 2, limitReached = false, outsideOriginReferences = 0, pathFilteredReferences = 0;
    const inScope = (url) => input.same_origin === false || new URL(url).origin === origin;
    const get = async (url, robots = false) => {
        if (acquired.length >= maxAttempts || signal.aborted) {
            limitReached = true;
            return;
        }
        const row = { url, status: "failed" };
        acquired.push(row);
        try {
            const response = await fetch(url, { signal, headers: { accept: robots ? "text/plain" : "application/xml,text/xml,application/gzip,*/*", "user-agent": "pi-grasp" } });
            const finalUrl = response.url || url;
            row.final_url = finalUrl;
            if (!inScope(finalUrl) || !response.ok) {
                row.status = !inScope(finalUrl) ? "outside_origin" : `http_${response.status}`;
                disposePublicResponse(response);
                await response.body?.cancel().catch(() => { });
                return;
            }
            const text = await sitemapText(response, signal, robots ? 100_000 : MAX_BYTES);
            row.status = robots ? "robots_read" : "unrecognized";
            return { text, url: finalUrl };
        }
        catch (error) {
            parent?.throwIfAborted();
            row.status = signal.aborted ? "deadline" : error instanceof Error && /limit/.test(error.message) ? "resource_limit" : "failed";
            limitReached ||= row.status === "resource_limit";
            return;
        }
    };
    const drain = async (candidates) => {
        const queue = candidates.map((url) => ({ url, depth: 0 }));
        while (queue.length && !signal.aborted) {
            if (acquired.length >= maxAttempts) {
                limitReached = true;
                break;
            }
            const current = queue.shift();
            if (visited.has(current.url))
                continue;
            if (!inScope(current.url)) {
                outsideOriginReferences++;
                continue;
            }
            visited.add(current.url);
            const result = await get(current.url);
            if (!result)
                continue;
            let parsed;
            try {
                parsed = parseSitemap(result.text, result.url);
            }
            catch (error) {
                const limited = error instanceof Error && /limit/.test(error.message);
                acquired.at(-1).status = limited ? "resource_limit" : "invalid_xml";
                limitReached ||= limited;
                continue;
            }
            if (!parsed)
                continue;
            acquired.at(-1).status = "parsed";
            limitReached ||= parsed.truncated;
            for (const link of parsed.links) {
                if (!inScope(link.url)) {
                    outsideOriginReferences++;
                    continue;
                }
                if (link.kind === "sitemap") {
                    if (visited.has(link.url) || queue.some((item) => item.url === link.url))
                        continue;
                    if (current.depth >= maxDepth || queue.length >= 25) {
                        limitReached = true;
                        continue;
                    }
                    queue.push({ url: link.url, depth: current.depth + 1 });
                }
                else {
                    if (input.path_prefix && !(new URL(link.url).pathname === input.path_prefix || new URL(link.url).pathname.startsWith(input.path_prefix.replace(/\/$/, "") + "/"))) {
                        pathFilteredReferences++;
                        continue;
                    }
                    const prior = leaves.get(link.url), merged = prior ? mergeSitemapLink(prior, link) : link;
                    const size = JSON.stringify(merged).length - (prior ? JSON.stringify(prior).length : -1);
                    if ((!prior && leaves.size >= MAX_LINKS) || bytes + size > MAX_LINK_BYTES) {
                        limitReached = true;
                        continue;
                    }
                    leaves.set(link.url, merged);
                    bytes += size;
                }
            }
        }
    };
    if (input.sitemap_url)
        await drain([seed.href]);
    else {
        const robots = await get(`${origin}/robots.txt`, true);
        const candidates = [];
        for (const line of robots?.text.split(/\r?\n/) ?? []) {
            const match = /^\s*Sitemap:\s*(\S+)\s*$/i.exec(line.replace(/\s+#.*$/, ""));
            const url = match ? urlAt(match[1], robots.url) : undefined;
            if (url && !candidates.includes(url)) {
                if (candidates.length < 25)
                    candidates.push(url);
                else
                    limitReached = true;
            }
        }
        await drain(candidates);
        // A broken declaration must not suppress conventional fallback.
        if (!leaves.size)
            await drain([`${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`]);
    }
    parent?.throwIfAborted();
    return { links: [...leaves.values()], acquisitions: acquired, acquisition_attempts: acquired.length, limit_reached: limitReached, outside_origin_references: outsideOriginReferences, path_filtered_references: pathFilteredReferences, deadline_reached: deadline.aborted, references_verified: false, completeness: "not_established", source_url: seed.href };
}

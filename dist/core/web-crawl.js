import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { DocumentStore, DocumentStorageLimitError } from "./documents.js";
import { assertPublicUrlShape } from "./public-web.js";
import { rankPassages, terms } from "./relevance.js";
import { omitReadBody } from "./read-presentation.js";
import { discoverSitemaps } from "./sitemaps.js";
/** Reserve actual compact rows before admitting page bodies; no size estimates. */
function batchDetails(store, responses, metadata, budget) {
    const results = responses.map((response) => ({
        ...omitReadBody(response),
        status: response.document_id && store.has(String(response.document_id)) && response.status === "read" ? "stored" : response.status,
        ...(response.document_id ? { document_id: response.document_id, snapshot_available: store.has(String(response.document_id)) } : {}),
        ...(response.full_document_id ? { full_document_id: response.full_document_id, full_document_available: store.has(String(response.full_document_id)) } : {}),
    }));
    const details = { ...metadata, results };
    if (JSON.stringify(details).length > budget)
        throw new Error("Batch metadata exceeds max_total_chars");
    for (const [index, response] of responses.entries()) {
        const compact = results[index];
        results[index] = {
            ...response,
            ...(response.document_id ? { snapshot_available: store.has(String(response.document_id)) } : {}),
            ...(response.full_document_id ? { full_document_available: store.has(String(response.full_document_id)) } : {}),
        };
        if (JSON.stringify(details).length > budget)
            results[index] = compact;
    }
    return details;
}
export function createWebCrawlTool(store, read, fetch) {
    let activeBatch = false;
    return defineTool({
        name: "web_crawl",
        label: "Discover, read or crawl public sources",
        description: "Discover links/sitemap entries, map site manifests, read up to 8 urls, or crawl a focus topic. Map fetches manifests only: at most 12 acquisitions/5000 retained references. Crawl follows at most 12 pages/3 levels and retains full snapshots; same-origin selection is default, and outside-origin redirects are never expanded with same_origin. One map/batch/crawl at a time, concurrency two, 120-second deadline and serialized output budget. Accepted snapshots survive until return; storage limits stop acquisition, and return waits for cleanup. Stopping does not establish research completeness.",
        parameters: Type.Object({
            mode: Type.Enum(["discover", "read", "crawl", "map"], { type: "string" }),
            url: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
            sitemap_url: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: "Map mode only: start from this sitemap instead of locating sitemaps at a site's origin." })),
            document_id: Type.Optional(Type.String({ minLength: 1 })),
            urls: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { minItems: 1, maxItems: 8, uniqueItems: true })),
            same_origin: Type.Optional(Type.Boolean({ description: "When true (default), select links from the final origin; outside-origin redirects may be read but never expanded." })),
            offset: Type.Optional(Type.Integer({ minimum: 0 })),
            limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
            max_total_chars: Type.Optional(Type.Integer({ minimum: 4000, maximum: 200_000 })),
            focus: Type.Optional(Type.String({ minLength: 1, maxLength: 500, description: "Rank discovery/crawl links and focus fetched pages on this topic." })),
            max_pages: Type.Optional(Type.Integer({ minimum: 1, maximum: 12, description: "Crawl page attempts (default 5), or map acquisitions including robots/failures (default 8). Redirects have separate transport bounds." })),
            max_depth: Type.Optional(Type.Integer({ minimum: 0, maximum: 3, description: "Crawl link depth, seed=0; default 2." })),
            path_prefix: Type.Optional(Type.String({ minLength: 1, maxLength: 1000, description: "Crawl path boundary, e.g. /docs. Applies to discovered URLs." })),
        }, { additionalProperties: false }),
        execute: async (_id, input, signal) => store.withRetention(async () => {
            signal?.throwIfAborted();
            const budget = input.max_total_chars ?? 80_000;
            if (!Number.isInteger(budget) || budget < 4000 || budget > 200_000)
                throw new Error("max_total_chars must be between 4000 and 200000");
            const result = (details) => ({ content: [{ type: "text", text: JSON.stringify(details) }], details });
            if (input.sitemap_url && input.mode !== "map")
                throw new Error("sitemap_url is only supported in map mode");
            if (input.mode === "map") {
                if (!fetch)
                    throw new Error("Sitemap mapping transport unavailable");
                if (input.document_id || input.urls || input.offset !== undefined || input.limit !== undefined)
                    throw new Error("Map requires a site url or sitemap_url; use the returned document_id for offline navigation");
                if (activeBatch)
                    throw new Error("batch_busy: one map, batch or crawl is already active");
                activeBatch = true;
                try {
                    const { links, ...metadata } = await discoverSitemaps(fetch, input, signal);
                    if (input.focus) {
                        const scores = new Map(rankPassages(links.map((link) => ({ text: link.url })), input.focus).map((hit) => [links[hit.index].url, hit.score]));
                        links.sort((a, b) => (scores.get(b.url) ?? 0) - (scores.get(a.url) ?? 0));
                    }
                    const id = store.put({ text: links.map((link) => JSON.stringify(link)).join("\n"), format: "literal", metadata: { ...metadata, acquisition: "sitemap_map", url: metadata.source_url, dates: "publisher_claims", total_links: links.length }, links });
                    const shown = [];
                    const details = { ...metadata, mode: "map", document_id: id, total_links: links.length, links: shown, output_truncated: false, acquisitions_omitted: 0, stored_links_truncated: store.links(id).truncated, note: "Full retained map is JSONL text: use web_read(document_id) with find_text or line ranges. Listed page contents were not fetched; dates are publisher claims." };
                    // Keep acquisition provenance bounded too; full records remain in the snapshot.
                    if (JSON.stringify(details).length > budget) {
                        details.acquisitions_omitted = details.acquisitions.length;
                        details.acquisitions = [];
                    }
                    if (JSON.stringify(details).length > budget)
                        throw new Error("Map metadata exceeds max_total_chars");
                    // Each listed link adds its JSON plus a comma; the first needs no comma, hence the -1.
                    let size = JSON.stringify(details).length - 1;
                    for (const link of links) {
                        size += JSON.stringify(link).length + 1;
                        if (size > budget) {
                            details.output_truncated = true;
                            break;
                        }
                        shown.push(link);
                    }
                    return result(details);
                }
                finally {
                    activeBatch = false;
                }
            }
            if (input.mode === "discover") {
                if (input.urls || input.max_pages !== undefined || input.max_depth !== undefined || input.path_prefix !== undefined || Number(input.url !== undefined) + Number(input.document_id !== undefined) !== 1)
                    throw new Error("Discovery requires exactly one url or document_id; crawl limits do not apply");
                const offset = input.offset ?? 0;
                const limit = input.limit ?? 50;
                if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100)
                    throw new Error("Invalid discovery offset or limit");
                const id = input.document_id ?? String((await read({ url: input.url, max_chars: 500 }, signal)).document_id);
                const source = store.links(id);
                const origin = source.url ? new URL(source.url).origin : undefined;
                let links = source.links.filter((link) => !origin || input.same_origin === false || new URL(link.url).origin === origin);
                if (input.focus) {
                    const ranked = rankPassages(links.map((link) => ({ text: `${link.text} ${new URL(link.url).pathname}` })), input.focus);
                    const scores = new Map(ranked.map((hit) => [hit.index, hit.score]));
                    links = links.map((link, index) => ({ link, score: scores.get(index) ?? 0 })).sort((a, b) => b.score - a.score).map(({ link }) => link);
                }
                const returned = [];
                const details = () => ({ document_id: id, ...(source.url ? { source_url: source.url } : { same_origin_applicable: false }), links: returned, total_links: links.length, source_links_truncated: source.truncated, references_verified: false, ...(offset + returned.length < links.length ? { next_offset: offset + returned.length } : {}) });
                if (JSON.stringify(details()).length > budget)
                    throw new Error("Discovery metadata exceeds output budget; increase max_total_chars");
                for (const link of links.slice(offset, offset + limit)) {
                    returned.push(link);
                    if (JSON.stringify(details()).length > budget) {
                        returned.pop();
                        break;
                    }
                }
                if (!returned.length && offset < links.length)
                    throw new Error("Discovery item exceeds output budget; increase max_total_chars");
                return result(details());
            }
            if (input.mode === "crawl") {
                if (!input.url || input.urls || input.document_id || input.offset !== undefined || input.limit !== undefined)
                    throw new Error("Crawl requires one seed url; discovery pagination does not apply");
                const maxPages = input.max_pages ?? 5, maxDepth = input.max_depth ?? 2;
                if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 12 || !Number.isInteger(maxDepth) || maxDepth < 0 || maxDepth > 3)
                    throw new Error("Invalid crawl page or depth limit");
                if (input.path_prefix && (!input.path_prefix.startsWith("/") || /[?#]/.test(input.path_prefix)))
                    throw new Error("path_prefix must be an absolute URL path");
                const seed = new URL(input.url);
                assertPublicUrlShape(seed);
                seed.hash = "";
                if (seed.href.length > 4096)
                    throw new Error("URL exceeds 4096 characters");
                if (activeBatch)
                    throw new Error("batch_busy: one selected batch or crawl is already active");
                activeBatch = true;
                const deadline = AbortSignal.timeout(120_000), combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
                const queue = [{ url: seed.href, depth: 0, score: 0 }];
                const attempted = new Set();
                const prefix = input.path_prefix?.replace(/\/$/, "");
                const queryTerms = new Set([...new Set(terms(input.focus ?? ""))].slice(0, 32));
                // A link's score is independent of which other pages fit the frontier.
                const score = (url, label) => [...new Set(terms(label + " " + url.pathname))]
                    .filter(term => queryTerms.has(term)).length;
                const responses = [];
                let origin = seed.origin, depthLimited = false, frontierLimited = false, storageLimited = false;
                const eligible = (target, source, depth) => {
                    const scopeOrigin = depth === 0 ? source.origin : origin;
                    if (input.same_origin !== false && (source.origin !== scopeOrigin || target.origin !== scopeOrigin))
                        return false;
                    if (target.href === source.href || attempted.has(target.href))
                        return false;
                    if (prefix && target.pathname !== prefix && !target.pathname.startsWith(prefix + "/"))
                        return false;
                    if (depth < maxDepth)
                        return true;
                    depthLimited = true;
                    return false;
                };
                try {
                    while (queue.length && responses.length < maxPages && !combined.aborted && !storageLimited) {
                        const batch = queue.splice(0, Math.min(2, maxPages - responses.length));
                        for (const entry of batch)
                            attempted.add(entry.url);
                        const acquired = await Promise.all(batch.map(async (entry) => {
                            try {
                                let links, linksTruncated = false;
                                const readPage = () => read({ url: entry.url, focus: input.focus, max_chars: Math.max(500, Math.floor((budget - 3000) / maxPages / 2)) }, combined);
                                const doc = input.focus ? await store.withCrawlLinks({
                                    eligible: (target, source) => eligible(target, source, entry.depth),
                                    score,
                                    receive: (selected, truncated) => { links = selected; linksTruncated = truncated; },
                                }, readPage) : await readPage();
                                return { entry, doc, links, linksTruncated };
                            }
                            catch (error) {
                                const capacity = error instanceof DocumentStorageLimitError;
                                storageLimited ||= capacity;
                                return { entry, capacity, error: (error instanceof Error ? error.message : String(error)).slice(0, 300) };
                            }
                        }));
                        for (const { entry, doc, error, capacity, links, linksTruncated } of acquired) {
                            const index = responses.length;
                            if (!doc) {
                                responses.push({ index, url: entry.url, depth: entry.depth, status: combined.aborted ? "cancelled" : capacity ? "not_retained" : "failed", ...(capacity ? { reason: "storage_limit" } : {}), error });
                                continue;
                            }
                            if (!store.has(String(doc.document_id))) {
                                responses.push({ index, depth: entry.depth, status: "read", ...doc, links_unavailable: "snapshot_expired" });
                                continue;
                            }
                            const source = store.links(String(doc.document_id));
                            const final = new URL(source.url ?? entry.url);
                            final.hash = "";
                            attempted.add(final.href);
                            if (entry.depth === 0)
                                origin = final.origin;
                            const outside = input.same_origin !== false && final.origin !== origin;
                            responses.push({ index, depth: entry.depth, status: outside ? "redirected_outside_scope" : "read", ...doc });
                            if (outside)
                                continue;
                            frontierLimited ||= linksTruncated ?? false;
                            const pending = new Map(queue.filter(link => !attempted.has(link.url)).map(link => [link.url, link]));
                            for (const link of links ?? source.links) {
                                // API/catalog declarations are discoverable, never implicit crawl targets.
                                if (link.kind === "declared")
                                    continue;
                                const target = new URL(link.url);
                                target.hash = "";
                                if (!eligible(target, final, entry.depth))
                                    continue;
                                const previous = pending.get(target.href), priority = input.focus ? score(target, link.text) : 0;
                                pending.set(target.href, {
                                    url: target.href,
                                    depth: Math.min(previous?.depth ?? maxDepth, entry.depth + 1),
                                    score: Math.max(previous?.score ?? 0, priority),
                                });
                            }
                            const ranked = [...pending.values()];
                            if (input.focus)
                                ranked.sort((a, b) => b.score - a.score || a.depth - b.depth);
                            const capacityLeft = Math.max(0, 200 - attempted.size);
                            frontierLimited ||= ranked.length > capacityLeft;
                            queue.splice(0, queue.length, ...ranked.slice(0, capacityLeft));
                        }
                    }
                    signal?.throwIfAborted();
                    return result(batchDetails(store, responses, { mode: "crawl", attempted_pages: responses.length, remaining_frontier: queue.length, stopped_reason: deadline.aborted ? "deadline" : storageLimited ? "storage_limit" : queue.length ? "page_limit" : depthLimited ? "depth_limit" : "frontier_exhausted", frontier_truncated: frontierLimited, completeness: "not_established" }, budget));
                }
                finally {
                    activeBatch = false;
                }
            }
            if (input.mode !== "read" || !input.urls || input.url || input.document_id || input.same_origin !== undefined || input.offset !== undefined || input.limit !== undefined || input.max_pages !== undefined || input.max_depth !== undefined || input.path_prefix !== undefined)
                throw new Error("Read mode requires urls; discovery/crawl fields do not apply");
            if (input.urls.length < 1 || input.urls.length > 8 || new Set(input.urls).size !== input.urls.length)
                throw new Error("Select 1 to 8 unique URLs");
            for (const url of input.urls) {
                if (url.length > 4096)
                    throw new Error("URL exceeds 4096 characters");
                assertPublicUrlShape(new URL(url));
            }
            if (activeBatch)
                throw new Error("batch_busy: one selected batch is already active");
            activeBatch = true;
            const deadline = AbortSignal.timeout(120_000);
            const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
            const responses = new Array(input.urls.length);
            let next = 0, storageLimited = false;
            try {
                const lane = async () => {
                    while (next < input.urls.length && !storageLimited) {
                        const index = next++;
                        try {
                            combined.throwIfAborted();
                            const document = await read({ url: input.urls[index], focus: input.focus, max_chars: Math.max(500, Math.floor((budget - 3000) / input.urls.length / 2)) }, combined);
                            responses[index] = { index, url: input.urls[index], status: "read", ...document };
                        }
                        catch (error) {
                            const capacity = error instanceof DocumentStorageLimitError;
                            storageLimited ||= capacity;
                            responses[index] = { index, url: input.urls[index], status: combined.aborted ? "cancelled" : capacity ? "not_retained" : "failed", ...(capacity ? { reason: "storage_limit" } : {}), error: (error instanceof Error ? error.message : String(error)).slice(0, 400) };
                        }
                    }
                };
                await Promise.all([lane(), lane()]);
                signal?.throwIfAborted();
                for (let index = next; index < input.urls.length; index++)
                    responses[index] = { index, url: input.urls[index], status: "not_attempted", reason: "storage_limit" };
                return result(batchDetails(store, responses, { mode: "read", deadline_reached: deadline.aborted, ...(storageLimited ? { stopped_reason: "storage_limit" } : {}) }, budget));
            }
            finally {
                activeBatch = false;
            }
        }, { fullHtml: input.mode === "crawl" }),
    });
}

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { load } from "cheerio";
import { terms } from "./relevance.js";
import { escapeRegExp } from "./document-focus.js";
import { declaredLinks, hasDeclaredRelation } from "./declared-links.js";
import { pageMetadata } from "./page-metadata.js";
import { parseSitemap, mergeSitemapLink } from "./sitemaps.js";
import { discoverMedia } from "./media.js";
import { presentReadMetadata } from "./read-presentation.js";
import { rankFocusPassages, focusHitOffset } from "./document-focus.js";
export class DocumentStorageLimitError extends Error {
    constructor(reason) { super(`storage_limit: ${reason}`); }
}
/** Budget the serialized link array, including separators and duplicate metadata updates. */
class RetainedLinks {
    links = [];
    truncated = false;
    size = 2;
    // Remember rejected URLs too: a later duplicate must not replace the first observation.
    seen = new Map();
    has(url) { return this.seen.has(url); }
    add(link, supplyDeclaredLabel = false) {
        const prior = this.seen.get(link.url);
        if (prior) {
            const merged = mergeSitemapLink(prior, link);
            const extra = JSON.stringify(merged).length - JSON.stringify(prior).length;
            if (this.size + extra <= 60_000) {
                Object.assign(prior, merged);
                this.size += extra;
            }
            else
                this.truncated = true;
            if (supplyDeclaredLabel && prior.kind === "declared" && !prior.text) {
                const extra = JSON.stringify(link.text).length - 2;
                if (this.size + extra <= 60_000) {
                    prior.text = link.text;
                    this.size += extra;
                }
            }
            return;
        }
        if (this.seen.has(link.url))
            return;
        const bounded = { ...link, text: link.text.slice(0, 300) };
        const cost = JSON.stringify(bounded).length + (this.links.length ? 1 : 0);
        if (this.links.length >= 500 || this.size + cost > 60_000) {
            this.truncated = true;
            this.seen.set(link.url, undefined);
            return;
        }
        this.seen.set(link.url, bounded);
        this.links.push(bounded);
        this.size += cost;
    }
}
/** Parse only already-acquired markup: no helper is allowed to fetch a URL. */
export function prepareHtml(html, finalUrl, linkHeader, captureMetadata = false, crawl) {
    const $ = load(html);
    $("style,template,noscript").remove();
    const declared = declaredLinks($, linkHeader, finalUrl);
    const retained = new RetainedLinks();
    for (const link of declared.links)
        retained.add(link);
    const crawlSource = crawl ? new URL(finalUrl) : undefined;
    if (crawlSource)
        crawlSource.hash = "";
    const crawlLinks = new Map();
    const declaredTargets = crawl ? new Set(declared.links.map(link => { const url = new URL(link.url); url.hash = ""; return url.href; })) : undefined;
    const capture = (link, label) => {
        if (!crawl || !crawlSource)
            return;
        const target = new URL(link.url);
        target.hash = "";
        if (declaredTargets?.has(target.href) || !crawl.eligible(target, crawlSource))
            return;
        const text = label().slice(0, 300);
        const score = crawl.score(target, text);
        const previous = crawlLinks.get(target.href);
        if (!previous || score > previous.score)
            crawlLinks.set(target.href, { link: { ...link, url: target.href, text }, score });
    };
    const resolve = (href, base = finalUrl) => {
        try {
            const url = new URL(href, base);
            if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.href.length > 4096)
                return;
            return url.href;
        }
        catch {
            return;
        }
    };
    const htmlBase = resolve($("base[href]").first().attr("href") ?? finalUrl) ?? finalUrl;
    const metadata = captureMetadata ? pageMetadata($, finalUrl, htmlBase) : undefined;
    const media = captureMetadata ? discoverMedia($, htmlBase) : undefined;
    $("script,svg").remove();
    const headings = "h1,h2,h3,h4,h5,h6";
    const sectionHeadings = new WeakMap();
    const genericLabel = /^(?:read more|learn more|more|details|click here|view|open|continue)?[. …›»]*$/iu;
    $("a[href],link[rel~='sitemap'][href]").each((_index, element) => {
        const node = $(element);
        const url = resolve(node.attr("href") ?? "", htmlBase);
        if (!url)
            return;
        const label = node.text().replace(/\s+/g, " ").trim();
        const title = label.slice(0, 300);
        const kind = element.tagName === "link" ? "sitemap" : "link";
        // Overflow declarations must not re-enter discovery as ordinary crawlable links.
        const declaredRelation = hasDeclaredRelation(node.attr("rel"));
        const link = { url, text: title, kind };
        if (retained.has(url) || !declaredRelation)
            retained.add(link, true);
        if (crawl && !declaredRelation)
            capture(link, () => {
                if (!genericLabel.test(title))
                    return title;
                const accessible = (node.attr("aria-label") ?? node.find("img[alt]").first().attr("alt") ?? "").replace(/\s+/g, " ").trim();
                if (accessible && !genericLabel.test(accessible))
                    return accessible;
                const section = node.closest("section,article,li");
                const container = section[0];
                if (!container)
                    return title;
                let heading = sectionHeadings.get(container);
                if (heading === undefined) {
                    heading = section.children(headings).first().text().replace(/\s+/g, " ").trim().slice(0, 300);
                    sectionHeadings.set(container, heading);
                }
                return heading || title;
            });
        // Keep self-anchors as headings, and let the existing code reducer own code.
        if (kind === "link" && label && !node.closest("pre,code,h1,h2,h3,h4,h5,h6,nav").length && !node.find("pre,table,p,div,h1,h2,h3,h4,h5,h6").length) {
            node.replaceWith($("<span>").text(`[${label.replace(/([\\[\]])/g, "\\$1")}](${url.replace(/[()]/g, (c) => c === "(" ? "%28" : "%29")})`));
        }
    });
    // Sitemap references are discovered, never followed implicitly.
    const sitemap = parseSitemap(html, finalUrl);
    for (const link of sitemap?.links ?? []) {
        retained.add(link, true);
        capture(link, () => link.text);
    }
    if (!sitemap)
        $("urlset > url > loc, sitemapindex > sitemap > loc").each((_index, element) => {
            const url = resolve($(element).text().trim());
            if (url) {
                const link = { url, text: "", kind: $(element).parent().is("sitemap") ? "sitemap" : "link" };
                retained.add(link, true);
                capture(link, () => "");
            }
        });
    if (crawl) {
        const selected = new RetainedLinks();
        for (const { link } of [...crawlLinks.values()].sort((a, b) => b.score - a.score)) {
            selected.add(link);
            if (selected.links.length === 500)
                break;
        }
        crawl.receive(selected.links, selected.links.length < crawlLinks.size || Boolean(sitemap?.truncated));
    }
    // A table is one atomic Markdown block. Never turn columns into unrelated prose.
    $("table").each((_index, element) => {
        const table = $(element);
        if (table.closest("pre").length)
            return;
        const preformatted = table.find("pre").length > 0 || table.find("code").toArray().some((code) => $(code).text().includes("\n"));
        const rows = [];
        table.find("tr").each((_i, row) => {
            const cells = $(row).children("th,td").map((_j, cell) => {
                const text = $(cell).text();
                return preformatted ? text : text.replace(/\s+/g, " ").trim().replace(/\|/g, "\\|");
            }).get();
            if (cells.length)
                rows.push(`| ${cells.join(" | ")} |`);
        });
        const caption = table.children("caption").text().replace(/\s+/g, " ").trim();
        if (rows.length)
            table.replaceWith($(preformatted ? "<pre>" : "<p>").text(`\n${caption ? `${caption}\n` : ""}${rows.join("\n")}\n`));
    });
    return { html: $.html(), links: retained.links, linksTruncated: declared.linksTruncated || retained.truncated || Boolean(sitemap?.truncated), baseUrl: htmlBase, ...(metadata ? { pageMetadata: metadata } : {}), ...(media ? { media } : {}) };
}
/** Source offsets always index the immutable UTF-16 text, not output decoration. */
function units(text) {
    const out = [];
    let start = 0;
    let fence;
    let atomic = false;
    let heading;
    let level;
    const flush = (end) => {
        if (end > start) {
            if (out.length >= 20_000)
                throw new Error("document_structure_limit: more than 20000 text blocks");
            out.push({ start, end, atomic, ...(heading ? { heading } : {}), ...(level ? { level } : {}) });
        }
        start = end;
        atomic = false;
        level = undefined;
    };
    for (const match of text.matchAll(/[^\n]*(?:\n|$)/g)) {
        const line = match[0];
        if (!line)
            continue;
        const offset = match.index;
        const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
        if (fence) {
            if (marker?.[0] === fence.marker && marker.length >= fence.length && /^\s{0,3}(?:`+|~+)\s*$/.test(line)) {
                fence = undefined;
                flush(offset + line.length);
            }
            continue;
        }
        if (marker) {
            flush(offset);
            atomic = true;
            fence = { marker: marker[0], length: marker.length };
            continue;
        }
        const title = /^(#{1,6}) (.+)/.exec(line);
        if (title) {
            flush(offset);
            heading = title[2].trim();
            level = title[1].length;
        }
        // An immediately preceding caption belongs to the table's atomic unit.
        if (/^\s*\|/.test(line)) {
            if (!atomic) {
                const captionStart = text.lastIndexOf("\n", offset - 2) + 1;
                if (captionStart > start)
                    flush(captionStart);
            }
            atomic = true;
        }
        else if (atomic)
            flush(offset);
        if (!line.trim())
            flush(offset + line.length);
    }
    flush(text.length);
    return out;
}
function merge(ranges) {
    const out = [];
    for (const range of ranges.sort((a, b) => a.start - b.start)) {
        const last = out.at(-1);
        if (last && range.start <= last.end)
            last.end = Math.max(last.end, range.end);
        else
            out.push({ ...range });
    }
    return out;
}
const sentences = new Intl.Segmenter("en", { granularity: "sentence" });
/** Window a genuinely oversized prose unit around a lexical hit, without ranking sentences. */
function focusWindow(doc, unit, query, budget) {
    if (unit.atomic || unit.end - unit.start <= budget)
        return unit;
    const body = doc.text.slice(unit.start, unit.end);
    const anchor = unit.start + (focusHitOffset(body, query) ?? 0);
    const base = Math.max(unit.start, anchor - budget);
    const context = doc.text.slice(base, Math.min(unit.end, anchor + budget));
    for (const sentence of sentences.segment(context)) {
        const start = base + sentence.index, end = start + sentence.segment.length;
        if (start <= anchor && end > anchor && end - start <= budget)
            return { start, end, heading: unit.heading };
    }
    // A single sentence can itself exceed the budget. Still return the hit and
    // make progress; its exact surrounding source remains available by offsets.
    const start = Math.max(unit.start, anchor - Math.floor(budget / 4));
    return { start, end: Math.min(unit.end, start + budget), heading: unit.heading };
}
/** Deterministic ranked schedule; subtract context already owned by an earlier passage. */
function focusRanges(doc, selected, query, budget) {
    const primary = [], remaining = [];
    for (const hit of selected) {
        const unit = doc.units[hit.index];
        const core = focusWindow(doc, unit, query, budget);
        // Context may use the remaining budget, but can never displace the hit.
        const allowance = Math.floor(Math.max(0, budget - (core.end - core.start)) / 2);
        const previous = doc.units[hit.index - 1], next = doc.units[hit.index + 1];
        const start = core.start === unit.start && previous && (!previous.atomic || previous.end - previous.start <= allowance)
            ? Math.max(previous.start, core.start - allowance) : core.start;
        const end = core.end === unit.end && next && !next.level && (!next.atomic || next.end - next.start <= allowance)
            ? Math.min(next.end, core.end + allowance) : core.end;
        primary.push({ start, end, heading: unit.heading });
        if (core.start > unit.start)
            remaining.push({ start: unit.start, end: core.start, heading: unit.heading });
        if (core.end < unit.end)
            remaining.push({ start: core.end, end: unit.end, heading: unit.heading });
    }
    const schedule = [];
    let covered = [];
    for (const range of [...primary, ...remaining]) {
        let start = range.start;
        for (const prior of covered) {
            if (prior.end <= start)
                continue;
            if (prior.start >= range.end)
                break;
            if (prior.start > start)
                schedule.push({ ...range, start, end: prior.start });
            start = Math.max(start, prior.end);
        }
        if (start < range.end)
            schedule.push({ ...range, start });
        covered = merge([...covered, range]);
    }
    return schedule;
}
function proseEnd(text, start, end) {
    let boundary = start;
    // Look past the proposed cut so an artificial string end isn't mistaken
    // for a sentence boundary. Long sentences fall back to the exact char cut.
    for (const sentence of sentences.segment(text.slice(start, end + 64))) {
        const next = start + sentence.index + sentence.segment.length;
        if (next > end)
            break;
        boundary = next;
    }
    return boundary > start ? boundary : end;
}
export function validateReadSelection(input) {
    const selectors = [input.find, input.focus, input.find_text].filter((value) => value !== undefined);
    if (selectors.length > 1)
        throw new Error("Choose find, focus or find_text, not more than one");
    if (selectors.length && (input.offset !== undefined || input.end_offset !== undefined))
        throw new Error("Use offsets separately from find/focus/find_text");
    if (input.find_text !== undefined && (typeof input.find_text !== "string" || !input.find_text.length || input.find_text.length > 500))
        throw new Error("find_text must contain 1 to 500 characters");
    if (input.case_sensitive !== undefined && (input.find_text === undefined || typeof input.case_sensitive !== "boolean"))
        throw new Error("case_sensitive requires find_text and must be a boolean");
    if (input.start_line !== undefined || input.end_line !== undefined) {
        if (!Number.isSafeInteger(input.start_line) || input.start_line < 1 || (input.end_line !== undefined && (!Number.isSafeInteger(input.end_line) || input.end_line < input.start_line)))
            throw new Error("Invalid one-based line range");
        if (selectors.length || input.offset !== undefined || input.end_offset !== undefined)
            throw new Error("Use lines separately from find/focus and offsets");
    }
    for (const key of ["find", "focus"]) {
        if (input[key] !== undefined && (typeof input[key] !== "string" || !input[key].length || input[key].length > 500))
            throw new Error(`${key} must contain 1 to 500 characters`);
    }
}
/** Only bounded selection fields belong in a cursor, never acquisition options. */
function selectionInput(input) {
    const { max_chars, offset, end_offset, find, focus, find_text, case_sensitive, start_line, end_line } = input;
    return { max_chars, offset, end_offset, find, focus, find_text, case_sensitive, start_line, end_line };
}
/** Literal matching uses original UTF-16 indices, including when case folding changes string length. */
function bodyMatches(doc, query, caseSensitive) {
    const pattern = new RegExp(escapeRegExp(query), caseSensitive ? "gu" : "giu");
    const at = (offset) => {
        let low = 0, high = doc.units.length;
        while (low < high) {
            const middle = (low + high) >>> 1;
            if (doc.units[middle].end <= offset)
                low = middle + 1;
            else
                high = middle;
        }
        return doc.units[low];
    };
    const ranges = [];
    let matches = 0;
    for (let match; (match = pattern.exec(doc.text));) {
        matches++;
        let start = Math.max(0, match.index - 160), end = Math.min(doc.text.length, match.index + match[0].length + 160);
        const first = at(start), last = at(end - 1);
        if (first?.atomic)
            start = first.start;
        if (last?.atomic)
            end = last.end;
        const prior = ranges.at(-1);
        if (prior && start <= prior.end)
            prior.end = Math.max(prior.end, end);
        else
            ranges.push({ start, end, heading: at(match.index)?.heading });
    }
    return { ranges, matches };
}
function select(doc, input) {
    const budget = input.max_chars ?? 40_000;
    if (!Number.isInteger(budget) || budget < 500 || budget > 200_000)
        throw new Error("max_chars must be between 500 and 200000");
    validateReadSelection(input);
    if (input.start_line !== undefined) {
        if (!doc.lineStarts)
            throw new Error("Line selection requires a literal file snapshot");
        const end = input.end_line ?? doc.lineStarts.length;
        if (input.start_line > doc.lineStarts.length || end > doc.lineStarts.length)
            throw new Error("Requested line outside file");
        return { ranges: [{ start: doc.lineStarts[input.start_line - 1], end: doc.lineStarts[end] ?? doc.text.length }], budget };
    }
    if (doc.format === "literal" && input.find)
        throw new Error("Use find_text or lines for literal files; heading search is unavailable");
    const start = input.offset ?? 0;
    const end = input.end_offset ?? doc.text.length;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start)
        throw new Error("Invalid source offset range");
    if (input.find_text !== undefined)
        return { ...bodyMatches(doc, input.find_text, input.case_sensitive ?? false), budget, find_text: input.find_text, case_sensitive: input.case_sensitive ?? false };
    if (input.find) {
        const normalize = (s) => s.replace(/[`#]/g, "").toLowerCase().trim();
        const headings = doc.units.filter((u) => u.level);
        const hits = headings.filter((u) => normalize(u.heading ?? "").includes(normalize(input.find)));
        const ranges = hits.map((u) => ({ start: u.start, end: headings.find((next) => next.start > u.start && next.level <= u.level)?.start ?? doc.text.length, heading: u.heading }));
        return { ranges: merge(ranges), budget, find: input.find, matches: hits.length };
    }
    if (input.focus) {
        if (!terms(input.focus).length)
            throw new Error("focus must contain a searchable word");
        // Short headings must not crowd their own evidence out of the score
        // threshold. Rank body units first; heading-only queries still navigate.
        const passages = doc.units.map((unit, index) => ({ index, text: doc.text.slice(unit.start, unit.end), heading: unit.heading }));
        const rank = (candidates) => rankFocusPassages(candidates, input.focus)
            .map((hit) => ({ ...hit, index: candidates[hit.index].index }));
        const body = passages.filter((passage) => {
            const text = passage.text.trim();
            return text && (!doc.units[passage.index].level || text.includes("\n"));
        });
        let scored = rank(body);
        if (!scored.length)
            scored = rank(passages);
        const threshold = (scored[0]?.score ?? 0) * 0.25;
        // Keep high-value atomic matches even below the relevance threshold.
        // Unlike Hound's blank-line splitter, our units retain whole code/tables.
        const selected = scored.filter((hit) => hit.score >= threshold || doc.units[hit.index].atomic).slice(0, 100);
        return { ranges: focusRanges(doc, selected, input.focus, budget), budget, focus: input.focus, matches: scored.length, selectedMatches: selected.length };
    }
    const first = doc.units.find((u) => u.atomic && u.start < start && u.end > start);
    const last = doc.units.find((u) => u.atomic && u.start < end && u.end > end);
    return { ranges: [{ start: first?.start ?? Math.min(start, doc.text.length), end: last?.end ?? Math.min(end, doc.text.length) }], budget };
}
export class DocumentStore {
    limits;
    documents = new Map();
    secret = randomBytes(32);
    retention = new AsyncLocalStorage();
    crawlSelection = new AsyncLocalStorage();
    scopes = new Set();
    retainedBytes = 0;
    constructor(limits = { documents: 16, bytes: 32_000_000 }) {
        this.limits = limits;
        if (!Number.isSafeInteger(limits.documents) || limits.documents < 1 || !Number.isSafeInteger(limits.bytes) || limits.bytes < 1)
            throw new Error("Invalid document store limits");
    }
    clear() {
        for (const scope of this.scopes)
            scope.closed = true;
        this.documents.clear();
        this.retainedBytes = 0;
    }
    /** All writers respect these temporary protections; failed calls discard their unpublished sources. */
    async withRetention(work, options = {}) {
        if (this.retention.getStore())
            return work();
        const scope = { ids: new Set(), closed: false, fullHtml: options.fullHtml ?? false };
        this.scopes.add(scope);
        try {
            return await this.retention.run(scope, work);
        }
        catch (error) {
            for (const id of scope.ids)
                this.remove(id);
            throw error;
        }
        finally {
            scope.closed = true;
            this.scopes.delete(scope);
        }
    }
    /** A crawl requests one HTML representation without bypassing structured source readers. */
    get prefersFullHtml() { return this.retention.getStore()?.fullHtml ?? false; }
    get crawlLinks() { return this.crawlSelection.getStore(); }
    withCrawlLinks(selection, read) {
        return this.crawlSelection.run(selection, read);
    }
    has(id) { return this.documents.has(id); }
    put(input) {
        const doc = this.prepare(input);
        this.commit([doc]);
        return doc.id;
    }
    /** Validate the initial view and admit a main/full pair together, before evicting anything. */
    acquire(input, viewInput, full, retryFullOnMiss = false) {
        const fullDoc = full ? this.prepare(full) : undefined;
        const doc = this.prepare(fullDoc ? { ...input, metadata: { ...input.metadata, full_document_id: fullDoc.id, completeness: "not_established" } } : input);
        const selection = selectionInput(viewInput), view = select(doc, selection);
        if (fullDoc && retryFullOnMiss && view.matches === 0) {
            const fullView = select(fullDoc, selection);
            if (fullView.matches) {
                const result = this.window(fullDoc, selection, fullView, 0, fullView.ranges[0]?.start ?? 0);
                this.commit([fullDoc]);
                return result;
            }
        }
        const result = this.window(doc, selection, view, 0, view.ranges[0]?.start ?? 0);
        this.commit(fullDoc ? [fullDoc, doc] : [doc]);
        if (fullDoc)
            result.full_document_available = true;
        return result;
    }
    prepare(input) {
        const copy = structuredClone(input);
        let priorEnd = 0;
        for (const record of copy.records ?? []) {
            if (!Number.isSafeInteger(record.start) || !Number.isSafeInteger(record.end) || record.start < priorEnd || record.end > copy.text.length || record.end <= record.start || record.quotes.some(q => q.start < record.start || q.end > record.end || q.end < q.start))
                throw new Error("Invalid source record spans");
            priorEnd = record.end;
        }
        if (copy.links) {
            const retained = new RetainedLinks();
            for (const link of copy.links)
                retained.add(link);
            copy.links = retained.links;
            if (retained.truncated)
                copy.linksTruncated = true;
        }
        const literalUnits = [];
        const lineStarts = copy.format === "literal" ? (copy.text ? [0] : []) : undefined;
        if (lineStarts) {
            for (const match of copy.text.matchAll(/\n/g))
                if (match.index + 1 < copy.text.length)
                    lineStarts.push(match.index + 1);
            for (let start = 0; start < copy.text.length;) {
                if (literalUnits.length >= 20_000)
                    throw new Error("document_structure_limit: more than 20000 text blocks");
                const newline = copy.text.indexOf("\n", start + 2000);
                const end = newline < 0 ? copy.text.length : newline + 1;
                literalUnits.push({ start, end, atomic: false });
                start = end;
            }
        }
        const doc = { ...copy, id: randomUUID(), acquiredAt: new Date().toISOString(), units: lineStarts ? literalUnits : units(copy.text), ...(lineStarts ? { lineStarts } : {}) };
        return { ...doc, bytes: 2 * JSON.stringify(doc).length };
    }
    remove(id) {
        const doc = this.documents.get(id);
        if (doc) {
            this.retainedBytes -= doc.bytes;
            this.documents.delete(id);
        }
    }
    commit(incoming) {
        const scope = this.retention.getStore();
        if (scope?.closed)
            throw new Error("document retention scope is closed");
        let count = this.documents.size + incoming.length;
        let bytes = this.retainedBytes + incoming.reduce((sum, doc) => sum + doc.bytes, 0);
        const victims = [];
        for (const [id, doc] of this.documents) {
            if (count <= this.limits.documents && bytes <= this.limits.bytes)
                break;
            if ([...this.scopes].some((active) => active.ids.has(id)))
                continue;
            victims.push(id);
            count--;
            bytes -= doc.bytes;
        }
        if (count > this.limits.documents || bytes > this.limits.bytes)
            throw new DocumentStorageLimitError("acquisition exceeds available snapshot capacity");
        for (const id of victims)
            this.remove(id);
        for (const doc of incoming) {
            this.documents.set(doc.id, doc);
            this.retainedBytes += doc.bytes;
            scope?.ids.add(doc.id);
        }
    }
    get(id) {
        const doc = this.documents.get(id);
        if (!doc)
            throw new Error("document_expired: acquire the URL again; this snapshot is unavailable");
        return doc;
    }
    links(id) {
        const doc = this.get(id);
        const url = doc.metadata.final_url ?? doc.metadata.url;
        return { ...(typeof url === "string" ? { url } : {}), links: structuredClone(doc.links ?? []), truncated: doc.linksTruncated ?? false };
    }
    metadata(id) {
        const doc = this.get(id);
        return { ...structuredClone(doc.metadata), document_id: doc.id, acquired_at: doc.acquiredAt, total_chars: doc.text.length,
            ...(doc.metadata.full_document_id ? { full_document_available: this.has(String(doc.metadata.full_document_id)) } : {}) };
    }
    read(id, input = {}) {
        const doc = this.get(id);
        const selection = selectionInput(input), view = select(doc, selection);
        return this.window(doc, selection, view, 0, view.ranges[0]?.start ?? 0);
    }
    resume(cursor, repeated = {}) {
        if (cursor.length > 8192)
            throw new Error("invalid_cursor");
        const [body, signature, extra] = cursor.split(".");
        const expected = createHmac("sha256", this.secret).update(body ?? "").digest("base64url");
        if (!body || !signature || extra !== undefined || signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected)))
            throw new Error("invalid_cursor");
        const [id, selection, range, offset] = JSON.parse(Buffer.from(body, "base64url").toString());
        const doc = this.get(id);
        const view = select(doc, selection);
        if ((repeated.document_id !== undefined && repeated.document_id !== id) ||
            (repeated.max_chars !== undefined && repeated.max_chars !== view.budget)) {
            throw new Error("Supply cursor alone. The repeated document_id or max_chars conflicts with the saved read.");
        }
        return this.window(doc, selection, view, range, offset);
    }
    window(doc, selection, view, index, offset) {
        const continuation = index > 0 || offset !== (view.ranges[0]?.start ?? 0);
        const spans = [];
        const omitted = [];
        let text = "";
        while (index < view.ranges.length) {
            const range = view.ranges[index];
            const start = Math.max(range.start, offset);
            if (start >= range.end) {
                index++;
                offset = view.ranges[index]?.start ?? doc.text.length;
                continue;
            }
            // Selection expands atomic boundaries; signed continuations only record
            // boundaries produced below, so the start needs no second adjustment.
            const separator = text ? "\n\n[…]\n\n" : "";
            const remaining = view.budget - text.length - separator.length;
            if (remaining <= 0)
                break;
            let end = Math.min(range.end, start + remaining);
            let sentenceCut = false;
            // A short selected passage should move intact to the next page.
            if ((view.find_text || view.focus) && text.trim() && range.end - start <= view.budget && end < range.end)
                break;
            const cut = doc.units.find((u) => u.atomic && u.start < end && u.end > end);
            if (cut)
                end = cut.start;
            else if (!doc.format && end < range.end) {
                const unit = doc.units.find((u) => !u.atomic && u.start < end && u.end >= end);
                if (unit) {
                    const boundary = proseEnd(doc.text, Math.max(start, unit.start), end);
                    sentenceCut = boundary < end;
                    end = boundary;
                }
            }
            if (end <= start) {
                // Whitespace also spends the page budget. Retry an atomic span on
                // a fresh page before deciding that the span itself is oversized.
                if (text.length)
                    break;
                const block = cut;
                omitted.push({ start: block.start, end: block.end, reason: "atomic_span_exceeds_budget", required_chars: block.end - block.start });
                offset = block.end;
            }
            else {
                const outputStart = text.length + separator.length;
                text += separator + doc.text.slice(start, end);
                spans.push({ start, end, ...(range.heading ? { heading: range.heading } : {}), output_start: outputStart, output_end: text.length });
                offset = end;
            }
            if (offset >= range.end) {
                index++;
                offset = view.ranges[index]?.start ?? doc.text.length;
            }
            else if (sentenceCut || text.length >= view.budget)
                break;
            if (omitted.length >= 32)
                break;
        }
        const truncated = index < view.ranges.length;
        if (view.focus) {
            // Ranking owns allocation, source order owns the readable page. Cursor
            // progress stays in the ranked schedule, independent of this decoration.
            const ordered = merge(spans);
            spans.length = 0;
            text = "";
            for (const span of ordered) {
                if (text)
                    text += "\n\n[…]\n\n";
                const output_start = text.length;
                text += doc.text.slice(span.start, span.end);
                spans.push({ ...span, output_start, output_end: text.length });
            }
        }
        let cursor;
        if (truncated) {
            const body = Buffer.from(JSON.stringify([doc.id, selection, index, offset])).toString("base64url");
            cursor = `${body}.${createHmac("sha256", this.secret).update(body).digest("base64url")}`;
        }
        const lineAt = (offset) => {
            let low = 0, high = doc.lineStarts.length;
            while (low < high) {
                const mid = (low + high) >>> 1;
                if (doc.lineStarts[mid] <= offset)
                    low = mid + 1;
                else
                    high = mid;
            }
            return low;
        };
        const attribution = doc.records?.flatMap(record => {
            const fragments = spans.flatMap(span => {
                const start = Math.max(record.start, span.start), end = Math.min(record.end, span.end);
                if (start >= end)
                    return [];
                return [{ start, end, output_start: span.output_start + start - span.start, output_end: span.output_start + end - span.start,
                        quoted_spans: record.quotes.flatMap(q => { const a = Math.max(q.start, start), b = Math.min(q.end, end); return a < b ? [{ start: a, end: b, output_start: span.output_start + a - span.start, output_end: span.output_start + b - span.start }] : []; }) }];
            });
            if (!fragments.length)
                return [];
            const { start: _start, end: _end, quotes: _quotes, heading: _heading, ...identity } = record;
            return [{ ...identity, spans: fragments }];
        });
        return {
            ...presentReadMetadata(doc.metadata, continuation), document_id: doc.id, acquired_at: doc.acquiredAt,
            ...(doc.metadata.target_id ? { target_selected: attribution?.some(record => record.role === "target") ?? false } : {}),
            ...(attribution ? { attribution } : {}),
            ...(doc.metadata.full_document_id ? { full_document_available: this.has(String(doc.metadata.full_document_id)) } : {}),
            total_chars: doc.text.length, offset: spans[0]?.start ?? offset, chars: text.length,
            ...(truncated && !view.find && !view.find_text && !view.focus && !omitted.length
                ? { remaining_chars: view.ranges[index].end - offset } : {}),
            text, spans,
            ...(doc.lineStarts ? { format: "literal", total_lines: doc.lineStarts.length, line_spans: spans.map((span) => ({ start_line: lineAt(span.start), end_line: lineAt(span.end - 1), source_start: span.start, source_end: span.end, output_start: span.output_start, output_end: span.output_end })) } : {}),
            truncated, ...(cursor ? { next_cursor: cursor, ...(!view.find && !view.focus && !view.find_text ? { next_offset: offset } : {}) } : {}),
            ...(view.find ? { find: view.find, matches: view.matches } : {}),
            ...(view.find_text ? { find_text: view.find_text, case_sensitive: view.case_sensitive, matches: view.matches, selection: "literal_context", completeness: "not_established" } : {}),
            ...(view.focus ? { focus: view.focus, matches: view.matches, selected_matches: view.selectedMatches, selection_limit: 100, selection_truncated: view.selectedMatches < view.matches, selection: "lexical_excerpts", completeness: "not_established" } : {}),
            ...(omitted.length ? { omitted_spans: omitted } : {}),
            link_count: doc.links?.length ?? 0, ...(doc.linksTruncated ? { links_truncated: true } : {}),
        };
    }
}

import { defineTool } from "@earendil-works/pi-coding-agent";
import { fetchProvider, fetchPublic } from "./provider-http.js";
import { createHash } from "node:crypto";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { load } from "cheerio";
import { Type } from "typebox";
import { DocumentStore, DocumentStorageLimitError, prepareHtml, validateReadSelection } from "./documents.js";
import { declaredLinks } from "./declared-links.js";
import { MAX_PDF_BYTES, MAX_PDF_IMAGE_PAGES } from "./document-worker.js";
import { usageLogFor } from "./usage-log.js";
import { assertPublicUrlShape, assertPublicProviderUrl, disposePublicResponse, wasNeverSent } from "./public-web.js";
import { htmlObstacle, mainContent } from "./html-content.js";
import { createGitHubReader } from "./github-read.js";
import { GitHubSourceError } from "./github-files.js";
import { parseSitemap, sitemapText } from "./sitemaps.js";
import { Acquisition } from "./acquisition.js";
import { providerDateEvidence } from "./date-evidence.js";
import { recordDocument, sourceContext } from "./source-records.js";
import { searchReddit, readReddit, redditRef, redditIdentity } from "./reddit-source.js";
import { searchX, readX, xPostId } from "./x-source.js";
import { hnItemId, hnTargetId, searchHN, readHN } from "./hn-source.js";
import { DOCUMENT_ANCHOR, readRetainedDocument } from "./document-tools.js";
/**
 * Zero or more HTML tag attributes, safe against a literal > or < inside a
 * quoted value. A naive [^>]* here truncates at that inner >, leaking the
 * remainder of the tag as text — reproduced on discuss.python.org, whose
 * stylesheet links carry media="(width >= 40rem)" and turned the entire page
 * into 0.1% garbage. Used everywhere a tag's attribute soup is consumed.
 */
const ATTRS = `(?:[^>"']|"[^"]*"|'[^']*')*`;
const CLOSED = { additionalProperties: false };
const DEFAULT_SEARCH_LIMIT = 8;
const MAX_SEARCH_LIMIT = 25;
const DEFAULT_READ_CHARS = 40_000;
/**
 * Below this, extraction yield is reported as sparse. Measured against 44
 * real pages across 19 site archetypes: two known JS-shell pages (Discourse,
 * Reddit) reduced to 6 and 25 characters; every legitimate page in the
 * sample, including the thinnest real marketing shell, cleared 2,048. No
 * signal separated them by ratio to raw size — a 1.3MB Elasticsearch guide
 * and a 590KB marketing page both reduce to under 1% of their raw bytes and
 * are fully legitimate — only the absolute floor did.
 */
const SPARSE_READ_CHARS = 500;
const MAX_READ_CHARS = 200_000;
const MAX_RESPONSE_BYTES = 4_000_000;
const MAX_PROVIDER_FAILURE_BYTES = 4_096;
const REQUEST_TIMEOUT_MS = 20_000;
const REDDIT_PUBLIC_WARNING = "reddit_initial_surface";
const USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36";
const SEARCH_PARAMETERS = Type.Object({
    query: Type.Optional(Type.String({ minLength: 1, maxLength: 2000 })),
    queries: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 2000 }), { minItems: 1, maxItems: 3, uniqueItems: true, description: "Up to three distinct variants, strongest standalone query first. Supply query or queries, not both." })),
    discussions: Type.Optional(Type.Object({
        platform: Type.Enum(["reddit", "hn", "x"], { type: "string", description: "Search this discussion site instead of the open web." }),
        type: Type.Optional(Type.Enum(["posts", "comments", "stories"], { type: "string", description: "reddit: posts (default) or comments. hn: stories (default) or comments. x: not used." })),
        subreddit: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9_]{1,32}$", description: "reddit only: restrict to one subreddit." })),
        pages: Type.Optional(Type.Integer({ minimum: 1, maximum: 3, description: "Result pages per query, default 1." })),
    }, CLOSED)),
    include_domains: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 253 }), { maxItems: 10, uniqueItems: true })),
    exclude_domains: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 253 }), { maxItems: 10, uniqueItems: true })),
    freshness: Type.Optional(Type.Enum(["day", "week", "month", "year"], { type: "string", description: "Prefer this period; dates are unverified." })),
    snippet_chars: Type.Optional(Type.Integer({ minimum: 100, maximum: 4000, description: "Snippet text per URL; default 400." })),
    max_chars: Type.Optional(Type.Integer({ minimum: 2000, maximum: 40000, description: "Result size budget; default 12000." })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_SEARCH_LIMIT, description: "Maximum unique URLs, default 8." })),
}, CLOSED);
const READ_PARAMETERS = Type.Object({
    url: Type.Optional(Type.String({ minLength: 1, description: "New public acquisition; freshness unverified. document_id/cursor reuse snapshots." })),
    source_id: Type.Optional(Type.String({ pattern: "^src_[a-f0-9]{64}$", description: "Retained source without acquisition, using its anchor or PDF pages; distinct from session document_id." })),
    anchor: Type.Optional(DOCUMENT_ANCHOR),
    text_method: Type.Optional(Type.Enum(["text", "ocr"], { type: "string", description: "Retained pages only: prepared text or OCR. Default prefers nonempty text, then OCR; anchors select exact revisions." })),
    context: Type.Optional(Type.Enum(["passage", "page"], { type: "string", description: "Retained anchor: passage context or page start; bounded output returns next_anchor." })),
    document_id: Type.Optional(Type.String({ minLength: 1 })),
    cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 8192, description: "Copy next_cursor and supply alone; preserves snapshot and selection." })),
    metadata: Type.Optional(Type.Literal("full", { description: "Metadata only, including compacted outlines/figures; no acquisition. Combine only with document_id or source_id. Capture/retention limits apply." })),
    focus: Type.Optional(Type.String({ minLength: 1, maxLength: 500, description: "Rank up to 100 lexical passages with context, strongest first; each output page is in source order. Expand source spans on the same document_id to check omitted qualifications." })),
    find_text: Type.Optional(Type.String({ minLength: 1, maxLength: 500, description: "Literal body matches with context and total non-overlapping count; case-insensitive by default. Excludes find, focus and offsets. Continue with next_cursor." })),
    case_sensitive: Type.Optional(Type.Boolean({ description: "Exact case for find_text; default false." })),
    end_offset: Type.Optional(Type.Integer({ minimum: 0, description: "Exclusive UTF-16 source end for document_id span expansion." })),
    start_line: Type.Optional(Type.Integer({ minimum: 1, description: "One-based literal GitHub file line; combine only with end_line/max_chars, not text/offset selectors." })),
    end_line: Type.Optional(Type.Integer({ minimum: 1, description: "Inclusive; requires start_line. Defaults to last file line." })),
    pages: Type.Optional(Type.Array(Type.Integer({ minimum: 1, maximum: 10000 }), { minItems: 1, maxItems: 20, uniqueItems: true, description: "One-based PDF positions. Fresh default: first 20; retained: page 1, sharing the text budget. Fresh PDFs support up to 1000 pages; retained PDFs 10000." })),
    ocr: Type.Optional(Type.Literal("always", { description: "Force OCR even over native text. Fresh direct url plus explicit pages only; excludes content_mode/render=always. New snapshot: compare source_sha256 across reads. OCR text/layout may be wrong." })),
    include_images: Type.Optional(Type.Boolean({ description: "Attach images with text: fresh direct PDF url or retained source_id plus 1–3 explicit pages. Retained PDFs render saved bytes. Up to 3 MB total PNG; Pi may resize/filter. Text snapshots do not replay images." })),
    content_mode: Type.Optional(Type.Enum(["main", "full"], { type: "string", description: "Fresh acquisition only. Default main selects readable content and retains full_document_id; full skips main-content selection." })),
    max_chars: Type.Optional(Type.Integer({ minimum: 500, maximum: MAX_READ_CHARS, description: "Text budget excluding metadata; default 40000. omitted_spans reports oversized atomic code/table blocks." })),
    offset: Type.Optional(Type.Integer({
        minimum: 0,
        description: "UTF-16 snapshot offset; code/table boundaries may expand the range. Prefer next_cursor for stable continuation.",
    })),
    find: Type.Optional(Type.String({
        minLength: 1,
        description: "Heading substring filter, ignoring case, backticks and anchor marks.",
    })),
    render: Type.Optional(Type.Enum(["auto", "always"], {
        type: "string",
        description: "Default auto escalates sparse static markup; always diagnoses directly in Chromium.",
    })),
}, CLOSED);
const PAID_ORDER = ["exa", "tavily", "brave", "parallel", "diffbot", "brightdata"];
/** Every search or read backend this package can use. Nothing the model sees may name one; the guard test reads this list. */
export const SEARCH_BACKEND_NAMES = [...PAID_ORDER, "duckduckgo"];
function filterDomains(domains) {
    if (domains === undefined)
        return;
    if (domains.length > 10)
        throw new Error("Use at most 10 domains per filter");
    return [...new Set(domains.map((domain) => {
            if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(domain) || domain.includes(".."))
                throw new Error("Domain filters require hostnames, without schemes, paths or wildcards");
            return domain.toLowerCase();
        }))];
}
function domainMatches(host, domain) { return host === domain || host.endsWith(`.${domain}`); }
function permittedResult(url, filters) {
    try {
        if (url.length > 4096)
            return false;
        const parsed = new URL(url);
        if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password)
            return false;
        return (!filters.include_domains?.length || filters.include_domains.some((d) => domainMatches(parsed.hostname, d))) && !filters.exclude_domains?.some((d) => domainMatches(parsed.hostname, d));
    }
    catch {
        return false;
    }
}
function filteredQuery(query, filters) {
    return [query, filters.include_domains?.length ? `(${filters.include_domains.map((d) => `site:${d}`).join(" OR ")})` : "", ...(filters.exclude_domains ?? []).map((d) => `-site:${d}`)].filter(Boolean).join(" ");
}
function afterDate(freshness) {
    return new Date(Date.now() - ({ day: 1, week: 7, month: 30, year: 365 }[freshness]) * 86400000).toISOString();
}
const HTML_ENTITIES = new Map([
    ["amp", "&"],
    ["lt", "<"],
    ["gt", ">"],
    ["quot", '"'],
    ["apos", "'"],
    ["nbsp", " "],
]);
export function decodeEntities(value) {
    return value.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, entity) => {
        const known = HTML_ENTITIES.get(entity);
        if (known !== undefined)
            return known;
        if (!entity.startsWith("#"))
            return match;
        const hex = entity[1] === "x" || entity[1] === "X";
        const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
        // fromCodePoint throws on any value outside the Unicode range, which a
        // hostile or merely broken page can supply. Leave those undecoded.
        if (!Number.isInteger(code) || code < 0 || code > 0x10ffff)
            return match;
        return String.fromCodePoint(code);
    });
}
/**
 * Reduce an HTML document to readable text. This is a deliberate
 * dependency-free approximation: it removes non-rendered elements, keeps block
 * boundaries as newlines, and never attempts semantic article extraction.
 */
export function htmlToText(html) {
    return decodeEntities(html
        .replace(/<!--[\s\S]*?-->/g, " ")
        .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1>/gi, " ")
        .replace(/<\/(p|div|section|article|h[1-6]|blockquote|pre)>/gi, "\n\n")
        .replace(/<\/(li|tr)>/gi, "\n")
        .replace(/<(br|hr)\s*\/?>/gi, "\n")
        .replace(new RegExp(`<${ATTRS}>`, "g"), " "))
        .replace(/[ \t\f\v ]+/g, " ")
        .replace(/ *\n */g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}
/**
 * Elements that are chrome wherever they appear. `header`, `footer`, and
 * `aside` are deliberately absent: inside an article they hold the title, the
 * byline, and callout notes respectively, and stripping them deleted real
 * content. Measured, keeping them costs at most ~10% of the text, so the
 * blacklist stays narrow and `find` carries the burden of page size.
 */
const CHROME_TAGS = /<(nav|form|noscript|svg|button|select|dialog)\b[\s\S]*?<\/\1>/gi;
/**
 * Reduce a document to structured text: fenced code, markdown headings, and
 * list markers, with page chrome removed. Code is lifted out before any
 * whitespace handling and reinjected afterwards, because collapsing
 * indentation would leave a block that looks like code but is not the code.
 */
export function reduceDocument(html) {
    const code = [];
    // Use a BMP private-use marker absent from authored text. If every such
    // character is present, repeat the least frequent one more times than the
    // entire input contains; stripping tags cannot manufacture that sequence.
    const decoded = decodeEntities(html);
    let marker = "\ue000";
    if (decoded.includes(marker)) {
        const counts = new Map();
        for (const character of decoded)
            if (character >= "\ue000" && character <= "\uf8ff")
                counts.set(character, (counts.get(character) ?? 0) + 1);
        let least = Infinity;
        for (let point = 0xe000; point <= 0xf8ff; point++) {
            const character = String.fromCharCode(point), count = counts.get(character) ?? 0;
            if (count < least) {
                least = count;
                marker = character.repeat(count + 1);
            }
            if (!count)
                break;
        }
    }
    let s = html
        .replace(/<!--[\s\S]*?-->/g, " ")
        .replace(/<(script|style|template)\b[\s\S]*?<\/\1>/gi, " ");
    // Syntax highlighters increasingly render one line per block element — a
    // table row for line numbers, a div per command — rather than a flat text
    // node with literal newlines. Stripping tags without first turning those
    // boundaries into \n collapsed every line onto one: confirmed on
    // MongoDB's docs, whose <table><tr><td> per-line rendering merged six C
    // statements into one unrunnable line, and on Tailwind's terminal panels
    // (<div> per command).
    const CODE_BLOCK_BREAK = new RegExp(`<\\/(?:p|div|section|article|li|tr|h[1-6]|blockquote|pre)>` +
        `|<(?:br|hr)\\b${ATTRS}\\/?>` +
        // Shiki (VitePress, Astro, and other modern doc sites) wraps each
        // source line in <span class="line">, not a block element at all.
        // Confirmed on tailwindcss.com, where a terminal panel merged two
        // separate commands with zero characters between them. "line" must
        // be a standalone class token so "underline"/"headline" don't match.
        `|<span\\b${ATTRS}class="(?:[^"]*\\s)?line(?:\\s[^"]*)?"${ATTRS}>`, "gi");
    const lift = (inner) => {
        const withBreaks = inner
            .replace(CODE_BLOCK_BREAK, "\n")
            .replace(new RegExp(`<${ATTRS}>`, "g"), "")
            .replace(/\n{3,}/g, "\n\n");
        code.push(decodeEntities(withBreaks));
        return `\n\n${marker}${code.length - 1}${marker}\n\n`;
    };
    s = s.replace(new RegExp(`<pre\\b${ATTRS}>([\\s\\S]*?)<\\/pre>`, "gi"), (_match, inner) => lift(inner));
    // A <code> element carrying newlines is a block too; leaving it inline
    // would expose its comment lines to heading detection.
    s = s.replace(new RegExp(`<code\\b${ATTRS}>([\\s\\S]*?)<\\/code>`, "gi"), (match, inner) => (inner.includes("\n") ? lift(inner) : match));
    s = s.replace(CHROME_TAGS, " ");
    s = s.replace(new RegExp(`<(code|kbd|samp)\\b${ATTRS}>([\\s\\S]*?)<\\/\\1>`, "gi"), (_match, _tag, inner) => `\`${inner.replace(new RegExp(`<${ATTRS}>`, "g"), "")}\``);
    s = s.replace(new RegExp(`<h([1-6])\\b${ATTRS}>([\\s\\S]*?)<\\/h\\1>`, "gi"), (_match, level, inner) => {
        // Headings render their own anchor link as "#". Drop that element
        // here, where it is still distinguishable from a title that simply
        // ends in "#" — "C#" must survive.
        // A heading's self-link is usually a decoration beside the title,
        // but some sites wrap the title itself in it. Drop the anchor only
        // when doing so leaves a title behind; otherwise the anchor *is*
        // the title.
        const withoutAnchor = inner
            .replace(new RegExp(`<a\\b${ATTRS}href="#[^"]*"${ATTRS}>[\\s\\S]*?<\\/a>`, "gi"), "")
            .replace(new RegExp(`<${ATTRS}>`, "g"), "")
            .trim();
        const title = withoutAnchor.length > 0
            ? withoutAnchor
            : inner.replace(new RegExp(`<${ATTRS}>`, "g"), "").trim();
        return `\n\n${"#".repeat(Number(level))} ${title}\n\n`;
    });
    s = s
        .replace(new RegExp(`<li\\b${ATTRS}>`, "gi"), "\n- ")
        .replace(/<\/li>/gi, "");
    return htmlToText(s).replace(new RegExp(`${marker}(\\d+)${marker}`, "gu"), (_match, index) => {
        const block = code[Number(index)]?.replace(/^\n+|\s+$/g, "") ?? "";
        return `\`\`\`\n${block}\n\`\`\``;
    });
}
export function readHeadings(text) {
    // Fence-aware: `# Install deps` inside a shell example is a comment, not a
    // heading. Treating it as one pollutes the outline and lets a section
    // boundary fall inside a code block.
    const headings = [];
    let inFence = false;
    let offset = 0;
    for (const line of text.split("\n")) {
        if (line.startsWith("```")) {
            inFence = !inFence;
        }
        else if (!inFence) {
            const match = /^(#{1,6}) (.+)$/.exec(line);
            if (match) {
                headings.push({
                    level: (match[1] ?? "").length,
                    title: (match[2] ?? "").trim(),
                    offset,
                });
            }
        }
        offset += line.length + 1;
    }
    return headings;
}
/** Headings carry backticks and trailing anchor marks; match on neither. */
function normalizeHeading(title) {
    return title.replace(/[`#]/g, "").toLowerCase().trim();
}
/** The sections whose heading matches, each running to the next peer heading. */
export function findSections(text, query, budget, from = 0) {
    const headings = readHeadings(text);
    const needle = normalizeHeading(query);
    const hits = headings.filter((heading) => normalizeHeading(heading.title).includes(needle));
    let out = "";
    let returned = 0;
    let clipped = false;
    for (const hit of hits.slice(from)) {
        const next = headings.find((candidate) => candidate.offset > hit.offset && candidate.level <= hit.level);
        const body = text.slice(hit.offset, next ? next.offset : text.length);
        if (out.length + body.length > budget) {
            if (returned === 0) {
                out = body.slice(0, budget);
                returned = 1;
                clipped = true;
            }
            break;
        }
        out += `${body}\n`;
        returned += 1;
    }
    // The caller must be able to tell "these are all of them" from "these are
    // the ones that fit"; a matches count alone implies the former.
    return {
        matches: hits.length,
        returned,
        truncated: from + returned < hits.length || clipped,
        text: out.trimEnd(),
    };
}
function stripTags(value) {
    return decodeEntities(value.replace(new RegExp(`<${ATTRS}>`, "g"), "")).trim();
}
/**
 * DuckDuckGo's keyless HTML endpoint wraps outbound links in a redirector.
 * Recover the real target so results are directly usable by `web_read`.
 */
export function unwrapDuckDuckGoUrl(href) {
    const normalized = href.startsWith("//") ? `https:${href}` : href;
    let parsed;
    try {
        parsed = new URL(normalized, "https://duckduckgo.com");
    }
    catch {
        return href;
    }
    const isRedirect = (parsed.hostname === "duckduckgo.com" || parsed.hostname.endsWith(".duckduckgo.com"))
        && (parsed.pathname === "/l/" || parsed.pathname === "/l");
    const target = isRedirect ? parsed.searchParams.get("uddg") : null;
    // Only the wrapper is rewritten. A direct href is returned as authored so
    // the result URL stays byte-identical to what the page published.
    return target ?? normalized;
}
export function parseDuckDuckGoHtml(html, limit) {
    return parseDuckDuckGoCandidates(html, limit).map(({ backend_rank: _backendRank, ...result }) => result);
}
function parseDuckDuckGoCandidates(html, limit) {
    const results = [];
    const $ = load(html);
    for (const [index, anchor] of $("a.result__a").toArray().entries()) {
        const link = $(anchor);
        const href = link.attr("href");
        const title = link.text().trim();
        if (!href || title.length === 0)
            continue;
        const row = link.closest(".result");
        // Without an unambiguous row, only an adjacent snippet is associated.
        // Never scan past another result to fill a missing snippet.
        const snippets = row.length
            ? row.find("a.result__a").length === 1
                ? row.find(".result__snippet").filter((_, node) => $(node).closest(".result")[0] === row[0])
                : $()
            : link.next(".result__snippet:not(.result__a)");
        results.push({
            backend_rank: index + 1,
            title,
            // Cheerio has already decoded attribute entities exactly once.
            url: unwrapDuckDuckGoUrl(href),
            snippet: snippets.length === 1 && !snippets.find("a.result__a").length ? snippets.text().trim() : "",
        });
        if (results.length >= limit)
            break;
    }
    return results;
}
async function readBounded(response, maxBytes = MAX_RESPONSE_BYTES) {
    const body = response.body;
    if (!body)
        return { text: "", complete: true };
    const rawLength = response.headers.get("content-length");
    const declaredLength = !response.headers.has("content-encoding") &&
        rawLength !== null &&
        /^\d+$/.test(rawLength) &&
        Number.isSafeInteger(Number(rawLength))
        ? Number(rawLength)
        : undefined;
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const chunks = [];
    let total = 0;
    let complete = false;
    try {
        for (;;) {
            if (declaredLength !== undefined && total === declaredLength) {
                complete = true;
                break;
            }
            const { done, value } = await reader.read();
            if (done) {
                complete = true;
                break;
            }
            const remaining = maxBytes - total;
            if (remaining === 0)
                break;
            const retained = value.byteLength <= remaining ? value : value.subarray(0, remaining);
            total += retained.byteLength;
            chunks.push(decoder.decode(retained, { stream: true }));
            if (retained.byteLength < value.byteLength)
                break;
        }
    }
    finally {
        if (!complete)
            await reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
    chunks.push(decoder.decode());
    return { text: chunks.join(""), complete };
}
function requireComplete(body, source) {
    if (!body.complete) {
        throw new Error(`${source} response exceeds ${MAX_RESPONSE_BYTES} bytes`);
    }
    return body.text;
}
function redactSecrets(value, secrets) {
    if (typeof value === "string")
        return secrets.reduce((text, secret) => secret ? text.split(secret).join("[redacted]") : text, value);
    if (Array.isArray(value))
        return value.map(item => redactSecrets(item, secrets));
    if (value && typeof value === "object")
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactSecrets(item, secrets)]));
    return value;
}
async function fetchResponse(target, init, fetchImpl = fetchPublic) {
    return fetchImpl(target, {
        ...init,
        redirect: init.redirect ?? "follow",
        signal: init.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
}
async function request(target, init, fetchImpl = fetchPublic) {
    const response = await fetchResponse(target, init, fetchImpl);
    if (!response.ok) {
        disposePublicResponse(response);
        throw new Error(`Request failed: ${response.status} ${response.statusText}`);
    }
    return response;
}
function readRequestSignal(signal) {
    const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    return signal ? AbortSignal.any([signal, deadline]) : deadline;
}
const FAILURE_HEADER_NAMES = [
    "retry-after",
    "x-ratelimit-policy",
    "x-ratelimit-remaining",
    "x-ratelimit-reset",
];
class HttpFailure extends Error {
    status;
    headers;
    code;
    quota;
    constructor(status, statusText, headers, code, 
    /** The error body says the quota or credits are used up. */
    quota = false) {
        super(`Request failed: ${status} ${statusText}${code ? ` [${code}]` : ""}`);
        this.status = status;
        this.headers = headers;
        this.code = code;
        this.quota = quota;
    }
}
function allowlistedFailureHeaders(headers) {
    const retained = {};
    for (const name of FAILURE_HEADER_NAMES) {
        const value = headers.get(name);
        if (value !== null)
            retained[name] = value.slice(0, 1_000);
    }
    return Object.freeze(retained);
}
function exaErrorTag(raw) {
    let payload;
    try {
        payload = JSON.parse(raw);
    }
    catch {
        return undefined;
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload))
        return undefined;
    const tag = payload.tag;
    return typeof tag === "string" && tag.length <= 100 ? tag : undefined;
}
async function requestPaidSearch(backend, target, init, scope) {
    const response = await fetchResponse(target, { ...init, redirect: "error" }, scope ? (url, init) => scope.fetch(url, init, true) : fetchProvider);
    if (!response.ok) {
        const body = await readBounded(response, MAX_PROVIDER_FAILURE_BYTES);
        throw new HttpFailure(response.status, response.statusText, allowlistedFailureHeaders(response.headers), backend === "exa" && body.complete ? exaErrorTag(body.text) : undefined, QUOTA_SIGNAL.test(body.text));
    }
    return response;
}
class SearchRefusal extends Error {
}
/**
 * A direct read that a different acquisition might get through: blocked or denied (403, 429, a challenge or bot page, a page that
 * needs a browser the host lacks), or one that never got a page (a network or DNS error, a timeout, an HTTP 5xx).
 * A missing page (404, 410) and a policy refusal (a private address, a redirect rule) are neither.
 */
class ReadRecoverable extends Error {
}
const TRANSPORT_FAILURE = /\b(?:fetch failed|timed out|socket hang up|getaddrinfo|ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|UND_ERR_[A-Z_]+)\b/;
function isTransportFailure(error) {
    for (let current = error, depth = 0; current && typeof current === "object" && depth < 4; current = current.cause, depth++) {
        const { name, code, message } = current;
        if (name === "TimeoutError" || (typeof code === "string" && TRANSPORT_FAILURE.test(code)) || (typeof message === "string" && TRANSPORT_FAILURE.test(message)))
            return true;
    }
    return false;
}
/** Tool-call id of the reads web_crawl makes through web_read; those never use a paid fallback. */
export const BATCH_READ_CALL_ID = "batch-read";
function structuredResults(backend, entries, snippetFor) {
    const results = [];
    for (const [index, value] of entries.entries()) {
        if (!value || typeof value !== "object")
            continue;
        const entry = value;
        if (typeof entry.url !== "string" || entry.url.length === 0)
            continue;
        // The backend's own field spelling would identify it; the caller sees the declaration's meaning only.
        const dates = providerDateEvidence(backend, entry).map((date) => ({ ...date, field: date.kind === "published" ? "published" : "date" }));
        results.push({
            backend,
            backend_rank: index + 1,
            title: typeof entry.title === "string" ? entry.title : "",
            url: entry.url,
            snippet: stripTags(snippetFor(entry)),
            ...(dates.length ? { date_evidence: dates } : {}),
        });
    }
    if (entries.length > 0 && results.length === 0) {
        throw new Error(`${backend} returned a non-empty result array with no usable URL`);
    }
    return results;
}
function stringField(entry, field) {
    return typeof entry[field] === "string" ? entry[field] : "";
}
function stringListField(entry, field) {
    const value = entry[field];
    return Array.isArray(value)
        ? value
            .filter((item) => typeof item === "string")
            .join("\n")
        : "";
}
function braveBackend(key, endpoint) {
    return {
        name: "brave",
        async run(query, limit, signal, filters = {}, scope) {
            if (!key)
                throw new Error("Admitted provider credential is unavailable");
            const target = new URL(endpoint);
            target.searchParams.set("q", filteredQuery(query, filters));
            target.searchParams.set("count", String(Math.min(limit, 20)));
            if (filters.freshness)
                target.searchParams.set("freshness", { day: "pd", week: "pw", month: "pm", year: "py" }[filters.freshness]);
            const response = await requestPaidSearch("brave", target.toString(), {
                headers: { Accept: "application/json", "X-Subscription-Token": key },
                signal,
            }, scope);
            const raw = requireComplete(await readBounded(response), "Brave");
            const payload = JSON.parse(raw);
            if (!Array.isArray(payload.web?.results)) {
                throw new Error("Brave response is missing web.results array");
            }
            // A structured API can distinguish emptiness from denial, so an empty
            // result array here is a real answer and is returned as one.
            return {
                results: structuredResults("brave", payload.web.results.slice(0, limit), (entry) => stringField(entry, "description")),
            };
        },
    };
}
function tavilyBackend(key, endpoint) {
    return {
        name: "tavily",
        async run(query, limit, signal, filters = {}, scope) {
            if (!key)
                throw new Error("Admitted provider credential is unavailable");
            const response = await requestPaidSearch("tavily", endpoint, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${key}`,
                },
                body: JSON.stringify({ query, max_results: Math.min(limit, 20), ...filters, freshness: undefined, ...(filters.freshness ? { time_range: filters.freshness } : {}) }),
                signal,
            }, scope);
            const raw = requireComplete(await readBounded(response), "Tavily");
            const payload = JSON.parse(raw);
            if (!Array.isArray(payload.results)) {
                throw new Error("Tavily response is missing results array");
            }
            // Structured backend: an empty result array is a real answer.
            // Tavily's `content` is a relevance-selected extract, not a blurb.
            return {
                results: structuredResults("tavily", payload.results.slice(0, limit), (entry) => stringField(entry, "content")),
            };
        },
    };
}
function exaBackend(key, endpoint) {
    return {
        name: "exa",
        async run(query, limit, signal, filters = {}, scope) {
            if (!key)
                throw new Error("Admitted provider credential is unavailable");
            const response = await requestPaidSearch("exa", endpoint, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-api-key": key,
                },
                body: JSON.stringify({
                    query,
                    numResults: limit,
                    contents: { highlights: true },
                    ...(filters.include_domains?.length ? { includeDomains: filters.include_domains } : {}),
                    ...(filters.exclude_domains?.length ? { excludeDomains: filters.exclude_domains } : {}),
                    ...(filters.freshness ? { startPublishedDate: afterDate(filters.freshness) } : {}),
                }),
                signal,
            }, scope);
            const raw = requireComplete(await readBounded(response), "Exa");
            const payload = JSON.parse(raw);
            if (!Array.isArray(payload.results)) {
                throw new Error("Exa response is missing results array");
            }
            return {
                results: structuredResults("exa", payload.results.slice(0, limit), (entry) => stringListField(entry, "highlights")),
            };
        },
    };
}
function parallelBackend(key, endpoint) {
    return {
        name: "parallel",
        async run(query, limit, signal, filters = {}, scope) {
            if (!key)
                throw new Error("Admitted provider credential is unavailable");
            const response = await requestPaidSearch("parallel", endpoint, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-api-key": key,
                },
                body: JSON.stringify({
                    objective: query,
                    search_queries: [query],
                    max_chars_total: Math.min(DEFAULT_READ_CHARS, limit * 2_000),
                    advanced_settings: { max_results: Math.min(limit, 20), source_policy: {
                            ...(filters.include_domains?.length ? { include_domains: filters.include_domains } : {}),
                            ...(filters.exclude_domains?.length ? { exclude_domains: filters.exclude_domains } : {}),
                            ...(filters.freshness ? { after_date: afterDate(filters.freshness).slice(0, 10) } : {}),
                        } },
                }),
                signal,
            }, scope);
            const raw = requireComplete(await readBounded(response), "Parallel");
            const payload = JSON.parse(raw);
            if (!Array.isArray(payload.results)) {
                throw new Error("Parallel response is missing results array");
            }
            return {
                results: structuredResults("parallel", payload.results.slice(0, limit), (entry) => stringListField(entry, "excerpts")),
            };
        },
    };
}
function diffbotBackend(key, endpoint) {
    return {
        name: "diffbot",
        async run(query, limit, signal, filters = {}, scope) {
            if (!key)
                throw new Error("Admitted provider credential is unavailable");
            const target = new URL(endpoint);
            target.searchParams.set("text", filteredQuery(query, filters));
            target.searchParams.set("size", String(Math.min(limit, 20)));
            const response = await requestPaidSearch("diffbot", target.toString(), {
                headers: { Accept: "application/json", Authorization: `Bearer ${key}` },
                signal,
            }, scope);
            const raw = requireComplete(await readBounded(response), "Diffbot");
            const payload = JSON.parse(raw);
            if (!Array.isArray(payload.search_results)) {
                throw new Error("Diffbot response is missing search_results array");
            }
            // A structured API: an empty array is a real answer. pageUrl is the result URL; a declared date is kept as unspecified evidence.
            return {
                results: structuredResults("diffbot", payload.search_results.slice(0, limit).map((entry) => entry && typeof entry === "object" ? { ...entry, url: entry.pageUrl } : entry), (entry) => stringField(entry, "content")),
            };
        },
    };
}
function brightdataBackend(key, zone, endpoint) {
    return {
        name: "brightdata",
        async run(query, limit, signal, filters = {}, scope) {
            if (!key || !zone)
                throw new Error("Admitted provider credential is unavailable");
            const search = new URL("https://www.google.com/search");
            search.searchParams.set("q", filteredQuery(query, filters));
            search.searchParams.set("num", String(Math.min(limit, 20)));
            if (filters.freshness)
                search.searchParams.set("tbs", { day: "qdr:d", week: "qdr:w", month: "qdr:m", year: "qdr:y" }[filters.freshness]);
            search.searchParams.set("brd_json", "1");
            const response = await requestPaidSearch("brightdata", endpoint, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
                body: JSON.stringify({ zone, url: search.toString(), format: "json" }),
                signal,
            }, scope);
            const raw = requireComplete(await readBounded(response), "Bright Data");
            // format json wraps the target's reply: { status_code, headers, body }, the body being the SERP JSON, possibly as a string.
            const wrapper = JSON.parse(raw);
            const inner = wrapper?.status_code;
            if (!wrapper || typeof wrapper !== "object" || typeof inner !== "number" || !Number.isInteger(inner) || inner < 100 || inner > 599) {
                throw new Error("Bright Data response is missing status_code");
            }
            // The inner status is classified exactly as an HTTP status: a 5xx (a zone's first-use 502 included) is a transient lane failure.
            if (inner < 200 || inner > 299) {
                throw new HttpFailure(inner, "", {}, undefined, QUOTA_SIGNAL.test((typeof wrapper.body === "string" ? wrapper.body : JSON.stringify(wrapper.body ?? "")).slice(0, MAX_PROVIDER_FAILURE_BYTES)));
            }
            const payload = (typeof wrapper.body === "string" ? JSON.parse(wrapper.body) : wrapper.body);
            if (!payload || !Array.isArray(payload.organic)) {
                throw new Error("Bright Data response is missing organic array");
            }
            return {
                results: structuredResults("brightdata", payload.organic.slice(0, limit).map((entry) => entry && typeof entry === "object" ? { ...entry, url: entry.link } : entry), (entry) => stringField(entry, "description")),
            };
        },
    };
}
function duckduckgoBackend(endpoint) {
    return {
        name: "duckduckgo",
        async run(query, limit, signal, filters = {}, scope) {
            const response = await request(endpoint, {
                method: "POST",
                headers: {
                    "content-type": "application/x-www-form-urlencoded",
                    "user-agent": USER_AGENT,
                },
                body: new URLSearchParams({ q: filteredQuery(query, filters), ...(filters.freshness ? { df: { day: "d", week: "w", month: "m", year: "y" }[filters.freshness] } : {}) }).toString(),
                signal,
            }, scope ? (url, init) => scope.fetch(url, init, true) : fetchProvider);
            const body = await readBounded(response);
            const results = parseDuckDuckGoCandidates(body.text, limit).map((result) => ({ backend: "duckduckgo", ...result }));
            // This backend is scraped, and its anti-bot challenge is served as a
            // 2xx page with no result markup. Zero parsed results is therefore
            // indistinguishable from denial and must not be reported as "none
            // found" — that would invite reasoning from an empty result set.
            if (results.length === 0) {
                throw new SearchRefusal("returned no result markup (rate limited, challenged, or markup changed)");
            }
            return {
                results,
                ...(body.complete ? {} : { sourceTruncated: true }),
            };
        },
    };
}
/**
 * Resolve one call's adapter and credential snapshot. Host resolvers are read
 * per call; direct key/environment options are captured at tool construction.
 */
function resolveSearchConfiguration(options, resolveCredentials = true) {
    const key = (name, supplied, env) => {
        if (!options.credentials)
            return supplied ?? process.env[env];
        if (!resolveCredentials)
            return undefined;
        try {
            const value = options.credentials[name]?.();
            if (value !== undefined && (!value.trim() || Buffer.byteLength(value) > 8192 || /[\0-\x1f\x7f]/.test(value)))
                throw new Error();
            return value;
        }
        catch {
            return undefined;
        } // Failure belongs to this provider lane, not its admitted peers.
    };
    const exaKey = key("exa", options.exaApiKey, "EXA_API_KEY");
    const tavilyKey = key("tavily", options.tavilyApiKey, "TAVILY_API_KEY");
    const braveKey = key("brave", options.braveApiKey, "BRAVE_API_KEY");
    const parallelKey = key("parallel", options.parallelApiKey, "PARALLEL_API_KEY");
    const diffbotKey = key("diffbot", options.diffbotApiKey, "DIFFBOT_API_TOKEN");
    const brightdataKey = key("brightdata", options.brightdataApiKey, "BRIGHTDATA_API_KEY");
    const zoneText = (options.brightdataZone ?? (options.credentials ? undefined : process.env.BRIGHTDATA_SERP_ZONE))?.trim();
    const brightdataZone = zoneText && zoneText.length <= 128 && !/[\0-\x1f\x7f]/.test(zoneText) ? zoneText : undefined;
    const paidBackends = [];
    if (exaKey || options.credentials?.exa)
        paidBackends.push(exaBackend(exaKey ?? "", options.exaEndpoint ?? "https://api.exa.ai/search"));
    if (tavilyKey || options.credentials?.tavily)
        paidBackends.push(tavilyBackend(tavilyKey ?? "", options.tavilyEndpoint ?? "https://api.tavily.com/search"));
    if (braveKey || options.credentials?.brave)
        paidBackends.push(braveBackend(braveKey ?? "", options.braveEndpoint ??
            "https://api.search.brave.com/res/v1/web/search"));
    if (parallelKey || options.credentials?.parallel)
        paidBackends.push(parallelBackend(parallelKey ?? "", options.parallelEndpoint ?? "https://api.parallel.ai/v1/search"));
    if (diffbotKey || options.credentials?.diffbot)
        paidBackends.push(diffbotBackend(diffbotKey ?? "", options.diffbotEndpoint ?? "https://llm.diffbot.com/api/v1/web_search"));
    if (brightdataKey || options.credentials?.brightdata)
        paidBackends.push(brightdataBackend(brightdataKey ?? "", brightdataZone ?? "", options.brightdataEndpoint ?? "https://api.brightdata.com/request"));
    // Bright Data holds an admitted credential only with its zone: without one it is never routed or probed.
    const keys = [["exa", exaKey], ["tavily", tavilyKey], ["brave", braveKey], ["parallel", parallelKey], ["diffbot", diffbotKey], ["brightdata", brightdataZone ? brightdataKey : undefined]];
    return {
        identities: new Map(keys.map(([name, value]) => [name, createHash("sha256").update(value ?? "").update(name === "brightdata" ? brightdataZone ?? "" : "").digest("hex")])),
        paidBackends,
        credentialed: new Set(keys.flatMap(([name, value]) => value ? [name] : [])),
        duckduckgo: duckduckgoBackend(options.duckduckgoEndpoint ?? "https://html.duckduckgo.com/html/"),
        secrets: [exaKey, tavilyKey, braveKey, parallelKey, diffbotKey, brightdataKey].filter((value) => Boolean(value)),
    };
}
const RECHECK_INTERVAL_MS = 24 * 60 * 60 * 1_000;
const RECHECK_RETRY_MS = 15 * 60 * 1_000;
/** Leave time for recovery while still accepting late keyless results. */
const KEYLESS_HEAD_START_MS = 8_000;
const MAX_RETRY_AFTER_MS = 31 * 24 * 60 * 60 * 1_000;
/** The retry hint of a failed call that saw no explicit Retry-After. */
const DEFAULT_RETRY_SECONDS = 30;
const isPaidName = (name) => PAID_ORDER.some(paid => paid === name);
/** An explicit Retry-After on a failed lane, in seconds (at most 31 days out, shown as at most an hour). It shapes this call's message only; nothing carries to the next call. */
function retryHintSeconds(error) {
    const value = error instanceof HttpFailure ? error.headers["retry-after"]?.trim() : undefined;
    if (!value)
        return undefined;
    const now = Date.now();
    const wait = (/^\d+$/.test(value) ? now + Number(value) * 1_000 : Date.parse(value)) - now;
    return Number.isFinite(wait) && wait > 0 && wait <= MAX_RETRY_AFTER_MS ? Math.max(1, Math.min(3600, Math.ceil(wait / 1000))) : undefined;
}
function commaSeparatedNumbers(value) {
    if (!value)
        return undefined;
    const values = value.split(",").map((part) => {
        const trimmed = part.trim();
        return /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
    });
    return values.length > 0 && values.every(Number.isSafeInteger)
        ? values
        : undefined;
}
/** A Brave 429 whose 30-day window (2592000 s) has no requests left is the monthly quota, not a rate limit. */
function braveMonthlyQuotaExhausted(error) {
    const policies = error.headers["x-ratelimit-policy"]?.split(",");
    const remaining = commaSeparatedNumbers(error.headers["x-ratelimit-remaining"]);
    if (!policies || !remaining || policies.length !== remaining.length)
        return false;
    return policies.some((policy, index) => remaining[index] === 0 && /^\s*\d+\s*;\s*w=2592000\s*$/.test(policy));
}
/** Words an error body uses when quota or credits are used up; a per-second or per-minute rate limit does not use them. */
const QUOTA_SIGNAL = /\b(?:quota|credits?|billing|insufficient (?:funds|balance)|usage limit|plan limit|monthly limit)\b/i;
/**
 * The only failures that take a backend out of routing until a recheck succeeds: exhausted quota or credits (402, a 429 that says
 * so, a provider's own quota status) and rejected credentials (401, 403). A 429 without a quota signal is a rate limit.
 */
function providerBlockCause(backend, error) {
    if (!(error instanceof HttpFailure))
        return undefined;
    switch (error.status) {
        case 401: return "invalid_credentials";
        case 403: return error.code === "FEATURE_DISABLED" ? "feature_disabled" : "access_denied";
        case 402: return "quota_exhausted";
        case 432: return backend === "tavily" ? "plan_limit" : undefined;
        case 433: return backend === "tavily" ? "paygo_limit" : undefined;
        case 429:
            if (backend === "brave" && braveMonthlyQuotaExhausted(error))
                return "monthly_quota";
            return error.quota ? "quota_exhausted" : undefined;
        default:
            // Diffbot and Bright Data document no out-of-credit status or body: https://www.diffbot.com/docs/credits and
            // https://docs.brightdata.com/api-reference/rest-api/serp/serp-api.md list only 200/400/401 and say nothing for an exhausted balance,
            // and Diffbot's 429 page (https://www.diffbot.com/docs/extract/errors/429) is a per-second plan rate limit with no quota wording.
            // So for these two any other 4xx whose body carries a quota signal blocks; a 5xx (a Bright Data inner 5xx included) stays transient.
            return (backend === "diffbot" || backend === "brightdata") && error.status >= 400 && error.status < 500 && error.status !== 408 && error.quota ? "quota_exhausted" : undefined;
    }
}
/** Which backends are configured, for readiness reporting. Never exposes keys. */
export function describeSearchBackends(options = {}) {
    const { paidBackends, duckduckgo } = resolveSearchConfiguration(options, !options.credentials);
    return [...paidBackends, ...(options.allowDuckDuckGo === false ? [] : [duckduckgo])].map((backend) => ({
        name: backend.name,
        keyed: backend.name !== "duckduckgo",
    }));
}
function probeFailure(name, error) {
    if (error instanceof HttpFailure) {
        const cause = name === "duckduckgo" ? undefined : providerBlockCause(name, error);
        if (cause)
            return { provider: { name, state: "blocked", cause, status: error.status }, transient: false };
        const transient = error.status === 408 || error.status === 429 || error.status >= 500;
        return { provider: { name, state: "failed", cause: error.status === 429 ? "rate_limited" : error.status >= 500 ? "server_error" : "http_error", status: error.status }, transient };
    }
    if (isTransportFailure(error))
        return { provider: { name, state: "failed", cause: "unreachable" }, transient: true };
    // The keyless backend's plain request() reports a bad status as "Request failed: <status> ...".
    const status = error instanceof Error ? Number(/^Request failed: (\d{3})\b/.exec(error.message)?.[1]) : NaN;
    if (status)
        return probeFailure(name, new HttpFailure(status, "", {}));
    return { provider: { name, state: "failed", cause: error instanceof SearchRefusal ? "refused" : "bad_response" }, transient: false };
}
/** A signal that aborts with a TimeoutError after `ms`, on an ordinary timer. */
function timeoutSignal(ms) {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms).unref();
    return controller.signal;
}
/** One query to one backend through the package's own request path; a transient failure is retried once unless `once`. */
async function probeBackend(backend, probe) {
    const name = backend.name;
    for (let tries = 0;; tries++) {
        const deadline = probe.timeoutMs === undefined ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : timeoutSignal(probe.timeoutMs);
        const signal = probe.signal ? AbortSignal.any([probe.signal, deadline]) : deadline;
        const scope = new Acquisition(signal, 1, undefined, probe.fetch);
        try {
            await backend.run("test", 1, signal, {}, scope);
            return { name, state: "ok" };
        }
        catch (error) {
            const failure = probeFailure(name, error);
            if (!failure.transient || probe.once || tries > 0 || probe.signal?.aborted)
                return failure.provider;
            await new Promise((resolve) => setTimeout(resolve, probe.retryDelayMs ?? 500));
        }
    }
}
/**
 * One cheap query per configured backend, blocked or not, through the package's own request path, so readiness and routing share
 * endpoints, transport and failure classification. Quota and credential failures block a backend; a transient
 * failure (5xx, 429 without a quota signal, timeout, network) is retried once. Sends one query per backend and
 * returns names, states and fixed causes only. `probe.fetch` replaces the provider transport (tests).
 */
export async function probeSearchReadiness(options = {}, probe = {}) {
    const configuration = resolveSearchConfiguration(options);
    const byName = new Map(configuration.paidBackends.map((backend) => [backend.name, backend]));
    const attempt = (backend) => probeBackend(backend, probe);
    const paid = await Promise.all(PAID_ORDER.map(async (name) => {
        const backend = byName.get(name);
        if (!backend || !configuration.credentialed.has(name))
            return { name, state: "blocked", cause: name === "brightdata" ? "no key or zone" : "no key" };
        return attempt(backend);
    }));
    const keyless = options.allowDuckDuckGo === false ? undefined : await attempt(configuration.duckduckgo);
    const selected = paid.filter((provider) => provider.state === "ok").map((provider) => provider.name);
    return { ready: selected.length > 0 || keyless?.state === "ok", selected, providers: keyless ? [...paid, keyless] : paid };
}
/**
 * Host-only JSONL. One line per backend request or per call, appended best-effort: a
 * logging failure never changes a search result. Nothing here reaches the model.
 */
function appendUsage(path, records) {
    if (path)
        usageLogFor(path).append(records);
}
const DISCUSSION_PLATFORMS = ["reddit", "hn", "x"];
const isDiscussionPlatform = (name) => DISCUSSION_PLATFORMS.includes(name);
/** The model-visible shape of one result: observation ranks, no search backend. */
function publicResult(result) {
    const { backend, backend_rank, sources, ...rest } = result;
    return {
        ...rest,
        ...(isDiscussionPlatform(backend) ? { platform: backend } : {}),
        rank: backend_rank,
        ...(sources ? { sources: sources.map((source) => ({
                ...(isDiscussionPlatform(source.backend) ? { platform: source.backend } : {}),
                rank: source.backend_rank,
                ...(source.query_index === undefined ? {} : { query_index: source.query_index }),
            })) } : {}),
    };
}
export function createWebSearchTool(options = {}, store) {
    options = { ...options, x: options.x && { ...options.x } };
    let configuration = resolveSearchConfiguration(options, !options.credentials);
    /** One entry per current paid credential. Rotation replaces the entry, observations update it in place. */
    const health = new Map();
    const rechecking = new Set();
    let cursor;
    return defineTool({
        name: "web_search",
        label: "Search the web",
        description: "Find public sources using query or up to three distinct queries. Filter domains/recency and bound results; discussions selects Reddit, HN or X instead of the web. Returns URL records with snippets and declared dates. Rank, freshness and dates are unverified; repeated claims are not independent corroboration. Verify sources with web_read.",
        parameters: SEARCH_PARAMETERS,
        execute: async (toolCallId, input, signal, _onUpdate, context) => {
            signal?.throwIfAborted();
            const callStarted = Date.now();
            const refreshed = options.credentials ? resolveSearchConfiguration(options) : configuration;
            for (const name of PAID_ORDER) {
                if (!refreshed.credentialed.has(name))
                    health.delete(name);
                else if (!health.has(name) || refreshed.identities.get(name) !== configuration.identities.get(name))
                    health.set(name, {});
            }
            configuration = refreshed;
            // Only the credential admitted by this call may send or update its health entry.
            const callHealth = new Map(health);
            const healthForCall = (name) => {
                const current = health.get(name);
                return current === callHealth.get(name) ? current : undefined;
            };
            const { paidBackends, duckduckgo } = refreshed;
            const secrets = [...refreshed.secrets];
            const discussion = input.discussions;
            if ((input.query !== undefined) === (input.queries !== undefined))
                throw new Error("Supply exactly one of query or queries");
            const queries = input.queries ?? [input.query];
            if (!queries.length || queries.length > 3 || new Set(queries).size !== queries.length || queries.some((q) => !q.trim() || q.length > 2000))
                throw new Error("Supply 1 to 3 unique nonempty queries, at most 2000 characters each");
            const limit = input.limit ?? DEFAULT_SEARCH_LIMIT;
            const budget = input.max_chars ?? 12000;
            const snippetChars = input.snippet_chars ?? 400;
            if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT || !Number.isInteger(budget) || budget < 2000 || budget > 40000 || !Number.isInteger(snippetChars) || snippetChars < 100 || snippetChars > 4000)
                throw new Error("Invalid search result, snippet or output budget");
            const filters = { include_domains: filterDomains(input.include_domains), exclude_domains: filterDomains(input.exclude_domains), freshness: input.freshness };
            if (JSON.stringify({ ...(queries.length > 1 ? { queries } : {}), filters }).length + 1600 > budget)
                throw new Error("Search metadata exceeds max_chars; increase the output budget");
            if (discussion) {
                if (discussion.platform === "x") {
                    if (!options.x)
                        throw new Error("X discussions are unavailable here");
                    // A window the host has not granted would read as no X at all; name the freshness so the caller can narrow it.
                    if ((input.freshness === "month" || input.freshness === "year") && !options.x.fullArchive)
                        throw new Error("X discussions are unavailable here for freshness month or year");
                }
                const types = discussion.platform === "reddit" ? ["posts", "comments"] : discussion.platform === "hn" ? ["stories", "comments"] : [];
                if (discussion.type !== undefined && !types.includes(discussion.type))
                    throw new Error("Invalid discussions type for this platform");
                if (discussion.subreddit !== undefined && (discussion.platform !== "reddit" || !/^[A-Za-z0-9_]{1,32}$/.test(discussion.subreddit)))
                    throw new Error("Invalid subreddit name");
                if (discussion.pages !== undefined && (!Number.isInteger(discussion.pages) || discussion.pages < 1 || discussion.pages > 3))
                    throw new Error("discussions.pages must be 1 to 3");
            }
            const social = discussion ? [
                { name: "hn", async run(query, limit, _signal, filters, scope) {
                        let reply;
                        try {
                            reply = await searchHN(query, { type: discussion.type === "comments" ? "comments" : "stories", pages: discussion.pages }, limit, scope, filters?.freshness);
                        }
                        catch (error) {
                            if (error instanceof Error && /^acquisition_http_(401|403|429):/.test(error.message))
                                throw new SearchRefusal(error.message);
                            throw error;
                        }
                        return { results: reply.records.map((r, i) => ({ backend: "hn", backend_rank: i + 1, title: r.title ?? r.id, url: r.url, snippet: r.text, source_id: r.id, source_context: [sourceContext(r)], ...(r.date_evidence?.length ? { date_evidence: r.date_evidence } : {}) })), sourceTruncated: reply.incomplete };
                    } },
                { name: "reddit", async run(query, limit, _signal, filters, scope) {
                        const reply = await searchReddit(query, { type: discussion.type === "comments" ? "comments" : "posts", subreddit: discussion.subreddit, pages: discussion.pages }, limit, scope, filters?.freshness);
                        return { results: reply.records.map((r, i) => {
                                const context = sourceContext(r);
                                return { backend: "reddit", backend_rank: i + 1, title: reply.titles[i] ?? r.id, url: r.url, snippet: r.text, source_id: r.id, ...(context ? { source_context: [context] } : {}), ...(r.date_evidence?.length ? { date_evidence: r.date_evidence } : {}) };
                            }), sourceTruncated: reply.incomplete };
                    } },
                ...(options.x ? [{ name: "x", async run(query, limit, _signal, filters = {}, scope) {
                            const reply = await searchX(query, limit, scope, options.x, filters.freshness, discussion.pages);
                            if (!secrets.includes(reply.key))
                                secrets.push(reply.key);
                            return { results: reply.records.map((r, i) => {
                                    const context = sourceContext(r);
                                    return { backend: "x", backend_rank: i + 1, title: r.author ?? r.id, url: r.url, snippet: r.text, source_id: r.id, ...(context ? { source_context: [context] } : {}), ...(r.date_evidence?.length ? { date_evidence: r.date_evidence } : {}) };
                                }), sourceTruncated: reply.incomplete };
                        } }] : []),
            ] : [];
            const backendByName = new Map([...paidBackends, ...social].map(backend => [backend.name, backend]));
            const keyless = !discussion && options.allowDuckDuckGo !== false;
            const canSearch = (name) => {
                const entry = healthForCall(name);
                if (entry?.blocked && (entry.blocked.recheckAt > Date.now() || rechecking.has(name)))
                    return undefined;
                return entry;
            };
            let retryHint;
            const firstNames = [];
            const unavailable = () => new Error(`search is temporarily unavailable; retry after ${retryHint ?? DEFAULT_RETRY_SECONDS} s`);
            const logPath = options.usageLog;
            const finish = (record) => appendUsage(logPath, [{ v: 1, type: "search", ts: new Date().toISOString(), call_id: toolCallId, tool: "web_search", wall_ms: Date.now() - callStarted, ...record }]);
            if (!discussion && !keyless && !PAID_ORDER.some(canSearch)) {
                finish({ ok: false, mode: "web", reason: refreshed.credentialed.size > 0 ? "all_blocked" : "no_backend", queries: queries.length });
                throw new Error("search is unavailable here");
            }
            const controller = new AbortController();
            const abort = () => controller.abort(signal?.reason);
            signal?.addEventListener("abort", abort, { once: true });
            const timer = setTimeout(() => {
                controller.abort(new Error("web_search shared deadline reached"));
            }, REQUEST_TIMEOUT_MS);
            // At most one paid attempt per query, one shared replacement, and one keyless attempt per query.
            const acquisition = new Acquisition(controller.signal, discussion ? 6 : queries.length * (keyless ? 2 : 1) + 1);
            const kindOf = (name) => isDiscussionPlatform(name) ? "discussion" : name === "duckduckgo" ? "keyless" : "paid";
            const jobs = [];
            const isKeyless = (job) => job.backend.name === "duckduckgo";
            const scopeFor = (job) => {
                let committed = 0;
                return new Proxy(acquisition, {
                    get(target, property) {
                        if (property === "fetch")
                            return (url, init, provider) => target.fetch(url, init, provider, (sent) => { committed += sent ? 1 : -1; job.sent = committed > 0; });
                        const value = Reflect.get(target, property, target);
                        return typeof value === "function" ? value.bind(target) : value;
                    },
                });
            };
            const run = async (job) => {
                const { query, queryIndex, backend, round } = job;
                const started = Date.now();
                const timed = (lane) => ({ ...lane, round, ms: Date.now() - started, sent: job.sent });
                try {
                    controller.signal.throwIfAborted();
                    acquisition.beginInitial();
                    const answer = await backend.run(query, limit, controller.signal, filters, scopeFor(job));
                    if (controller.signal.aborted)
                        return timed(laneFailure(backend.name, "timed_out"));
                    return timed({
                        backend: backend.name,
                        outcome: answer.results.length === 0 ? "answered_empty" : "answered",
                        results: answer.results.map((result) => ({ ...redactSecrets(result, secrets), ...(queries.length > 1 ? { query_index: queryIndex } : {}) })),
                        ...(answer.sourceTruncated ? { source_truncated: true } : {}),
                    });
                }
                catch (error) {
                    if (controller.signal.aborted)
                        return timed(laneFailure(backend.name, "timed_out"));
                    const hint = retryHintSeconds(error);
                    if (hint !== undefined)
                        retryHint = Math.min(retryHint ?? hint, hint);
                    return timed(laneFailure(backend.name, error instanceof SearchRefusal ? "refused" : "failed", compactFailure(error, secrets), isPaidName(backend.name) ? providerBlockCause(backend.name, error) : undefined));
                }
            };
            const makeJob = (backend, queryIndex, round = 1) => ({ query: queries[queryIndex], queryIndex, backend, round, sent: false });
            const laneOf = (job) => job.lane ?? {
                ...laneFailure(job.backend.name, "timed_out"), round: job.round, sent: job.sent,
                ...(queries.length > 1 ? { query_index: job.queryIndex } : {}),
            };
            const execute = async (job) => {
                const lane = await run(job);
                job.lane = { ...lane, ...(queries.length > 1 ? { query_index: job.queryIndex } : {}) };
                return lane;
            };
            const answered = (lane) => lane.outcome === "answered" || lane.outcome === "answered_empty";
            const hasSource = (lane) => lane?.results.some((result) => permittedResult(result.url, filters)) === true;
            const resolvesQuery = (lane) => lane?.outcome === "answered_empty" || hasSource(lane);
            const missingQueries = (lanes) => queries.flatMap((_, index) => {
                const attempts = lanes.filter(lane => (lane.query_index ?? 0) === index);
                if (attempts.some(hasSource))
                    return [];
                if (attempts.some(lane => lane.results.length))
                    return [{ query_index: index, status: "filtered" }];
                if (!attempts.some(answered))
                    return [{ query_index: index, status: "unavailable" }];
                return [];
            });
            let fanoutMs;
            let lanesLogged = false, summarized = false;
            const laneRecords = (lanes) => lanes.map((lane) => ({ v: 1, type: "lane", ts: new Date().toISOString(), call_id: toolCallId, tool: "web_search", backend: lane.backend, kind: kindOf(lane.backend), round: lane.round ?? 1, query_index: lane.query_index ?? 0, sent: lane.sent === true, outcome: lane.outcome, candidate_count: lane.results.length, ms: lane.ms ?? null, ...(lane.source_truncated ? { source_truncated: true } : {}), ...(lane.failure ? { failure: lane.failure } : {}), ...(lane.block_cause ? { health: "blocked_until_recheck", cause: lane.block_cause } : {}) }));
            const logLanes = (records) => { if (!lanesLogged) {
                lanesLogged = true;
                appendUsage(logPath, records);
            } };
            const coverage = () => {
                if (discussion)
                    return {};
                const ddgLanes = jobs.filter(isKeyless).map(laneOf);
                const paidLanes = jobs.filter(job => isPaidName(job.backend.name)).map(laneOf);
                const ddgOutcome = !ddgLanes.length ? "off" : ddgLanes.find(answered)?.outcome ?? ddgLanes[0].outcome;
                const ddgMs = ddgLanes.reduce((m, l) => l.ms === undefined ? m : Math.max(m ?? 0, l.ms), null);
                return {
                    paid_answered: paidLanes.filter(answered).length,
                    slots_refilled: paidLanes.filter(lane => lane.round === 2).length,
                    ddg_outcome: ddgOutcome,
                    empty_answers: paidLanes.filter(lane => lane.outcome === "answered_empty").length,
                    total_ms: Date.now() - callStarted, ddg_ms: ddgMs,
                    ...(missingQueries(jobs.map(laneOf)).length ? { short: true } : {}),
                };
            };
            const summarize = (record) => { if (!summarized) {
                summarized = true;
                finish({ mode: discussion ? "discussion" : "web", queries: queries.length, fanout: firstNames, ...coverage(), ...(fanoutMs === undefined ? {} : { fanout_ms: fanoutMs }), ...record });
            } };
            const searchWeb = async () => {
                const keylessJobs = keyless ? queries.map((_, index) => makeJob(duckduckgo, index)) : [];
                const firstPaid = queries.map(() => undefined);
                const active = new Map();
                let cutoffTimer;
                let cutoff = keyless && refreshed.credentialed.size ? new Promise(resolve => {
                    cutoffTimer = setTimeout(() => {
                        cutoff = undefined;
                        resolve();
                    }, KEYLESS_HEAD_START_MS);
                }) : undefined;
                const startPaid = (index, previous) => {
                    if (controller.signal.aborted)
                        return;
                    if (cursor === undefined) {
                        const eligible = PAID_ORDER.filter(canSearch);
                        if (!eligible.length)
                            return;
                        const day = Math.floor(callStarted / RECHECK_INTERVAL_MS);
                        const session = context?.sessionManager?.getSessionId?.() ?? toolCallId;
                        const fraction = createHash("sha256").update(`${day}:${session}`).digest().readUInt32BE(0) / 2 ** 32;
                        cursor = PAID_ORDER.indexOf(eligible[Math.floor(fraction * eligible.length)]);
                    }
                    for (let step = 0; step < PAID_ORDER.length; step++) {
                        const position = (cursor + step) % PAID_ORDER.length;
                        const name = PAID_ORDER[position];
                        if (previous?.backend.name === name || active.has(name))
                            continue;
                        const entry = canSearch(name);
                        if (!entry)
                            continue;
                        const block = entry.blocked;
                        const job = makeJob(backendByName.get(name), index, previous ? 2 : 1);
                        cursor = (position + 1) % PAID_ORDER.length;
                        jobs.push(job);
                        if (block)
                            rechecking.add(name);
                        active.set(name, execute(job).then(lane => {
                            fanoutMs = Date.now() - callStarted;
                            if (signal?.aborted || healthForCall(name) !== entry)
                                return;
                            if (lane.block_cause)
                                entry.blocked = { recheckAt: Date.now() + RECHECK_INTERVAL_MS };
                            else if (block && entry.blocked === block) {
                                if (answered(lane))
                                    delete entry.blocked;
                                else
                                    block.recheckAt = Date.now() + RECHECK_RETRY_MS;
                            }
                        }).finally(() => {
                            active.delete(name);
                            if (block)
                                rechecking.delete(name);
                        }));
                        return job;
                    }
                };
                try {
                    // Start the main formulation immediately. With no keyless lane, queue every variant for paid search.
                    for (let index = 0; index < (keyless ? 1 : queries.length); index++)
                        firstPaid[index] = startPaid(index);
                    firstNames.push(...jobs.map(job => job.backend.name));
                    if (keyless)
                        firstNames.push(duckduckgo.name);
                    jobs.push(...keylessJobs);
                    for (;;) {
                        if (!controller.signal.aborted) {
                            const waitingForKeyless = (index) => cutoff !== undefined && !keylessJobs[index].lane;
                            for (const [index, first] of firstPaid.entries()) {
                                if (first || hasSource(keylessJobs[index]?.lane))
                                    continue;
                                if (index === 0 || !waitingForKeyless(index))
                                    firstPaid[index] = startPaid(index);
                            }
                            // Give first attempts priority, including variants whose keyless attempts have yet to settle.
                            if (!jobs.some(job => job.round === 2) && firstPaid.every((first, index) => first || hasSource(keylessJobs[index]?.lane))) {
                                for (const [index, first] of firstPaid.entries()) {
                                    if (!first?.lane || resolvesQuery(first.lane) || hasSource(keylessJobs[index]?.lane) || waitingForKeyless(index))
                                        continue;
                                    if (startPaid(index, first))
                                        break;
                                }
                            }
                            if (!active.has(duckduckgo.name)) {
                                const nextKeyless = keylessJobs.find(job => !job.lane);
                                if (nextKeyless) {
                                    active.set(duckduckgo.name, execute(nextKeyless).finally(() => active.delete(duckduckgo.name)));
                                }
                            }
                        }
                        if (!active.size)
                            break;
                        await Promise.race(cutoff ? [...active.values(), cutoff] : active.values());
                    }
                }
                finally {
                    clearTimeout(cutoffTimer);
                    await Promise.allSettled(active.values());
                }
            };
            // Every exit writes its records, including abort and a failure while preparing the result.
            try {
                try {
                    if (discussion) {
                        firstNames.push(discussion.platform);
                        const backend = backendByName.get(discussion.platform);
                        const batch = queries.map((_, index) => makeJob(backend, index));
                        jobs.push(...batch);
                        acquisition.reserveInitial(batch.length);
                        await Promise.all(batch.map(execute));
                    }
                    else
                        await searchWeb();
                    fanoutMs ??= Date.now() - callStarted;
                }
                finally {
                    clearTimeout(timer);
                    signal?.removeEventListener("abort", abort);
                    controller.abort(new Error("web_search finished"));
                }
                signal?.throwIfAborted();
                const lanes = jobs.map(laneOf);
                if (!lanes.some(answered)) {
                    logLanes(laneRecords(lanes));
                    summarize({ ok: false });
                    throw unavailable();
                }
                const extras = {
                    ...(discussion ? { acquisition_requests: acquisition.used, acquisition_limit: acquisition.maximum } : {}),
                    ...(discussion?.platform === "hn" ? { hn_selection: { type: discussion.type ?? "stories", pages: discussion.pages ?? 1, coverage_verified: false } } : {}),
                    ...(discussion && discussion.platform !== "hn" ? { social_selection: { ...(discussion.platform === "reddit" ? { reddit: { type: discussion.type ?? "posts", subreddit: discussion.subreddit, pages: discussion.pages ?? 1 } } : {}), ...(discussion.platform === "x" ? { x_window: input.freshness ?? "week", x_archive_granted: options.x?.fullArchive === true } : {}), coverage_verified: false } } : {}),
                    ...(queries.length > 1 ? { queries } : {}),
                    ...(input.include_domains || input.exclude_domains || input.freshness ? { filters, ...(input.freshness ? { freshness_verified: false } : {}) } : {}),
                };
                const issues = missingQueries(lanes);
                const limited = discussion ? lanes.some(lane => !answered(lane)) : issues.some(issue => issue.status === "unavailable");
                if (limited)
                    extras.coverage = "limited";
                if (queries.length > 1 && issues.length)
                    extras.query_issues = issues;
                const candidates = exposureOrder(lanes).filter((r) => permittedResult(r.url, filters));
                if (store) {
                    const source = recordDocument(candidates.map(r => {
                        const context = r.source_context?.[0];
                        return { ...context, id: context?.id ?? r.source_id ?? r.url, title: r.title, url: r.url, kind: context?.kind ?? "excerpt", representation: `${context?.representation ?? "search_excerpt"}; rank=${r.backend_rank}; query=${r.query_index ?? 0}`, text: r.snippet, date_evidence: r.date_evidence };
                    }), undefined, { acquisition: "search", queries, sources_verified: false });
                    try {
                        if (source.text.length > 1_000_000) {
                            source.text = source.text.slice(0, 1_000_000);
                            source.records = source.records?.filter(r => r.start < source.text.length).map(r => ({ ...r, end: Math.min(r.end, source.text.length), quotes: r.quotes.filter(q => q.start < source.text.length).map(q => ({ ...q, end: Math.min(q.end, source.text.length) })) }));
                            source.metadata.source_truncated = true;
                        }
                        extras.document_id = store.put(source);
                    }
                    catch {
                        extras.storage_unavailable = true;
                    }
                }
                const { details, admitted } = boundSearchUnion(lanes, { limit, budget, snippetChars, candidates, extras });
                const text = JSON.stringify(details);
                // Usage records: one per lane request, one per call. Host-only; the caller sees `details` alone.
                logLanes(laneRecords(lanes).map((record, index) => {
                    const lane = lanes[index];
                    return { ...record, admitted_count: admitted.filter((result) => (result.sources ?? [result]).some((source) => source.backend === lane.backend && source.query_index === lane.query_index)).length };
                }));
                const perQuery = queries.map((_, queryIndex) => {
                    const q = (lane) => (lane.query_index ?? 0) === queryIndex;
                    const raw = (kind) => lanes.filter((lane) => q(lane) && kindOf(lane.backend) === kind).reduce((n, lane) => n + lane.results.length, 0);
                    const touching = admitted.filter((result) => (result.sources ?? [result]).some((source) => (source.query_index ?? 0) === queryIndex));
                    const keylessAdmitted = touching.filter((result) => (result.sources ?? [result]).some((source) => (source.query_index ?? 0) === queryIndex && source.backend === "duckduckgo")).length;
                    return { query_index: queryIndex, paid_results: raw("paid"), keyless_results: raw("keyless"), keyless_present: raw("keyless") > 0, paid_only: raw("keyless") === 0 && raw("paid") > 0, admitted_with_keyless: keylessAdmitted, admitted_paid_only: touching.length - keylessAdmitted };
                });
                summarize({ ok: true, coverage_limited: limited, results: admitted.length, distinct_urls: new Set(admitted.map((result) => result.url)).size, distinct_hosts: new Set(admitted.flatMap((result) => { try {
                        return [new URL(result.url).hostname];
                    }
                    catch {
                        return [];
                    } })).size, per_query: perQuery });
                return { content: [{ type: "text", text }], details };
            }
            finally {
                // An abort or a storage-limit error after paid requests were sent still leaves their records.
                if (!lanesLogged)
                    logLanes(laneRecords(jobs.map(laneOf)));
                summarize({ ok: false, reason: signal?.aborted ? "aborted" : "error" });
            }
        },
    });
}
function laneFailure(backend, outcome, failure, blockCause) {
    return {
        backend,
        outcome,
        results: [],
        ...(failure ? { failure } : {}),
        ...(blockCause ? { block_cause: blockCause } : {}),
    };
}
function compactFailure(error, secrets) {
    let text = error instanceof Error ? error.message : String(error);
    for (const secret of secrets)
        text = text.replaceAll(secret, "[redacted]");
    return text.replace(/\s+/g, " ").trim().slice(0, 240);
}
function exposureOrder(lanes) {
    const ordered = [];
    const max = Math.max(0, ...lanes.map((lane) => lane.results.length));
    for (let rank = 0; rank < max; rank += 1) {
        for (const lane of lanes) {
            const result = lane.results[rank];
            if (result)
                ordered.push(result);
        }
    }
    return ordered;
}
function sharedSnippetPrefixes(snippets) {
    const sorted = snippets.map((snippet, index) => ({ snippet, index })).sort((a, b) => a.snippet < b.snippet ? -1 : a.snippet > b.snippet ? 1 : 0);
    const prefixes = snippets.map(() => 0);
    for (let i = 1; i < sorted.length; i++) {
        const a = sorted[i - 1], b = sorted[i];
        let shared = 0;
        while (shared < a.snippet.length && a.snippet[shared] === b.snippet[shared])
            shared++;
        prefixes[a.index] = Math.max(prefixes[a.index], shared);
        prefixes[b.index] = Math.max(prefixes[b.index], shared);
    }
    return prefixes;
}
/** Share text space evenly, returning unused shares from short excerpts. */
function shareSnippetBudget(snippets, prefixes, budget) {
    const lengths = snippets.map(() => 0);
    let active = snippets.map((_, index) => index).filter((index) => snippets[index].length > 0);
    while (budget > 0 && active.length) {
        const share = Math.max(1, Math.floor(budget / active.length));
        for (const index of active) {
            const added = Math.min(share, budget, snippets[index].length - lengths[index]);
            lengths[index] += added;
            budget -= added;
        }
        active = active.filter((index) => lengths[index] < snippets[index].length);
    }
    // Keep adjacent verbatim context when a shared introduction hides the differing text.
    return snippets.map((snippet, index) => {
        const length = lengths[index];
        const shared = prefixes[index];
        const differenceClipped = shared > 0 && length < Math.min(snippet.length, shared + 16);
        const start = differenceClipped ? Math.max(0, Math.min(snippet.length - length, shared - Math.floor(length / 2))) : 0;
        return snippet.slice(start, start + length);
    });
}
function boundSearchUnion(lanes, options) {
    const results = [];
    let snippetsTruncated = false;
    let unionTruncated = false;
    const build = (reserveFlags) => ({
        ...options.extras,
        results: results.map(publicResult),
        ...(snippetsTruncated || reserveFlags ? { snippets_truncated: true } : {}),
        ...(unionTruncated || reserveFlags ? { union_truncated: true } : {}),
        // Reserve the same recovery notice for dated and undated candidates so
        // enrichment cannot alter URL admission, even at a byte-tight boundary.
        ...(reserveFlags ? { date_evidence_omitted: true } : {}),
        ...(reserveFlags ? { source_context_omitted: true } : {}),
    });
    const fits = (candidate) => {
        results.push(candidate);
        const okay = JSON.stringify(build(true)).length <= options.budget;
        results.pop();
        return okay;
    };
    const identity = (url) => {
        const hn = hnTargetId(url);
        if (hn)
            return `hn:${hn}`;
        const reddit = redditIdentity(url);
        if (reddit)
            return reddit;
        const x = xPostId(url);
        return x ? `x:${x}` : url;
    };
    const unique = new Map();
    let duplicates = 0;
    const filtered = lanes.reduce((count, lane) => count + lane.results.length, 0) - options.candidates.length;
    for (const candidate of options.candidates) {
        const key = identity(candidate.url), prior = unique.get(key);
        if (prior) {
            duplicates++;
            const first = prior.result;
            first.sources ??= [{ backend: first.backend, backend_rank: first.backend_rank, ...(first.query_index === undefined ? {} : { query_index: first.query_index }) }];
            const indices = prior.snippets.get(candidate.snippet) ?? [];
            indices.push(first.sources.length);
            prior.snippets.set(candidate.snippet, indices);
            first.sources.push({ backend: candidate.backend, backend_rank: candidate.backend_rank, ...(candidate.query_index === undefined ? {} : { query_index: candidate.query_index }) });
            for (const date of candidate.date_evidence ?? [])
                prior.dates.push({ ...date, source_indices: [first.sources.length - 1] });
            for (const context of candidate.source_context ?? [])
                prior.contexts.push({ ...context, source_indices: [first.sources.length - 1] });
        }
        else {
            const { source_id: _sourceId, date_evidence, source_context, ...required } = candidate;
            unique.set(key, { result: required, snippets: new Map([[candidate.snippet, [0]]]), dates: (date_evidence ?? []).map(date => ({ ...date, source_indices: [0] })), contexts: (source_context ?? []).map(context => ({ ...context, source_indices: [0] })) });
        }
    }
    if (duplicates)
        options.extras.duplicates_merged = duplicates;
    if (filtered)
        options.extras.filtered_candidates = filtered;
    if (JSON.stringify(build(true)).length > options.budget)
        throw new Error("Search metadata exceeds max_chars; increase the output budget");
    for (const { result: full } of unique.values()) {
        if (results.length >= options.limit) {
            unionTruncated = true;
            break;
        }
        const firstClause = /[.!?。！？](?=\s|$)/u.exec(full.snippet);
        const minimum = firstClause ? Math.min(100, firstClause.index + 1) : 100;
        const candidate = { ...full, title: full.title.slice(0, 300), snippet: full.snippet.slice(0, minimum) };
        if (fits(candidate)) {
            results.push(candidate);
            continue;
        }
        if (results.length) {
            unionTruncated = true;
            continue;
        }
        let low = 0;
        let high = candidate.snippet.length;
        while (low < high) {
            const middle = Math.ceil((low + high) / 2);
            if (fits({ ...candidate, snippet: candidate.snippet.slice(0, middle) }))
                low = middle;
            else
                high = middle - 1;
        }
        const clipped = { ...candidate, snippet: candidate.snippet.slice(0, low) };
        if (low < candidate.snippet.length && fits(clipped)) {
            results.push(clipped);
        }
        else {
            unionTruncated = true;
        }
    }
    // URL admission is complete. Enrichment may reclaim snippet characters,
    // but cannot evict a URL or change its title, order or provenance.
    for (const [index, original] of results.entries()) {
        const group = unique.get(identity(original.url));
        const variants = [...group.snippets].filter(([snippet]) => snippet && snippet !== group.result.snippet);
        // Only this result changes; lane metadata and reserved flags stay fixed.
        const available = options.budget - JSON.stringify(build(true)).length + JSON.stringify(publicResult(original)).length;
        for (let count = variants.length; count >= 0; count--) {
            const selected = variants.slice(0, count);
            const texts = [group.result.snippet, ...selected.map(([snippet]) => snippet)];
            const prefixes = sharedSnippetPrefixes(texts);
            const preview = (chars) => {
                const snippets = shareSnippetBudget(texts, prefixes, chars);
                return { ...original, snippet: snippets[0], ...(count ? { additional_snippets: selected.map(([, source_indices], i) => ({ snippet: snippets[i + 1], source_indices })) } : {}) };
            };
            const fitsPreview = (chars) => JSON.stringify(publicResult(preview(chars))).length <= available;
            let low = Math.min(options.snippetChars, original.snippet.length + selected.reduce((sum, [snippet]) => sum + Math.min(16, snippet.length), 0));
            let high = options.snippetChars;
            if (!fitsPreview(low))
                continue;
            while (low < high) {
                const middle = Math.ceil((low + high) / 2);
                if (fitsPreview(middle))
                    low = middle;
                else
                    high = middle - 1;
            }
            results[index] = preview(low);
            break;
        }
        const result = results[index];
        if (result.snippet.length < group.result.snippet.length || variants.some(([snippet], i) => (result.additional_snippets?.[i]?.snippet.length ?? 0) < snippet.length))
            snippetsTruncated = true;
    }
    // Date declarations enrich already admitted URLs. Missing preview metadata is
    // recoverable from the attributed search snapshot, subject to retention limits.
    let datesOmitted = false;
    for (const [index, original] of results.entries()) {
        const dates = unique.get(identity(original.url)).dates;
        if (!dates.length)
            continue;
        results[index] = { ...original, date_evidence: dates };
        if (JSON.stringify(build(true)).length > options.budget) {
            results[index] = original;
            datesOmitted = true;
        }
    }
    if (datesOmitted) {
        options.extras.date_evidence_omitted = true;
    }
    for (const [index, original] of results.entries()) {
        const contexts = unique.get(identity(original.url)).contexts;
        if (!contexts.length)
            continue;
        const source_id = contexts.find(context => context.source_indices.includes(0))?.id;
        results[index] = { ...original, ...(source_id ? { source_id } : {}), source_context: contexts };
        if (JSON.stringify(build(true)).length > options.budget) {
            results[index] = original;
            options.extras.source_context_omitted = true;
        }
    }
    return { details: build(false), admitted: results };
}
const ATOM_PARSER = new XMLParser({
    ignoreAttributes: false,
    parseAttributeValue: false,
    parseTagValue: false,
    processEntities: false,
    trimValues: false,
});
function atomText(value) {
    return typeof value === "string" ? decodeEntities(value) : "";
}
function atomContent(entry) {
    const content = entry.content;
    const encoded = typeof content === "object" && content !== null && !Array.isArray(content)
        ? content["#text"]
        : content;
    const decoded = atomText(encoded);
    const authored = decoded.match(/<!-- SC_OFF -->([\s\S]*?)<!-- SC_ON -->/i)?.[1] ?? decoded;
    const withLinks = authored.replace(new RegExp(`<a\\b${ATTRS}href=(?:"([^"]*)"|'([^']*)')${ATTRS}>([\\s\\S]*?)<\\/a>`, "gi"), (_match, doubleQuoted, singleQuoted, inner) => {
        const href = decodeEntities(doubleQuoted || singleQuoted || "");
        const label = reduceDocument(inner) || href;
        if (!/^https?:\/\//i.test(href) && !href.startsWith("/"))
            return label;
        return `[${label}](${href})`;
    });
    return reduceDocument(withLinks);
}
function entryLink(entry) {
    const links = Array.isArray(entry.link) ? entry.link : [entry.link];
    for (const link of links) {
        if (typeof link !== "object" || link === null || Array.isArray(link))
            continue;
        const href = link["@_href"];
        if (typeof href === "string" && /^https?:\/\//i.test(href))
            return href;
    }
    return undefined;
}
export function parseRedditAtom(raw) {
    if (raw.length > MAX_RESPONSE_BYTES) {
        throw new Error(`Reddit Atom response exceeds ${MAX_RESPONSE_BYTES} bytes`);
    }
    if (/<!DOCTYPE|<!ENTITY/i.test(raw)) {
        throw new Error("Reddit Atom document declarations are not allowed");
    }
    const validation = XMLValidator.validate(raw, {
        allowBooleanAttributes: false,
    });
    if (validation !== true)
        throw new Error("Reddit Atom response is invalid XML");
    const parsed = ATOM_PARSER.parse(raw);
    const rawEntries = parsed.feed?.entry;
    const entries = Array.isArray(rawEntries)
        ? rawEntries
        : rawEntries
            ? [rawEntries]
            : [];
    const post = entries.find((entry) => String(entry.id).startsWith("t3_"));
    if (!post)
        throw new Error("Reddit Atom response contains no public post entry");
    const title = atomText(post.title).trim();
    const postBody = atomContent(post);
    if (!title || !postBody) {
        throw new Error("Reddit Atom response contains no usable public post signal");
    }
    const author = atomText(post.author?.name).trim();
    const comments = entries
        .filter((entry) => String(entry.id).startsWith("t1_"))
        .map((entry) => ({
        author: atomText(entry.author?.name).trim() || "unknown author",
        body: atomContent(entry),
        link: entryLink(entry),
    }))
        .filter((entry) => entry.body.length > 0);
    const sections = [
        `# ${title}`,
        ...(author ? [`Posted by ${author}`] : []),
        postBody,
        `# Comments — bounded public Atom surface (${comments.length} returned; reply hierarchy unavailable)`,
        ...comments.flatMap((comment) => [
            `## ${comment.author}`,
            comment.body,
            ...(comment.link ? [`[comment permalink](${comment.link})`] : []),
        ]),
    ];
    return { text: sections.join("\n\n"), returnedComments: comments.length };
}
function visibleText(value) {
    return value
        .replace(/\r\n?/g, "\n")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}
function selectRenderedText(rendered) {
    const reduced = reduceDocument(rendered.html);
    const visible = visibleText(rendered.visibleText);
    const visibleSignal = visible.replace(/\s/g, "").length;
    const reducedSignal = reduced.replace(/\s/g, "").length;
    if (visibleSignal >= 1_000 &&
        reducedSignal < 1_000 &&
        // The frozen Swagger witness reduces 1,794 visible characters to 820
        // because its operation descriptions live in buttons. At this bounded
        // size the visible surface is both materially richer and still usable.
        reducedSignal < visibleSignal * 0.6) {
        return { text: visible, extraction: "visible_text" };
    }
    return { text: reduced, extraction: "reducer" };
}
function documentInput(text, metadata, links = [], linksTruncated = false, format) {
    const sparse = metadata.sparse ?? text.length < SPARSE_READ_CHARS;
    const boundedOutline = format === "literal" ? undefined : boundOutline(readHeadings(text).filter((heading) => heading.level <= 3).map((heading) => heading.title));
    const documentMetadata = {
        url: metadata.url,
        content_type: metadata.contentType,
        acquisition: metadata.acquisition,
        rendered: metadata.acquisition === "rendered",
        ...(metadata.finalUrl ? { final_url: metadata.finalUrl } : {}),
        ...(metadata.settled === undefined ? {} : { settled: metadata.settled }),
        ...(metadata.extraction ? { extraction: metadata.extraction } : {}),
        ...(metadata.warning ? { warning: metadata.warning } : {}),
        ...(metadata.recoveryReason
            ? { recovery_reason: metadata.recoveryReason }
            : {}),
        ...(metadata.partial ? { partial: true } : {}),
        ...(metadata.sourceTruncated ? { source_truncated: true } : {}),
        ...(metadata.returnedComments === undefined
            ? {}
            : { returned_comments: metadata.returnedComments }),
        ...(metadata.replyHierarchy
            ? { reply_hierarchy: metadata.replyHierarchy }
            : {}),
        ...(sparse ? { sparse: true } : {}),
        ...(boundedOutline?.outline.length ? { outline: boundedOutline.outline } : {}),
        ...(boundedOutline?.truncated ? { outline_truncated: true } : {}),
        ...(metadata.pdf ? { pdf: metadata.pdf } : {}),
        ...(metadata.github ? { github: metadata.github } : {}),
        ...(metadata.provider ? { provider: metadata.provider, completeness: "not_established" } : {}),
        ...(metadata.pageMetadata ? { page_metadata: metadata.pageMetadata } : {}),
        ...(metadata.media && (metadata.media.items.length || metadata.media.truncated) ? { media: metadata.media } : {}),
    };
    return { text, ...(format ? { format } : {}), metadata: documentMetadata, links, linksTruncated };
}
function readDetails(text, metadata, input, store, links = [], linksTruncated = false) {
    return store.acquire(documentInput(text, metadata, links, linksTruncated), input);
}
function htmlDetails(html, full, metadata, input, store) {
    metadata = { ...metadata, pageMetadata: full.pageMetadata, media: full.media };
    const main = input.content_mode === "full" || store.prefersFullHtml ? { html, method: "reducer" } : mainContent(html);
    if (main.method !== "reducer") {
        const selected = prepareHtml(main.html, full.baseUrl);
        const text = reduceDocument(selected.html);
        if (text.length >= 200 && text.length < full.text.length * 0.95) {
            return store.acquire(documentInput(text, { ...metadata, extraction: main.method }, full.links, full.linksTruncated), input, documentInput(full.text, { ...metadata, extraction: "reducer" }, full.links, full.linksTruncated), input.content_mode === undefined);
        }
    }
    return readDetails(full.text, { ...metadata, extraction: "reducer" }, input, store, full.links, full.linksTruncated);
}
async function renderedDetails(renderer, targetUrl, resultUrl, recoveryReason, input, store, signal) {
    if (!renderer)
        throw new ReadRecoverable("web renderer is unavailable");
    const acquired = await renderer.render(targetUrl, signal);
    signal?.throwIfAborted();
    if (htmlObstacle(acquired.html))
        throw new ReadRecoverable("content_blocked: browser still shows a challenge; use another source");
    const prepared = prepareHtml(acquired.html, acquired.finalUrl, acquired.linkHeader, true, store.crawlLinks);
    const selected = selectRenderedText({ ...acquired, html: prepared.html });
    const metadata = {
        url: resultUrl,
        contentType: "text/html; rendered=true",
        acquisition: "rendered",
        finalUrl: acquired.finalUrl,
        settled: acquired.settled,
        extraction: selected.extraction,
        pageMetadata: prepared.pageMetadata,
        media: prepared.media,
        recoveryReason,
        warning: acquired.warning,
    };
    if (selected.extraction === "reducer")
        return htmlDetails(acquired.html, { ...prepared, text: selected.text }, metadata, input, store);
    return readDetails(selected.text, metadata, input, store, prepared.links, prepared.linksTruncated);
}
function boundOutline(titles) {
    const outline = [];
    let remaining = DEFAULT_READ_CHARS;
    let truncated = false;
    for (const title of titles) {
        if (remaining === 0) {
            truncated = true;
            break;
        }
        const bounded = title.slice(0, remaining);
        outline.push(bounded);
        remaining -= bounded.length;
        if (bounded.length < title.length) {
            truncated = true;
            break;
        }
    }
    return { outline, truncated };
}
function normalizedMediaType(contentType) {
    return contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}
function isKnownBinaryMediaType(mediaType) {
    return (/^(image|audio|video|font)\//.test(mediaType) ||
        [
            "application/zip",
            "application/x-zip-compressed",
            "application/gzip",
            "application/x-gzip",
            "application/x-tar",
            "application/x-7z-compressed",
            "application/x-7z",
            "application/vnd.rar",
            "application/x-rar",
            "application/x-rar-compressed",
        ].includes(mediaType));
}
/** Inspect five bytes without a second request or losing the original byte budget. */
async function sniffPdf(response) {
    const reader = response.body?.getReader();
    if (!reader)
        return { response, pdf: false };
    const chunks = [];
    let length = 0;
    let ended = false;
    try {
        while (length < 5) {
            const chunk = await reader.read();
            if (chunk.done) {
                ended = true;
                break;
            }
            chunks.push(chunk.value);
            length += chunk.value.byteLength;
        }
    }
    catch (error) {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
        throw error;
    }
    const prefix = new Uint8Array(5);
    let written = 0;
    for (const chunk of chunks) {
        const part = chunk.subarray(0, 5 - written);
        prefix.set(part, written);
        written += part.length;
        if (written === 5)
            break;
    }
    let index = 0;
    const body = new ReadableStream({
        async pull(controller) {
            try {
                if (index < chunks.length) {
                    controller.enqueue(chunks[index++]);
                    return;
                }
                if (ended) {
                    reader.releaseLock();
                    controller.close();
                    return;
                }
                const chunk = await reader.read();
                if (chunk.done) {
                    ended = true;
                    reader.releaseLock();
                    controller.close();
                }
                else
                    controller.enqueue(chunk.value);
            }
            catch (error) {
                reader.releaseLock();
                controller.error(error);
            }
        },
        async cancel(reason) { if (!ended)
            await reader.cancel(reason); reader.releaseLock(); },
    }, { highWaterMark: 0 });
    return { response: new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers }), pdf: length >= 5 && new TextDecoder().decode(prefix) === "%PDF-" };
}
async function readPdfBytes(response, signal) {
    const reader = response.body?.getReader();
    if (!reader)
        throw new Error("Empty PDF response");
    const chunks = [];
    let count = 0;
    let complete = false;
    try {
        for (;;) {
            signal?.throwIfAborted();
            const { done, value } = await reader.read();
            if (done) {
                complete = true;
                break;
            }
            count += value.byteLength;
            if (count > MAX_PDF_BYTES)
                throw new Error(`PDF response exceeds ${MAX_PDF_BYTES} bytes`);
            chunks.push(value);
        }
    }
    finally {
        if (!complete)
            await reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
    return Buffer.concat(chunks, count);
}
/** Host-side page-text acquisition used only after a direct read failed; the caller never selects it. */
async function fallbackRead(url, key, input, store, signal, endpoint = "https://api.exa.ai/contents", onSend) {
    onSend?.(true); // the request is put on the network by the next statement (the caller has just checked the abort)
    let response;
    try {
        response = await requestPaidSearch("exa", endpoint, {
            method: "POST", redirect: "error",
            headers: { "content-type": "application/json", "x-api-key": key },
            body: JSON.stringify({ urls: [url], text: true, maxAgeHours: 0, livecrawlTimeout: 10000 }),
            signal: readRequestSignal(signal),
        });
    }
    catch (error) {
        if (wasNeverSent(error))
            onSend?.(false);
        throw error;
    }
    const raw = requireComplete(await readBounded(response), "fallback contents");
    signal?.throwIfAborted();
    const payload = redactSecrets(JSON.parse(raw), [key]);
    const records = (value) => Array.isArray(value) ? value.filter((item) => item && typeof item === "object" && !Array.isArray(item)) : [];
    // Never attribute the first returned result to the requested URL by position.
    const matches = records(payload.results).filter((item) => item.id === url || item.url === url);
    if (matches.length !== 1)
        throw new Error("fallback returned no unique result for the requested URL");
    const entry = matches[0];
    if (typeof entry.url !== "string" || entry.url.length > 4096)
        throw new Error("fallback returned no usable source URL");
    assertPublicProviderUrl(new URL(entry.url));
    const statuses = records(payload.statuses).filter((item) => item.id === url || (typeof entry.id === "string" && item.id === entry.id));
    if (statuses.length > 1)
        throw new Error("fallback returned ambiguous source status");
    const status = statuses[0];
    if (status?.status !== undefined && status.status !== "success")
        throw new Error("fallback did not retrieve the requested source");
    if (typeof entry.text !== "string" || !entry.text.trim())
        throw new Error("fallback returned no page text");
    const reported = (value, limit) => typeof value === "string" ? value.slice(0, limit) : null;
    return readDetails(entry.text, {
        url, contentType: "text/markdown; representation=fallback", acquisition: "fallback", extraction: "fallback_text",
        provider: {
            received_at: new Date().toISOString(), source_url: entry.url, title: reported(entry.title, 300),
            requested_max_age_hours: 0, reported_status: reported(status?.status, 80), reported_source: reported(status?.source, 80),
            reported_crawl_time: null, reported_published_date: reported(entry.publishedDate, 100),
            freshness_verified: false, source_version: null, page_mapping: "unavailable", layout_verified: false,
        },
    }, input, store);
}
export function createWebReadTool(renderer, fetchImpl, store = new DocumentStore(), pdf, githubRead = fetchImpl ? createGitHubReader(fetchImpl) : undefined, options = {}, library) {
    options = { ...options, x: options.x && { ...options.x } };
    return defineTool({
        name: "web_read",
        label: "Read a web page",
        description: "Read a public page, PDF, GitHub file/issue/PR, Reddit/HN thread, or host-granted X post. Supply exactly one of url (new acquisition), document_id (saved snapshot), cursor (continuation), or source_id (retained document). Select text with focus, find_text, find, offsets or GitHub lines; continue with next_cursor alone. Use render=\"always\" for missing static content; explicit PDF pages support images/OCR. Reads may omit qualifications and do not establish freshness or completeness. web_crawl discovers links.",
        parameters: READ_PARAMETERS,
        execute: async (toolCallId, input, signal, _onUpdate, context) => {
            signal?.throwIfAborted();
            const result = (details) => ({ content: [{ type: "text", text: JSON.stringify(details) }], details });
            if ([input.url, input.document_id, input.cursor, input.source_id].filter((value) => value !== undefined).length !== 1)
                throw new Error("Supply exactly one of url, document_id, cursor, or source_id");
            if (input.source_id) {
                if (!library)
                    throw new Error("retained document library is unavailable");
                if (Object.keys(input).some(k => !["source_id", "anchor", "context", "pages", "text_method", "include_images", "metadata", "offset", "end_offset", "max_chars"].includes(k)))
                    throw new Error("retained sources use anchor/context, pages, images, metadata or offsets");
                return readRetainedDocument(library, { ...input, source_id: input.source_id }, signal, context);
            }
            if (input.anchor || input.context || input.text_method)
                throw new Error("anchor, context and text_method require source_id");
            if (input.metadata !== undefined) {
                if (input.metadata !== "full" || !input.document_id || Object.keys(input).some((key) => key !== "document_id" && key !== "metadata"))
                    throw new Error('metadata="full" requires document_id alone');
                return result(store.metadata(input.document_id));
            }
            validateReadSelection(input);
            if (input.ocr !== undefined && (input.ocr !== "always" || !input.url || input.content_mode || input.render === "always" || !input.pages?.length))
                throw new Error('ocr="always" requires a fresh direct URL read and explicit PDF pages; cannot combine with content_mode or render=always');
            if (input.include_images && (!input.url || input.render === "always" || !input.pages?.length || input.pages.length > MAX_PDF_IMAGE_PAGES))
                throw new Error("include_images requires a fresh direct URL read and 1–3 explicit PDF pages");
            if (input.cursor) {
                if (Object.keys(input).some((key) => key !== "cursor"))
                    throw new Error("Supply cursor alone; it binds the snapshot, selection, and budget");
                return result(store.resume(input.cursor));
            }
            if (input.document_id) {
                if (input.render || input.pages || input.content_mode)
                    throw new Error("render, pages and content_mode require a fresh URL acquisition; use full_document_id for the full page");
                return result(store.read(input.document_id, input));
            }
            let parsed;
            try {
                parsed = new URL(input.url);
            }
            catch {
                throw new Error(`Invalid URL: ${input.url}`);
            }
            assertPublicUrlShape(parsed);
            // A transport fault on the way to the page (not the caller's own abort) marks the read as one a different acquisition may recover.
            const onTheWire = (work) => work.catch((error) => {
                throw signal?.aborted || !isTransportFailure(error) ? error : new ReadRecoverable(error instanceof Error ? error.message : String(error), { cause: error });
            });
            const direct = async () => {
                const render = input.render ?? "auto";
                if (render === "always") {
                    if (input.pages)
                        throw new Error("pages cannot be combined with render=always");
                    const details = await renderedDetails(renderer, parsed.toString(), parsed.toString(), "explicit", input, store, signal);
                    signal?.throwIfAborted();
                    return result(details);
                }
                if (!fetchImpl)
                    throw new Error("public web client is unavailable");
                const reddit = redditRef(parsed.href);
                const hn = hnItemId(parsed.href);
                if ((!input.render || input.render === "auto") && !input.pages && !input.content_mode && (reddit || hn || xPostId(parsed.href) && options.x)) {
                    const acquisition = new Acquisition(readRequestSignal(signal), 6, fetchImpl);
                    const source = reddit ? await readReddit(parsed.href, acquisition) : hn ? await readHN(parsed.href, acquisition) : await readX(parsed.href, acquisition, options.x);
                    acquisition.signal.throwIfAborted();
                    return result(store.acquire(source, input));
                }
                let githubFallback = false;
                if (githubRead && input.content_mode !== "full" && !input.pages) {
                    let document;
                    try {
                        document = await githubRead(parsed.toString(), signal);
                    }
                    catch (error) {
                        signal?.throwIfAborted();
                        if (error instanceof GitHubSourceError)
                            throw error;
                        githubFallback = true;
                    }
                    signal?.throwIfAborted();
                    if (document) {
                        const source = documentInput(document.text, { url: parsed.toString(), contentType: document.literal ? "text/plain" : "text/markdown", acquisition: "static", extraction: "github_api", github: document.metadata, partial: document.metadata.complete !== true }, document.links, document.linksTruncated, document.literal ? "literal" : undefined);
                        const hasSelector = [input.find, input.focus, input.find_text, input.offset, input.end_offset, input.start_line].some((value) => value !== undefined);
                        return result(store.acquire(source, !hasSelector && document.selection ? { ...input, ...document.selection } : input));
                    }
                }
                let response = await onTheWire(fetchResponse(parsed.toString(), {
                    headers: {
                        accept: "text/html,text/plain,*/*",
                        "user-agent": USER_AGENT,
                    },
                    signal: readRequestSignal(signal),
                }, fetchImpl));
                const staticUrl = response.url || parsed.toString();
                const acquiredResponse = response;
                const discardResponse = async () => {
                    disposePublicResponse(acquiredResponse);
                    // A sniffed wrapper owns the original body's reader. Its cancellation
                    // must be joined as well as destroying the guarded transport owner.
                    if (response !== acquiredResponse)
                        await response.body?.cancel();
                };
                const contentType = response.headers.get("content-type") ?? "";
                const linkHeader = response.headers.get("link");
                const mediaType = normalizedMediaType(contentType);
                if (!response.ok) {
                    disposePublicResponse(response);
                    if (renderer && !input.pages && [403, 429].includes(response.status)) {
                        return result(await renderedDetails(renderer, staticUrl, parsed.toString(), "http_refusal", input, store, signal));
                    }
                    const failed = `Request failed: ${response.status} ${response.statusText}`;
                    throw [403, 429].includes(response.status) ? new ReadRecoverable(failed) : response.status >= 500 ? new ReadRecoverable(failed) : new Error(failed);
                }
                let isPdf = mediaType === "application/pdf";
                if (!isPdf && (mediaType === "" || mediaType === "application/octet-stream" || mediaType === "text/plain")) {
                    const sniffed = await sniffPdf(response);
                    response = sniffed.response;
                    isPdf = sniffed.pdf;
                }
                if (isPdf) {
                    if (!pdf) {
                        await discardResponse();
                        throw new Error("PDF reader unavailable; run npm run install:documents in the installed package");
                    }
                    const bytes = await readPdfBytes(response, signal);
                    const unsupportedModel = Boolean(input.include_images && context?.model && !context.model.input.includes("image"));
                    const extracted = await pdf.extract(bytes, { signal, pages: input.pages, includeImages: input.include_images === true && !unsupportedModel, forceOcr: input.ocr === "always" });
                    signal?.throwIfAborted();
                    const { text, images = [], image_omissions = [], ...pdfMetadata } = extracted;
                    const source_sha256 = createHash("sha256").update(bytes).digest("hex");
                    const declared = declaredLinks(undefined, linkHeader, staticUrl);
                    const details = readDetails(text, { url: staticUrl, contentType, acquisition: "pdf", extraction: "pdf", partial: extracted.omitted_pages > 0 || extracted.warnings.length > 0, pdf: { ...pdfMetadata, source_sha256 } }, input, store, declared.links, declared.linksTruncated);
                    if (!input.include_images)
                        return result(details);
                    // Attachment is a per-call outcome, never persisted as a snapshot guarantee.
                    details.visual = {
                        attached_pages: images.map(({ page, width, height }) => ({ page, width, height })),
                        omitted_pages: unsupportedModel ? input.pages.map((page) => ({ page, reason: "model_does_not_advertise_image_input" })) : image_omissions,
                        model_visibility: "not_verified", note: "Pi may resize or filter attached images. Text snapshot navigation does not replay images.",
                    };
                    return { details, content: [
                            { type: "text", text: JSON.stringify(details) },
                            ...images.flatMap(({ page, data, mimeType }) => [
                                { type: "text", text: `PDF page ${page}; source SHA-256 ${source_sha256}` },
                                { type: "image", data, mimeType },
                            ]),
                        ] };
                }
                if (input.pages) {
                    await discardResponse();
                    throw new Error("pages is supported only for PDF responses");
                }
                if (["application/gzip", "application/x-gzip"].includes(mediaType) || /\.xml\.gz(?:$|\?)/i.test(staticUrl)) {
                    const xml = await sitemapText(response, signal);
                    const sitemap = parseSitemap(xml, staticUrl);
                    if (!sitemap)
                        throw new Error(`web_read does not support media type ${mediaType} except sitemap XML`);
                    const declared = declaredLinks(undefined, linkHeader, staticUrl);
                    return result(readDetails(xml, { url: staticUrl, contentType: "application/xml", acquisition: "static", extraction: "reducer" }, input, store, [...declared.links, ...sitemap.links], sitemap.truncated || declared.linksTruncated));
                }
                if (isKnownBinaryMediaType(mediaType)) {
                    disposePublicResponse(response);
                    throw new Error(`web_read does not support media type ${mediaType} at ${staticUrl}`);
                }
                const body = await onTheWire(readBounded(response));
                signal?.throwIfAborted();
                const structured = /(?:json|xml)$|\+(?:json|xml)$/.test(mediaType);
                const raw = structured
                    ? requireComplete(body, `web_read ${mediaType || "structured"}`)
                    : body.text;
                if (/html/i.test(contentType) && htmlObstacle(raw)) {
                    if (!renderer)
                        throw new ReadRecoverable("content_blocked: HTML is a challenge page and no browser is available");
                    return result(await renderedDetails(renderer, staticUrl, parsed.toString(), "static_challenge", input, store, signal));
                }
                const isMarkup = /html|xml/i.test(contentType);
                const prepared = isMarkup ? prepareHtml(raw, staticUrl, linkHeader, /html/i.test(contentType), store.crawlLinks) : undefined;
                const references = prepared ?? declaredLinks(undefined, linkHeader, staticUrl);
                const text = prepared ? reduceDocument(prepared.html) : raw.trim();
                const sparse = /html/i.test(contentType) && text.length < SPARSE_READ_CHARS;
                let details;
                if (!sparse) {
                    details = /html/i.test(contentType) ? htmlDetails(raw, { ...prepared, text }, {
                        url: staticUrl, contentType, acquisition: "static", sourceTruncated: body.complete ? undefined : true,
                        ...(githubFallback ? { github: { adapter: "unavailable", fallback: "public_html" } } : {}),
                    }, input, store) : readDetails(text, {
                        url: staticUrl,
                        contentType,
                        acquisition: "static",
                        extraction: isMarkup ? "reducer" : undefined,
                        sparse: false,
                        sourceTruncated: body.complete ? undefined : true,
                    }, input, store, references.links, references.linksTruncated);
                }
                else {
                    details = await renderedDetails(renderer, staticUrl, parsed.toString(), "static_sparse", input, store, signal);
                    signal?.throwIfAborted();
                }
                return result(details);
            };
            try {
                return await direct();
            }
            catch (error) {
                // The host, never the caller, decides whether another acquisition is allowed after a failed direct read:
                // a blocked or denied read, or one that never got a page (network, DNS, timeout, 5xx); never a missing page
                // (404, 410) or a policy refusal, and never for the reads web_crawl makes.
                const social = redditRef(parsed.href) || hnItemId(parsed.href) || xPostId(parsed.href);
                if (!(error instanceof ReadRecoverable) || toolCallId === BATCH_READ_CALL_ID || social || input.pages || input.content_mode || input.ocr || input.include_images)
                    throw error;
                let key;
                try {
                    key = options.credentials ? options.credentials.exa?.() : options.exaApiKey ?? process.env.EXA_API_KEY;
                }
                catch {
                    throw error;
                }
                if (!key || !key.trim() || Buffer.byteLength(key) > 8192 || /[\0-\x1f\x7f]/.test(key))
                    throw error;
                signal?.throwIfAborted(); // Cancel stops before the fallback; any other direct failure above keeps its own error (a drained renderer's failure is not masked by the abort).
                const started = Date.now();
                let sent = false, outcome = "failed", failure;
                try {
                    assertPublicProviderUrl(parsed);
                    const details = await fallbackRead(parsed.toString(), key, input, store, signal, options.exaContentsEndpoint, (value) => { sent = value; });
                    outcome = "answered";
                    return result(details);
                }
                catch (fallbackError) {
                    if (fallbackError instanceof DocumentStorageLimitError) {
                        if (sent)
                            outcome = "answered";
                        failure = "storage_limit";
                        throw fallbackError;
                    }
                    failure = signal?.aborted ? "aborted" : compactFailure(fallbackError, [key]);
                    signal?.throwIfAborted();
                    throw error;
                }
                finally {
                    // Written on every exit, so a billed request is logged even when the caller aborted or storage refused the answer.
                    appendUsage(options.usageLog, [{ v: 1, type: "read_fallback", ts: new Date().toISOString(), call_id: toolCallId, tool: "web_read", backend: "exa", kind: "paid", sent, outcome, ms: Date.now() - started, ...(failure ? { failure } : {}) }]);
                }
            }
        },
    });
}

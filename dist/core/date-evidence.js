// Provider declarations, not independently verified page metadata. Exact mappings only:
// https://exa.ai/docs/exa-spec.yaml — publishedDate: estimated creation date from HTML.
// https://docs.parallel.ai/api-reference/search-beta/search.md — publish date of webpage.
// https://docs.tavily.com/documentation/api-reference/endpoint/search — published OR updated.
// https://api-dashboard.search.brave.com/api-reference/web/search/get — page_age: published OR modified.
// No provider modification-only field has been established. PageMetadata has separate,
// source-declared published_time/modified_time; those meanings must not leak into this API.
const MAX_CLAIMS = 16, MAX_FIELD = 128, MAX_VALUE = 256;
const DATE_FIELD = /(?:^|_)(?:date|time|timestamp|published|modified|updated|created|age|fetched)(?:_|$)/;
/** Validate a deliberately narrow ISO subset before Date.parse can normalize rollover dates.
 * Date-only and zone-less timestamps retain their precision/zone; they never acquire UTC.
 * Unsupported representations are retained as invalid, not silently discarded.
 */
function parse(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})?)?$/.exec(value.trim());
    if (!match)
        return { invalid: true };
    const [, year, month, day, hour, minute, second, , zone] = match;
    const y = Number(year), m = Number(month), d = Number(day);
    const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (m < 1 || m > 12 || d < 1 || d > days[m - 1])
        return { invalid: true };
    if (hour === undefined)
        return { parsed: value.trim() }; // A calendar date, not midnight UTC.
    if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59)
        return { invalid: true };
    if (zone && zone !== "Z" && (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4)) > 59))
        return { invalid: true };
    // RFC 3339 -00:00 declares an unknown offset, not a known UTC instant.
    if (!zone || zone === "-00:00")
        return {};
    const instant = Date.parse(value.trim());
    return Number.isFinite(instant) ? { parsed: new Date(instant).toISOString() } : { invalid: true };
}
/** Bounded top-level extraction from a raw provider result; no traversal, precedence or merging.
 * Null/undefined mean missing. Arrays preserve competing declarations in order, including duplicates.
 * Clipped declarations are explicitly invalid and are never parsed. Unknown date-like fields remain
 * unspecified regardless of their spelling. Non-string declarations are invalid (no epoch guessing).
 */
export function providerDateEvidence(provider, entry) {
    const result = [];
    for (const field in entry) {
        if (!Object.hasOwn(entry, field))
            continue;
        if (result.length >= MAX_CLAIMS) {
            result.at(-1).collection_truncated = true;
            break;
        }
        const tokens = field.slice(0, MAX_FIELD).replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
        if (!DATE_FIELD.test(tokens))
            continue;
        const kind = provider === "exa" && field === "publishedDate" ||
            provider === "parallel" && field === "publish_date" ? "published" : "unspecified";
        const raw = entry[field];
        const values = Array.isArray(raw) ? raw : [raw];
        // Payload bytes are bounded by the provider reader; bound retained claims,
        // not field position, so preceding missing declarations cannot hide a date.
        for (let i = 0; i < values.length; i++) {
            if (result.length >= MAX_CLAIMS) {
                result.at(-1).collection_truncated = true;
                break;
            }
            const value = values[i];
            if (value === null || value === undefined)
                continue;
            const text = typeof value === "string" ? value :
                typeof value === "number" || typeof value === "boolean" || typeof value === "bigint" ? String(value) :
                    Array.isArray(value) ? "[unsupported array]" : `[unsupported ${typeof value}]`;
            const clipped = field.length > MAX_FIELD || text.length > MAX_VALUE;
            result.push({ kind, field: field.slice(0, MAX_FIELD), value: text.slice(0, MAX_VALUE),
                ...(clipped ? { truncated: true } : {}),
                ...(clipped || typeof value !== "string" ? { invalid: true } : parse(text)) });
        }
    }
    return result;
}

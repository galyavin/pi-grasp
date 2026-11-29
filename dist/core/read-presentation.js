/** Presentation limits apply to retained auxiliary fields, never source text. */
const OUTLINE_PREVIEW_CHARS = 1200;
const MEDIA_PREVIEW_CHARS = 2000;
/** Keep source claims/diagnostics intact; verbose navigation fields expand by ID. */
export function presentReadMetadata(metadata, continuation = false) {
    const result = { ...metadata };
    const omitted = new Set(Array.isArray(result.metadata_omitted) ? result.metadata_omitted : []);
    if (Array.isArray(result.outline)) {
        const original = result.outline;
        const preview = [];
        if (!continuation)
            for (const title of original) {
                const label = title.length > 200 ? `${title.slice(0, 199)}…` : title;
                if (preview.length >= 20 || JSON.stringify([...preview, label]).length > OUTLINE_PREVIEW_CHARS)
                    break;
                preview.push(label);
            }
        if (JSON.stringify(preview) !== JSON.stringify(original))
            omitted.add("outline");
        result.outline = preview;
    }
    if (result.media && typeof result.media === "object") {
        const media = result.media;
        if (Array.isArray(media.items) && (continuation || JSON.stringify(media).length > MEDIA_PREVIEW_CHARS)) {
            const retained = media.retained_items ?? media.items.length;
            const items = [];
            if (!continuation)
                for (const [index, item] of media.items.entries()) {
                    // A caption/alt can be the only textual evidence for an SVG/chart.
                    const preview = { index, kind: item.kind, ...(item.alt ? { alt: item.alt } : {}), ...(item.caption ? { caption: item.caption } : {}) };
                    if (JSON.stringify({ ...media, items: [...items, preview], retained_items: retained, references_omitted: true, preview_truncated: items.length + 1 < retained }).length > MEDIA_PREVIEW_CHARS)
                        break;
                    items.push(preview);
                }
            result.media = { ...media, items, retained_items: retained, references_omitted: true, preview_truncated: items.length < retained };
            omitted.add("media");
        }
    }
    if (omitted.size)
        result.metadata_omitted = [...omitted];
    // Clone only the presented fields, preserving snapshot ownership without
    // copying retained outlines/references that this response omits.
    return structuredClone(result);
}
/** Crawl fallback removes previews, while preserving all source identity and diagnostics. */
export function omitReadBody(response) {
    const { text: _text, spans: _spans, line_spans: _lines, outline: _outline, offset: _offset, chars: _chars, total_chars: _total, total_lines: _totalLines, link_count: _links, next_cursor: _cursor, next_offset: _next, truncated: _truncated, format: _format, find: _find, find_text: _literal, case_sensitive: _case, focus: _focus, matches: _matches, selected_matches: _selected, selection_limit: _limit, selection_truncated: _limited, selection: _selection, 
    // These optional presentation facts expand through metadata="full".
    // acquisition already owns the derived rendered flag; source hashes,
    // provider dates, warnings and all adverse statuses stay in the row.
    content_type: _type, rendered: _rendered, acquired_at: _time, metadata_omitted: _metadata, ...result } = response;
    const compact = presentReadMetadata(result, true);
    delete compact.metadata_omitted;
    return { ...compact, output_omitted: true, output_omission_reason: "aggregate_output_limit" };
}

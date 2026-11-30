/** Search freshness windows in days. */
export const FRESHNESS_DAYS = { day: 1, week: 7, month: 30, year: 365 };
/** One declared date, clipped to 100 characters. */
export function declaredDate(kind, field, value) {
    return { kind, field, value: value.slice(0, 100), ...(value.length > 100 ? { truncated: true } : {}) };
}
/** Parent and thread ids that records cite but the returned document does not contain. */
export function recordMissingContext(source, ids) {
    source.metadata.missing_parent_ids = [...new Set(source.records.flatMap(r => r.parent_id && !ids.has(r.parent_id) ? [r.parent_id] : []))];
    source.metadata.missing_thread_ids = [...new Set(source.records.flatMap(r => r.thread_id && !ids.has(r.thread_id) ? [r.thread_id] : []))];
}
/** Carry only observed identity/relationships, never inferred author or stance. */
export function sourceContext(record) {
    const { id, kind, representation, author, author_id, parent_id, thread_id, referenced_ids, references } = record;
    const context = { ...(id ? { id } : {}), ...(kind ? { kind } : {}), ...(representation ? { representation } : {}), ...(author ? { author } : {}), ...(author_id ? { author_id } : {}), ...(parent_id ? { parent_id } : {}), ...(thread_id ? { thread_id } : {}),
        ...(referenced_ids?.length ? { referenced_ids } : {}), ...(references?.length ? { references } : {}) };
    return Object.keys(context).length ? context : undefined;
}
/** Labels live outside authored bodies; all offsets refer to this immutable text. */
export function recordDocument(records, target, metadata) {
    const byId = new Map();
    for (const record of records) {
        const same = byId.get(record.id) ?? [];
        same.push(record);
        byId.set(record.id, same);
    }
    const priorityIds = target === undefined ? [] : [target], visited = new Set(priorityIds);
    // Keep exact target and already-observed ancestry/quote context ahead of
    // unrelated replies. This is ordering of observations, never inferred text.
    for (let i = 0; i < priorityIds.length && i < 200; i++)
        for (const record of byId.get(priorityIds[i]) ?? []) {
            for (const id of [record.parent_id, ...(record.referenced_ids ?? []), record.thread_id])
                if (id && !visited.has(id)) {
                    visited.add(id);
                    priorityIds.push(id);
                }
        }
    const ordered = [...priorityIds.flatMap(id => byId.get(id) ?? []), ...records.filter(r => !visited.has(r.id))];
    let text = "";
    const spans = [];
    const links = [], seenLinks = new Set();
    let linkBytes = 0, linksTruncated = false;
    const retainLink = (url, label) => {
        if (seenLinks.has(url))
            return;
        const link = { url, text: label.slice(0, 300), kind: 'link' }, bytes = JSON.stringify(link).length;
        if (links.length >= 1000 || linkBytes + bytes > 60000) {
            linksTruncated = true;
            return;
        }
        seenLinks.add(url);
        links.push(link);
        linkBytes += bytes;
    };
    for (const record of ordered.slice(0, 200)) {
        const markdown = record.representation.startsWith('reddit_') || /^hn_(?:html|index)(?:;|$)/.test(record.representation);
        retainLink(record.url, record.title ?? record.id);
        if (markdown)
            for (const match of record.text.matchAll(/(?<!\\)\[((?:\\.|[^\]\\\n])*)\]\((https?:\/\/[^\s)]+|\/[^\s)]*)\)/g)) {
                try {
                    retainLink(new URL(match[2], record.url).href, match[1].replace(/\\([\\\[\]])/g, '$1'));
                }
                catch { }
            }
        if (text)
            text += "\n\n";
        const start = text.length;
        text += `## ${record.kind} ${record.id}\n\n`;
        if (record.title)
            text += `### ${record.title}\n\n`;
        text += `Source: ${record.url}\nRepresentation: ${record.representation}`;
        if (record.author)
            text += `\nAuthor: ${record.author}`;
        if (record.author_id)
            text += `\nAuthor ID: ${record.author_id}`;
        if (record.parent_id)
            text += `\nParent: ${record.parent_id}`;
        if (record.thread_id)
            text += `\nThread: ${record.thread_id}`;
        if (record.references?.length)
            text += `\nReferences: ${JSON.stringify(record.references)}`;
        if (record.date_evidence?.length)
            text += `\nDate declarations: ${JSON.stringify(record.date_evidence)}`;
        text += "\n\n";
        const bodyStart = text.length;
        text += record.text;
        const quotes = [];
        // These adapters prepare Markdown. A > inside fenced code is code;
        // plain API text from other providers has no established quotation syntax.
        if (markdown) {
            let fence;
            for (const match of record.text.matchAll(/[^\n]*(?:\n|$)/g)) {
                const marker = /^[ \t]*(`{3,}|~{3,})/.exec(match[0])?.[1];
                if (marker) {
                    if (!fence)
                        fence = marker;
                    else if (marker[0] === fence[0] && marker.length >= fence.length)
                        fence = undefined;
                    continue;
                }
                if (!fence && /^[ \t]*>/.test(match[0]))
                    quotes.push({ start: bodyStart + match.index, end: bodyStart + match.index + match[0].length });
            }
        }
        const { text: _body, ...identity } = record;
        spans.push({ ...identity, start, end: text.length, role: record.id === target ? "target" : "context", quotes });
    }
    return { text, records: spans, links, ...(linksTruncated ? { linksTruncated: true } : {}), metadata: { ...metadata, ...(target === undefined ? {} : { target_id: target, target_available: byId.has(target) }), ...(records.length > 200 ? { source_truncated: true } : {}) } };
}

import { load } from "cheerio";
import { Acquisition, sourceText } from "./acquisition.js";
import { htmlBody } from "./html-body.js";
import { recordDocument } from "./source-records.js";
import { providerDateEvidence } from "./date-evidence.js";
const ORIGIN = 'https://news.ycombinator.com';
const numeric = (id) => !!id && /^[1-9]\d{0,24}$/.test(id);
const permalink = (id) => `${ORIGIN}/item?id=${id}`;
export function hnItemId(raw) {
    try {
        const url = new URL(raw);
        if (url.hostname !== 'news.ycombinator.com' || url.port || url.username || url.password || !/^https?:$/.test(url.protocol) || url.pathname !== '/item' || url.searchParams.getAll('id').length !== 1)
            return;
        const id = url.searchParams.get('id');
        return numeric(id) ? id : undefined;
    }
    catch {
        return;
    }
}
/** The fragment names an exact comment, not an interchangeable story URL. */
export function hnTargetId(raw) {
    const page = hnItemId(raw);
    if (!page)
        return;
    const fragment = new URL(raw).hash.slice(1);
    return numeric(fragment) ? fragment : page;
}
/** Literal > indicators stay visible but unclassified; HTML blockquotes own quotes. */
export function hnBody(html) {
    const $ = load(html, {}, false);
    $('a[href]').each((_, anchor) => {
        try {
            const url = new URL($(anchor).attr('href'), ORIGIN);
            if (/^https?:$/.test(url.protocol))
                $(anchor).attr('href', url.href);
        }
        catch { }
    });
    $.root().find('*').addBack().contents().each((_, node) => {
        if (node.type === 'text' && !$(node).parents('pre,code').length)
            node.data = node.data.replace(/`/g, '\\`').replace(/(^|\n)([ \t]*)([>#])/g, '$1$2\\$3');
    });
    return htmlBody($.root().html() ?? '');
}
/** Unhighlighted index declarations; highlights and ranking are not authored text. */
export function parseHNSearch(value, type, page = 0) {
    const data = value;
    if (!data || !Array.isArray(data.hits) || !Number.isSafeInteger(data.page) || data.page !== page ||
        !Number.isSafeInteger(data.nbPages) || data.nbPages < 0 || !Number.isSafeInteger(data.nbHits) || data.nbHits < 0 ||
        data.nbHits < data.hits.length || (data.hits.length > 0 && page >= data.nbPages) ||
        (!data.hits.length && (data.nbHits > 0 || data.nbPages > 1)))
        throw new Error('hn_index_schema_changed: missing or inconsistent search envelope');
    const records = [];
    let incomplete = data.hits.length > 200;
    for (const hit of data.hits.slice(0, 200)) {
        const tag = type === 'stories' ? 'story' : 'comment';
        if (!hit || typeof hit !== 'object' || typeof hit.objectID !== 'string' || !numeric(hit.objectID) || !Array.isArray(hit._tags) || !hit._tags.includes(tag) || hit._tags.includes(tag === 'story' ? 'comment' : 'story')) {
            incomplete = true;
            continue;
        }
        const raw = type === 'stories' ? hit.story_text : hit.comment_text;
        if (raw !== null && raw !== undefined && typeof raw !== 'string') {
            incomplete = true;
            continue;
        }
        const title = type === 'stories' ? hit.title : hit.story_title;
        if (title !== null && title !== undefined && typeof title !== 'string') {
            incomplete = true;
            continue;
        }
        const itemId = (value) => typeof value === 'string' && numeric(value) ? value : typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? String(value) : undefined;
        const parent = itemId(hit.parent_id), thread = type === 'stories' ? hit.objectID : itemId(hit.story_id);
        // created_at is the item's index-declared creation date. updated_at is an
        // index update declaration, not established as an authored-body edit date.
        const dates = providerDateEvidence('hn_index', hit).map(date => ({ ...date, field: 'hn_index.' + date.field,
            ...(date.field === 'created_at' ? { kind: 'published' } : {}),
            ...(date.field === 'created_at_i' && Number.isSafeInteger(hit.created_at_i) && hit.created_at_i >= 0 && hit.created_at_i <= 253402300799 ? { kind: 'published', invalid: undefined, parsed: new Date(hit.created_at_i * 1000).toISOString() } : {}) }));
        records.push({ id: 'hn_' + hit.objectID, url: permalink(hit.objectID), kind: type === 'stories' ? 'post' : 'comment', representation: 'hn_index', text: hnBody(raw ?? ''),
            ...(title ? { title: load(title.replace(/</g, '&lt;').replace(/>/g, '&gt;'), {}, false).text().trim().slice(0, 300) } : {}),
            ...(typeof hit.author === 'string' && hit.author ? { author: hit.author.slice(0, 100) } : {}),
            ...(parent && parent !== hit.objectID ? { parent_id: 'hn_' + parent } : {}), ...(thread ? { thread_id: 'hn_' + thread } : {}),
            ...(dates.length ? { date_evidence: dates } : {}) });
    }
    if (data.hits.length && !records.length)
        throw new Error('hn_index_schema_changed: no recognizable requested items');
    return { records, incomplete, next: page + 1 < data.nbPages };
}
export async function searchHN(query, selection, limit, scope, freshness) {
    const records = [];
    let incomplete = false, next = false;
    const now = Math.floor(Date.now() / 1000);
    for (let page = 0; page < (selection.pages ?? 1); page++) {
        if (!scope.remaining) {
            incomplete = true;
            break;
        }
        const url = new URL('https://hn.algolia.com/api/v1/search');
        url.searchParams.set('query', query);
        url.searchParams.set('tags', selection.type === 'stories' ? 'story' : 'comment');
        url.searchParams.set('hitsPerPage', String(limit));
        url.searchParams.set('page', String(page));
        if (freshness)
            url.searchParams.set('numericFilters', `created_at_i>=${now - ({ day: 1, week: 7, month: 30, year: 365 }[freshness]) * 86400},created_at_i<=${now}`);
        let parsed;
        try {
            parsed = parseHNSearch(JSON.parse(await sourceText(await scope.fetch(url.href, { headers: { accept: 'application/json' } }))), selection.type, page);
        }
        catch (error) {
            if (!records.length || scope.signal.aborted)
                throw error;
            incomplete = true;
            break;
        }
        records.push(...parsed.records);
        incomplete ||= parsed.incomplete;
        next = parsed.next;
        if (!next || records.length >= limit)
            break;
    }
    return { records: records.slice(0, limit), incomplete: incomplete || next || records.length > limit };
}
function linkedId(href, page) {
    if (!href)
        return;
    try {
        const url = new URL(href, page);
        if (url.origin !== ORIGIN)
            return;
        if (href.startsWith('#'))
            return numeric(url.hash.slice(1)) ? url.hash.slice(1) : undefined;
        return hnItemId(url.href);
    }
    catch {
        return;
    }
}
function headerLink($, header, label) {
    return header.find('a').filter((_, a) => $(a).text().trim() === label).first().attr('href');
}
export function parseHNPage(html, page, targetId = hnItemId(page)) {
    const pageId = hnItemId(page);
    if (!pageId)
        throw new Error('Invalid HN item URL');
    const $ = load(html), root = $('table.fatitem').first(), rootRow = root.find('tr.athing').first();
    if (rootRow.attr('id') !== pageId)
        throw new Error('hn_schema_changed: requested item markup missing or changed');
    const title = root.find('.titleline').first();
    const rootKind = title.length ? 'post' : 'comment';
    const rootHeader = root.find(rootKind === 'post' ? '.subtext' : '.comhead').first();
    const contextHref = headerLink($, rootHeader, 'context');
    const thread = rootKind === 'post' ? pageId : contextHref ? hnItemId(new URL(contextHref, page).href) : undefined;
    const rows = $('table.comment-tree tr.athing.comtr').toArray();
    const nodes = new Map([[pageId, root]]);
    for (const row of rows) {
        const id = $(row).attr('id');
        if (numeric(id) && !nodes.has(id))
            nodes.set(id, $(row));
    }
    const parentOf = (node, id) => {
        const header = node.find('.comhead,.subtext').first();
        const declared = linkedId(headerLink($, header, 'parent'), page);
        // The zero-width indentation declares a direct reply to this page's root.
        const parent = declared ?? (id !== pageId && node.find('td.ind img').first().attr('width') === '0' ? pageId : undefined);
        return parent !== id ? parent : undefined;
    };
    const priority = targetId && nodes.has(targetId) ? [targetId] : [];
    const seen = new Set(priority);
    for (let i = 0; i < priority.length && i < 200; i++) {
        const parent = parentOf(nodes.get(priority[i]), priority[i]);
        if (parent && nodes.has(parent) && !seen.has(parent)) {
            seen.add(parent);
            priority.push(parent);
        }
    }
    if (!seen.has(pageId)) {
        seen.add(pageId);
        priority.push(pageId);
    }
    const ids = [...priority, ...[...nodes.keys()].filter(id => !seen.has(id))];
    const records = ids.slice(0, 200).flatMap((id) => {
        const node = nodes.get(id), kind = id === pageId ? rootKind : 'comment';
        const body = kind === 'post' ? root.find('.toptext').first() : node.find('.commtext').first();
        const text = hnBody(body.html() ?? '');
        if (kind === 'comment' && !text)
            return [];
        const authoredTitle = kind === 'post' ? title.find('a').first().text().trim() : undefined;
        if (kind === 'post' && !authoredTitle && !text)
            return [];
        const header = id === pageId ? rootHeader : node.find('.comhead').first(), author = header.find('.hnuser').first().text().trim();
        const declared = header.find('.age').first().attr('title'), parent = parentOf(node, id);
        return [{ id: 'hn_' + id, url: permalink(id), kind, representation: 'hn_html', text,
                ...(authoredTitle ? { title: authoredTitle.slice(0, 300) } : {}), ...(author ? { author: author.slice(0, 100) } : {}),
                ...(parent ? { parent_id: 'hn_' + parent } : {}), ...(thread ? { thread_id: 'hn_' + thread } : {}),
                ...(declared ? { date_evidence: [{ kind: 'published', field: 'hn.age.title', value: declared.slice(0, 100), ...(declared.length > 100 ? { truncated: true } : {}) }] } : {}) }];
    });
    let article, next;
    try {
        const href = title.find('a').first().attr('href');
        if (href) {
            const url = new URL(href, page);
            if (/^https?:$/.test(url.protocol) && !url.username && !url.password && url.href !== permalink(pageId))
                article = url.href;
        }
    }
    catch { }
    try {
        const href = $('a.morelink').first().attr('href');
        if (href) {
            const url = new URL(href, page);
            if (url.origin === ORIGIN && hnItemId(url.href) === pageId && /^[1-9]\d{0,5}$/.test(url.searchParams.get('p') ?? ''))
                next = url.href;
        }
    }
    catch { }
    return { records, ...(article ? { article } : {}), ...(next ? { next } : {}), incomplete: nodes.size > 200 || records.length < Math.min(nodes.size, 200) };
}
export async function readHN(url, scope) {
    const targetId = hnTargetId(url);
    if (!targetId)
        throw new Error('Invalid HN item URL');
    const initial = new URL(url), target = 'hn_' + targetId;
    const records = [], observed = new Set(), attempted = new Set(), failures = [], articles = new Set();
    let incomplete = false, next;
    const capture = async (page, required = false) => {
        attempted.add(page);
        try {
            const parsed = parseHNPage(await sourceText(await scope.fetch(page, { headers: { accept: 'text/html' } })), page, targetId);
            for (const record of parsed.records) {
                const key = JSON.stringify(record);
                if (!observed.has(key)) {
                    observed.add(key);
                    records.push(record);
                }
            }
            incomplete ||= parsed.incomplete;
            if (parsed.article)
                articles.add(parsed.article);
            return parsed.next;
        }
        catch (error) {
            scope.signal.throwIfAborted();
            if (required)
                throw error;
            failures.push(error instanceof Error ? error.message.slice(0, 200) : 'HN context unavailable');
        }
    };
    initial.hash = '';
    initial.protocol = 'https:';
    next = await capture(initial.href, true);
    while (!records.some(r => r.id === target) && next && scope.remaining && !attempted.has(next))
        next = await capture(next);
    if (!records.some(r => r.id === target))
        throw new Error('hn_target_unavailable: exact item body/title was not returned in acquired pages');
    let parent = records.find(r => r.id === target)?.parent_id;
    const parents = new Set();
    while (parent && !parents.has(parent) && scope.remaining) {
        parents.add(parent);
        if (!records.some(r => r.id === parent))
            await capture(permalink(parent.slice(3)));
        parent = records.find(r => r.id === parent)?.parent_id;
    }
    const source = recordDocument(records, target, { url, acquisition: 'hn_public', extraction: 'hn_records', partial: true, source_version_verified: false,
        ...(incomplete || next ? { source_truncated: true } : {}), acquisition_requests: scope.used, acquisition_limit: scope.maximum,
        ...(failures.length ? { context_failures: failures } : {}) });
    const ids = new Set(source.records.map(r => r.id));
    source.metadata.observed_records = new Set(records.map(r => r.id)).size;
    source.metadata.returned_records = ids.size;
    source.metadata.missing_parent_ids = [...new Set(source.records.flatMap(r => r.parent_id && !ids.has(r.parent_id) ? [r.parent_id] : []))];
    source.metadata.missing_thread_ids = [...new Set(source.records.flatMap(r => r.thread_id && !ids.has(r.thread_id) ? [r.thread_id] : []))];
    if (articles.size)
        source.metadata.article_urls = [...articles];
    for (const article of articles)
        if (!source.links.some(link => link.url === article)) {
            const link = { url: article, text: 'Original article', kind: 'link' };
            if (source.links.length >= 1000 || source.links.reduce((bytes, item) => bytes + JSON.stringify(item).length, 0) + JSON.stringify(link).length > 60000)
                source.linksTruncated = true;
            else
                source.links.push(link);
        }
    return source;
}

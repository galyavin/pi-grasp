import { load } from "cheerio";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { Acquisition, sourceText } from "./acquisition.js";
import { recordDocument } from "./source-records.js";
import { htmlBody as redditBody } from "./html-body.js";
export { htmlBody as redditBody } from "./html-body.js";
const AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36";
const HEADERS = { "user-agent": AGENT, accept: "text/html" };
export function redditRef(raw) {
    try {
        const u = new URL(raw);
        if (!['reddit.com', 'www.reddit.com'].includes(u.hostname) || u.username || u.password || !/^https?:$/.test(u.protocol))
            return;
        const m = /^\/r\/([A-Za-z0-9_]{1,32})\/comments\/([a-z0-9]+)(?:\/([^/]+))?(?:\/([a-z0-9]+))?\/?$/i.exec(u.pathname);
        if (!m)
            return;
        return { subreddit: m[1], post: m[2].toLowerCase(), ...(m[4] ? { comment: m[4].toLowerCase() } : {}) };
    }
    catch {
        return;
    }
}
export function redditIdentity(url) {
    const ref = redditRef(url);
    return ref ? `reddit:${ref.comment ? 't1_' + ref.comment : 't3_' + ref.post}` : undefined;
}
export function parseRedditComments(html) {
    const $ = load(html);
    const records = [];
    $('shreddit-comment').each((_, el) => {
        const n = $(el), id = n.attr('thingid') ?? '', link = n.attr('permalink') ?? '';
        if (!/^t1_[a-z0-9]+$/i.test(id))
            return;
        const url = new URL(link, 'https://www.reddit.com').href;
        if (redditIdentity(url) !== `reddit:${id}`)
            return;
        const body = $('[id="' + id + '-post-rtjson-content"]').first();
        const text = redditBody(body.html() ?? '');
        if (!text)
            return;
        const author = n.attr('author');
        records.push({ id, url, kind: 'comment', representation: 'reddit_native', text,
            thread_id: 't3_' + redditRef(url).post,
            ...(author ? { author: author.slice(0, 100) } : {}), ...(n.attr('parentid') ? { parent_id: n.attr('parentid') } : {}),
            ...(n.attr('created') ? { date_evidence: [{ kind: 'published', field: 'reddit.created', value: n.attr('created').slice(0, 100), ...(n.attr('created').length > 100 ? { truncated: true } : {}) }] } : {}) });
    });
    return records.slice(0, 200);
}
export function parseRedditFeed(raw) {
    if (/<!DOCTYPE|<!ENTITY/i.test(raw) || XMLValidator.validate(raw) !== true)
        throw new Error('reddit_atom_invalid: malformed public feed');
    const feed = new XMLParser({ ignoreAttributes: false, parseTagValue: false, processEntities: false }).parse(raw).feed;
    if (!feed)
        throw new Error('reddit_atom_invalid: missing feed');
    const entries = Array.isArray(feed.entry) ? feed.entry : feed.entry ? [feed.entry] : [];
    return entries.slice(0, 200).flatMap((entry) => {
        if (!/^t[13]_[a-z0-9]+$/i.test(entry.id ?? ''))
            return [];
        const links = Array.isArray(entry.link) ? entry.link : [entry.link];
        const url = links.find((x) => typeof x?.['@_href'] === 'string')?.['@_href'];
        if (!url || redditIdentity(url) !== `reddit:${entry.id}`)
            return [];
        const content = typeof entry.content === 'string' ? entry.content : entry.content?.['#text'] ?? '';
        const decoded = load(String(content), {}, false).text();
        const authored = decoded.match(/<!-- SC_OFF -->([\s\S]*?)<!-- SC_ON -->/)?.[1] ?? decoded;
        const text = redditBody(authored);
        if (!text)
            return [];
        return [{ id: entry.id, url, kind: entry.id.startsWith('t1_') ? 'comment' : 'post', representation: 'reddit_atom', text,
                ...(entry.id.startsWith('t1_') ? { thread_id: 't3_' + redditRef(url).post } : {}),
                ...(typeof entry.title === 'string' ? { title: entry.title.slice(0, 300) } : {}),
                ...(entry.author?.name ? { author: String(entry.author.name).slice(0, 100) } : {}),
                date_evidence: ['published', 'updated'].flatMap(field => typeof entry[field] === 'string' ? [{ kind: field === 'published' ? 'published' : 'modified', field: 'atom.' + field, value: entry[field].slice(0, 100), ...(entry[field].length > 100 ? { truncated: true } : {}) }] : []) }];
    });
}
export function parseRedditSearch(html, type) {
    const $ = load(html), records = [], titles = [], seen = new Set();
    let declaredEmpty = false;
    $('search-telemetry-tracker').each((_, el) => {
        let ctx;
        try {
            ctx = JSON.parse($(el).attr('data-faceplate-tracking-context') ?? '');
        }
        catch {
            return;
        }
        if (ctx.action_info?.reason === 'empty' && ctx.search?.structure_type === 'search')
            declaredEmpty = true;
        if (ctx.action_info?.type !== (type === 'comments' ? 'comment' : 'post'))
            return;
        const id = type === 'comments' ? ctx.comment?.id : ctx.post?.id;
        if (typeof id !== 'string' || !/^t[13]_[a-z0-9]+$/i.test(id) || seen.has(id))
            return;
        const root = $(el).clone();
        root.find('script,style,faceplate-screen-reader-content').remove();
        const link = root.find('a[href*="/comments/"]').toArray().map(a => $(a).attr('href')).find(href => redditIdentity(new URL(href, 'https://www.reddit.com').href) === `reddit:${id}`);
        if (!link)
            return;
        seen.add(id);
        const url = new URL(link, 'https://www.reddit.com').href;
        const time = root.find('time[datetime],faceplate-timeago[ts]').first();
        const declared = time.attr('datetime') ?? time.attr('ts');
        records.push({ id, url, kind: type === 'comments' ? 'comment' : 'post', representation: 'reddit_search', text: redditBody(root.html() ?? ''),
            ...(type === 'comments' ? { thread_id: 't3_' + redditRef(url).post } : {}),
            ...(typeof ctx.comment?.parent_id === 'string' && /^t[13]_[a-z0-9]+$/i.test(ctx.comment.parent_id) ? { parent_id: ctx.comment.parent_id } : {}),
            ...(declared && /^\d{4}-\d\d-\d\d/.test(declared) ? { date_evidence: [{ kind: 'published', field: 'reddit.search_time', value: declared.slice(0, 100), ...(declared.length > 100 ? { truncated: true } : {}) }] } : {}) });
        titles.push(String(ctx.post?.title ?? '').slice(0, 300));
    });
    if (!records.length && !declaredEmpty)
        throw new Error('reddit_search_unavailable: results markup missing or changed');
    let next;
    $('faceplate-partial[src]').each((_, el) => { try {
        const u = new URL($(el).attr('src'), 'https://www.reddit.com');
        if (u.hostname === 'www.reddit.com' && /\/search\/$/.test(u.pathname) && u.searchParams.has('cursor'))
            next = u.searchParams.get('cursor') ?? undefined;
    }
    catch { } });
    return { records, titles, ...(next ? { next } : {}) };
}
export async function searchReddit(query, selection, limit, scope, freshness) {
    const records = [], titles = [];
    let cursor, incomplete = false;
    const seenCursors = new Set();
    for (let page = 0; page < (selection.pages ?? 1); page++) {
        if (!scope.remaining) {
            incomplete = true;
            break;
        }
        const path = selection.subreddit ? `/svc/shreddit/r/${selection.subreddit}/search/` : '/svc/shreddit/search/';
        const u = new URL(path, 'https://www.reddit.com');
        u.searchParams.set('q', query);
        u.searchParams.set('type', selection.type);
        u.searchParams.set('sort', 'relevance');
        if (freshness)
            u.searchParams.set('t', freshness);
        if (cursor)
            u.searchParams.set('cursor', cursor);
        let parsed;
        try {
            parsed = parseRedditSearch(await sourceText(await scope.fetch(u.href, { headers: HEADERS })), selection.type);
        }
        catch (error) {
            if (!records.length || scope.signal.aborted)
                throw error;
            incomplete = true;
            break;
        }
        records.push(...parsed.records);
        titles.push(...parsed.titles);
        cursor = parsed.next;
        if (!cursor || seenCursors.has(cursor) || records.length >= limit)
            break;
        seenCursors.add(cursor);
    }
    return { records: records.slice(0, limit), titles: titles.slice(0, limit), incomplete: incomplete || Boolean(cursor) || records.length > limit };
}
export async function readReddit(url, scope) {
    const ref = redditRef(url);
    if (!ref)
        throw new Error('Invalid Reddit source URL');
    const target = ref.comment ? 't1_' + ref.comment : 't3_' + ref.post;
    const records = [], unavailable = [], failures = [];
    const capture = async (u, native = true) => {
        try {
            const observed = native ? parseRedditComments(await sourceText(await scope.fetch(u, { headers: HEADERS }))) : parseRedditFeed(await sourceText(await scope.fetch(u, { headers: HEADERS })));
            if (native && !observed.length)
                throw new Error('reddit_native_unavailable: no comment records returned');
            records.push(...observed);
        }
        catch (error) {
            scope.signal.throwIfAborted();
            unavailable.push(native ? 'native_fragment' : 'atom');
            failures.push(error instanceof Error ? error.message.slice(0, 200) : 'source unavailable');
        }
    };
    await capture(`https://www.reddit.com/svc/shreddit/comments/r/${ref.subreddit}/t3_${ref.post}?sort=top`);
    if (ref.comment && !records.some(r => r.id === target) && scope.remaining)
        await capture(`https://www.reddit.com/svc/shreddit/comment/${target}?depth=0&subredditName=${ref.subreddit}`);
    // Atom supplies the original post and broader flat coverage; native records retain observed parentage.
    if (scope.remaining)
        await capture(`https://www.reddit.com/r/${ref.subreddit}/comments/${ref.post}/.rss`, false);
    let parent = records.find(r => r.id === target && r.representation === 'reddit_native')?.parent_id;
    const parents = new Set();
    while (parent && /^t1_[a-z0-9]+$/i.test(parent) && !parents.has(parent) && scope.remaining) {
        parents.add(parent);
        if (!records.some(r => r.id === parent && r.representation === 'reddit_native'))
            await capture(`https://www.reddit.com/svc/shreddit/comment/${parent}?depth=0&subredditName=${ref.subreddit}`);
        parent = records.find(r => r.id === parent && r.representation === 'reddit_native')?.parent_id;
    }
    if (!records.some(r => r.id === target))
        throw new Error('reddit_target_unavailable: exact public record was not returned; ' + failures.join('; '));
    const source = recordDocument(records, target, { url, acquisition: 'reddit_public', extraction: 'reddit_records', partial: true, rendered: false,
        reply_hierarchy: records.some(r => r.representation === 'reddit_native') ? 'observed_partial' : 'unavailable',
        unavailable_surfaces: unavailable, acquisition_requests: scope.used, acquisition_limit: scope.maximum });
    const ids = new Set(source.records.map(r => r.id));
    source.metadata.returned_comments = [...ids].filter(id => id.startsWith('t1_')).length;
    source.metadata.observed_comments = new Set(records.filter(r => r.kind === 'comment').map(r => r.id)).size;
    source.metadata.missing_parent_ids = [...new Set(source.records.flatMap(r => r.parent_id && !ids.has(r.parent_id) ? [r.parent_id] : []))];
    source.metadata.missing_thread_ids = [...new Set(source.records.flatMap(r => r.thread_id && !ids.has(r.thread_id) ? [r.thread_id] : []))];
    return source;
}

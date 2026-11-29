import { Acquisition, sourceText } from "./acquisition.js";
import { recordDocument } from "./source-records.js";
import { disposePublicResponse } from "./public-web.js";
// Current official schema: author_id is an expansion, not a post.fields enum.
// https://docs.x.com/x-api/posts/search-recent-posts
const FIELDS = 'created_at,conversation_id,note_post,public_metrics,text';
const EXPANSIONS = 'author_id,referenced_posts';
export function xPostId(raw) {
    try {
        const u = new URL(raw);
        if (!['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com'].includes(u.hostname) || u.username || u.password || !/^https?:$/.test(u.protocol))
            return;
        return /^\/(?:[A-Za-z0-9_]{1,15}|i\/web)\/status\/(\d{1,25})\/?$/.exec(u.pathname)?.[1];
    }
    catch {
        return;
    }
}
export function xCredential(config) {
    let key;
    try {
        key = config.credential();
    }
    catch { }
    if (!key?.trim() || Buffer.byteLength(key) > 8192 || /[\x00-\x20\x7f]/.test(key))
        throw new Error('x_unavailable: explicit host credential is unavailable');
    return key;
}
export function parseXRecords(payload) {
    if (!payload || typeof payload !== 'object')
        throw new Error('x_schema_changed: invalid post envelope');
    const users = new Map((Array.isArray(payload.includes?.users) ? payload.includes.users : []).filter((u) => u && typeof u.id === 'string' && typeof u.username === 'string').map((u) => [u.id, u.username]));
    const main = Array.isArray(payload.data) ? payload.data : payload.data && typeof payload.data === 'object' ? [payload.data] : [];
    const included = payload.includes?.posts ?? payload.includes?.tweets ?? [];
    if (!main.length && payload.errors)
        throw new Error('x_api_unavailable: provider returned no post data');
    if (!main.length && !Array.isArray(payload.data) && payload.meta?.result_count !== 0)
        throw new Error('x_schema_changed: missing post records');
    const records = [...main, ...(Array.isArray(included) ? included : [])].slice(0, 200).flatMap((post) => {
        if (!post || typeof post.id !== 'string' || !/^\d{1,25}$/.test(post.id))
            return [];
        // Read observed field variants; requests use the current documented contract.
        const text = post.note_post?.text ?? post.note_tweet?.text ?? post.text;
        if (typeof text !== 'string')
            return [];
        const observed = post.referenced_posts ?? post.referenced_tweets;
        const references = Array.isArray(observed) ? observed.filter((r) => r && typeof r.id === 'string' && /^\d{1,25}$/.test(r.id)) : [];
        const author = users.get(post.author_id) ?? (typeof post.username === 'string' ? post.username : undefined);
        const parent = references.find((r) => r.type === 'replied_to')?.id;
        return [{ id: 'x_' + post.id, url: `https://x.com/i/web/status/${post.id}`, kind: 'post', representation: 'x_api', text,
                ...(typeof post.author_id === 'string' && /^\d{1,25}$/.test(post.author_id) ? { author_id: post.author_id } : {}),
                ...(typeof post.conversation_id === 'string' && /^\d{1,25}$/.test(post.conversation_id) ? { thread_id: 'x_' + post.conversation_id } : {}),
                ...(author ? { author: author.slice(0, 100) } : {}), ...(typeof parent === 'string' ? { parent_id: 'x_' + parent } : {}),
                referenced_ids: references.map((r) => 'x_' + r.id),
                references: references.filter((r) => ['quoted', 'retweeted', 'replied_to'].includes(r.type)).map((r) => ({ id: 'x_' + r.id, type: r.type })),
                ...(typeof post.created_at === 'string' ? { date_evidence: [{ kind: 'published', field: 'x.created_at', value: post.created_at.slice(0, 100), ...(post.created_at.length > 100 ? { truncated: true } : {}) }] } : {}) }];
    });
    const primaryIds = new Set(main.filter((p) => p && typeof p.id === 'string').map((p) => 'x_' + p.id));
    if (main.length && !records.some(r => primaryIds.has(r.id)))
        throw new Error('x_schema_changed: no usable primary post records');
    return records;
}
async function xRequest(path, params, key, scope) {
    const u = new URL(path, 'https://api.x.com');
    for (const [name, value] of Object.entries(params))
        u.searchParams.set(name, value);
    try {
        const response = await scope.fetch(u.href, { headers: { authorization: `Bearer ${key}`, accept: 'application/json' } }, true);
        if (!response.ok) {
            if (!disposePublicResponse(response))
                await response.body?.cancel();
            throw new Error(`x_http_${response.status}: official API request failed`);
        }
        const raw = await sourceText(response);
        const redact = (value) => typeof value === 'string' ? value.split(key).join('[redacted]') : Array.isArray(value) ? value.map(redact) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([name, item]) => [name, redact(item)])) : value;
        try {
            return redact(JSON.parse(raw));
        }
        catch {
            throw new Error('x_schema_changed: invalid JSON response');
        }
    }
    catch (error) {
        // This boundary knows the credential even before search registers it with
        // call-wide redaction, and also protects exact-read transport failures.
        throw new Error(error instanceof Error ? error.message.split(key).join('[redacted]') : 'x_api_unavailable: official API request failed');
    }
}
export async function searchX(query, limit, scope, config, freshness, pages = 1) {
    const archive = freshness === 'month' || freshness === 'year';
    if (archive && !config.fullArchive)
        throw new Error('x_archive_unavailable: requested window requires explicit fullArchive grant');
    const key = xCredential(config);
    const records = [];
    let next, incomplete = false;
    const from = new Date(Date.now() - ({ day: 1, week: 7, month: 30, year: 365 }[freshness ?? 'week']) * 86400000).toISOString();
    for (let page = 0; page < pages && scope.remaining; page++) {
        let payload;
        try {
            payload = await xRequest(archive ? '/2/tweets/search/all' : '/2/tweets/search/recent', {
                query, max_results: String(Math.max(10, Math.min(limit, 100))), 'post.fields': FIELDS, expansions: EXPANSIONS, 'user.fields': 'username', ...(archive || freshness === 'day' ? { start_time: from } : {}), ...(next ? { next_token: next } : {}),
            }, key, scope);
            const primary = new Set((Array.isArray(payload.data) ? payload.data : []).filter((p) => p).map((p) => 'x_' + p.id));
            records.push(...parseXRecords(payload).filter(r => primary.has(r.id)));
            next = typeof payload.meta?.next_token === 'string' ? payload.meta.next_token : undefined;
        }
        catch (error) {
            if (!records.length || scope.signal.aborted)
                throw error;
            incomplete = true;
            break;
        }
        if (!next || records.length >= limit)
            break;
    }
    return { records: records.slice(0, limit), incomplete: incomplete || Boolean(next) || records.length > limit, window: { from, endpoint: archive ? 'full_archive' : 'recent', verified: false }, key };
}
export async function readX(url, scope, config) {
    const id = xPostId(url);
    if (!id)
        throw new Error('Invalid X post URL');
    const key = xCredential(config);
    const payload = await xRequest('/2/tweets/' + id, { 'post.fields': FIELDS, expansions: EXPANSIONS, 'user.fields': 'username' }, key, scope);
    const records = parseXRecords(payload), target = 'x_' + id;
    if (!records.some(r => r.id === target))
        throw new Error('x_target_unavailable: requested public post was not returned');
    const attempted = new Set();
    const unavailable = [];
    for (let index = 0; index < records.length && scope.remaining; index++) {
        for (const related of records[index].referenced_ids ?? []) {
            if (records.some(r => r.id === related) || attempted.has(related) || !scope.remaining)
                continue;
            attempted.add(related);
            try {
                records.push(...parseXRecords(await xRequest('/2/tweets/' + related.slice(2), { 'post.fields': FIELDS, expansions: EXPANSIONS, 'user.fields': 'username' }, key, scope)));
            }
            catch {
                scope.signal.throwIfAborted();
                unavailable.push(related);
            }
        }
    }
    const source = recordDocument(records, target, { url, acquisition: 'provider', extraction: 'x_records', partial: true, provider: { name: 'x', source_version_verified: false }, acquisition_requests: scope.used, acquisition_limit: scope.maximum });
    const ids = new Set(source.records.map(r => r.id));
    source.metadata.unavailable_related_ids = [...new Set([...unavailable, ...source.records.flatMap(r => (r.referenced_ids ?? []).filter(id => !ids.has(id)))])];
    return source;
}

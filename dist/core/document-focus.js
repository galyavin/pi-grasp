import { setImmediate } from "node:timers/promises";
import { rankPassages, terms } from "./relevance.js";
/** A pattern source that matches value literally. */
export const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Focus-only query units: keep each Han run literal, without segmentation. */
function focusQuery(query) {
    const han = [...new Set(query.match(/\p{Script=Han}+/gu) ?? [])];
    return { han, native: query.replace(/\p{Script=Han}+/gu, " ") };
}
function literalFrequency(text, unit) {
    let count = 0, offset = 0;
    for (;;) {
        const index = text.indexOf(unit, offset);
        if (index < 0)
            return count;
        count++;
        offset = index + unit.length;
    }
}
/** Native BM25 is unchanged; literal Han overlap adds a local BM25 score. */
export function rankFocusPassages(passages, query) {
    const { han, native } = focusQuery(query);
    if (!han.length)
        return rankPassages(passages, query);
    // Rank the non-Han component independently so long Han queries cannot
    // consume the native ranker's 32-term allowance (e.g. hide Qwen3).
    const scores = new Map(rankPassages(passages, native).map((hit) => [hit.index, hit.score]));
    const lengths = passages.map((passage) => terms(passage.text).length);
    const average = lengths.reduce((sum, length) => sum + length, 0) / (passages.length || 1) || 1;
    const frequencies = passages.map((passage) => han.map((unit) => literalFrequency(passage.text, unit)));
    const df = han.map((_, unit) => frequencies.filter((counts) => counts[unit] > 0).length);
    return passages.map((passage, index) => {
        let score = 0;
        for (let unit = 0; unit < han.length; unit++) {
            const frequency = frequencies[index][unit];
            if (!frequency)
                continue;
            const idf = Math.log(1 + (passages.length - df[unit] + 0.5) / (df[unit] + 0.5));
            score += idf * frequency * 2.5 / (frequency + 1.5 * (0.25 + 0.75 * lengths[index] / average));
        }
        if (han.some((unit) => (passage.heading ?? "").includes(unit)))
            score *= 1.5;
        return { index, score: score + (scores.get(index) ?? 0) };
    }).filter((hit) => hit.score > 0).sort((a, b) => b.score - a.score || a.index - b.index);
}
/** Earliest body hit, measured in original UTF-16, not a lowercased copy. */
export function focusHitOffset(body, query) {
    const { han, native } = focusQuery(query);
    const words = new Set([...new Set(terms(han.length ? native : query))].slice(0, 32));
    let offset;
    for (const unit of han) {
        const index = body.indexOf(unit);
        if (index >= 0 && (offset === undefined || index < offset))
            offset = index;
    }
    // Match whole native words. Folding individual
    // words preserves source indices even when lowercasing expands a character.
    for (const match of body.matchAll(/[\p{L}\p{N}_]+/gu)) {
        if (terms(match[0]).some((word) => words.has(word))) {
            if (offset === undefined || match.index < offset)
                offset = match.index;
            break;
        }
    }
    return offset;
}
/** Retained-corpus ranking yields between bounded batches; short-read ranking (rankFocusPassages) does not. */
export function assertFocusQueryBounds(query) {
    if (!supportsFocusQuery(query))
        throw new Error("document_lexical_query_limit: use literal or semantic mode for more than 64 distinct Han query units");
}
export function supportsFocusQuery(query) { return focusQuery(query).han.length <= 64; }
/** Keep the match and its neighboring text in an ordinary preview budget. */
export function focusPreview(body, query, limit) {
    if (body.length <= limit)
        return body;
    const phrase = new RegExp(escapeRegExp(query.trim()), "iu").exec(body);
    const match = phrase?.[0] ? phrase.index : focusHitOffset(body, query) ?? 0;
    const left = Math.min(Math.floor(limit / 3), Math.max(0, limit - (phrase?.[0].length ?? 0)));
    let start = Math.max(0, Math.min(match - left, body.length - limit));
    if (/[\uDC00-\uDFFF]/u.test(body[start] ?? ""))
        start++;
    const preview = body.slice(start, start + limit);
    return /[\uD800-\uDBFF]$/u.test(preview) ? preview.slice(0, -1) : preview;
}
export async function rankFocusPassagesBounded(passages, query, signal) {
    assertFocusQueryBounds(query);
    const { han, native } = focusQuery(query), words = [...new Set(terms(han.length ? native : query))].slice(0, 32);
    const wordIndex = new Map(words.map((word, i) => [word, i]));
    const dfNative = new Uint32Array(words.length), dfHan = new Uint32Array(han.length);
    const rows = [];
    let totalLength = 0;
    for (let i = 0; i < passages.length; i++) {
        if (i % 32 === 0) {
            await setImmediate();
            if (signal.aborted)
                break;
        }
        const passage = passages[i], tokens = terms(passage.text), nativeCounts = new Uint32Array(words.length), hanCounts = new Uint32Array(han.length);
        for (const word of tokens) {
            const index = wordIndex.get(word);
            if (index !== undefined)
                nativeCounts[index]++;
        }
        for (let j = 0; j < words.length; j++)
            if (nativeCounts[j])
                dfNative[j]++;
        for (let j = 0; j < han.length; j++) {
            hanCounts[j] = literalFrequency(passage.text, han[j]);
            if (hanCounts[j])
                dfHan[j]++;
        }
        rows.push({ native: nativeCounts, han: hanCounts, length: tokens.length, nativeHeading: terms(passage.heading ?? "").some(word => wordIndex.has(word)), hanHeading: han.some(unit => (passage.heading ?? "").includes(unit)) });
        totalLength += tokens.length;
    }
    const average = totalLength / (rows.length || 1) || 1, results = [];
    let scored = 0;
    for (; scored < rows.length; scored++) {
        if (scored % 64 === 0) {
            await setImmediate();
            if (signal.aborted)
                break;
        }
        const row = rows[scored];
        const score = (frequencies, df) => frequencies.reduce((sum, frequency, j) => !frequency ? sum : sum + Math.log(1 + (rows.length - df[j] + 0.5) / (df[j] + 0.5)) * frequency * 2.5 / (frequency + 1.5 * (0.25 + 0.75 * row.length / average)), 0);
        const value = score(row.native, dfNative) * (row.nativeHeading ? 1.5 : 1) + score(row.han, dfHan) * (row.hanHeading ? 1.5 : 1);
        if (value > 0)
            results.push({ index: scored, score: value });
    }
    return { results: results.sort((a, b) => b.score - a.score || a.index - b.index), complete: rows.length === passages.length && scored === rows.length };
}

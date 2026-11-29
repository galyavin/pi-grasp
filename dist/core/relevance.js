/** Local ranking only: scores measure term overlap, never truth or completeness. */
const STOP = new Set("a an the and or of to in on for with from is are was were be as it this that how what which where when do does can could should would please".split(" "));
export function terms(text) {
    return (text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).filter((word) => !STOP.has(word));
}
/** Heading-aware BM25, adapted from Hound's focus kernel; callers own boundaries. */
export function rankPassages(passages, query) {
    const queryTerms = [...new Set(terms(query))].slice(0, 32);
    const tokens = passages.map((p) => terms(p.text));
    const counts = tokens.map((words) => {
        const map = new Map();
        for (const word of words)
            map.set(word, (map.get(word) ?? 0) + 1);
        return map;
    });
    const average = tokens.reduce((n, words) => n + words.length, 0) / (tokens.length || 1) || 1;
    const weights = queryTerms.map(word => {
        const documents = counts.filter(map => map.has(word)).length;
        const idf = Math.log(1 + (passages.length - documents + 0.5) / (documents + 0.5));
        return { word, idf };
    });
    return passages.map((passage, index) => {
        const map = counts[index];
        let score = 0;
        for (const { word, idf } of weights) {
            const frequency = map.get(word) ?? 0;
            if (!frequency)
                continue;
            score += idf * frequency * 2.5 / (frequency + 1.5 * (0.25 + 0.75 * tokens[index].length / average));
        }
        if (terms(passage.heading ?? "").some((word) => queryTerms.includes(word)))
            score *= 1.5;
        return { index, score };
    }).filter((hit) => hit.score > 0).sort((a, b) => b.score - a.score || a.index - b.index);
}

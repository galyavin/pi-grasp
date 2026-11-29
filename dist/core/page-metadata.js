const ARTICLE_TYPES = new Set(["Article", "NewsArticle", "BlogPosting", "TechArticle", "ScholarlyArticle", "Report"]);
const PAGE_TYPES = new Set(["WebPage", "FAQPage", "AboutPage", "ContactPage", "CollectionPage", "ProfilePage"]);
const SCHEMA = /^https?:\/\/schema\.org\/?$/;
const object = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const list = (value) => value === undefined ? [] : Array.isArray(value) ? value : [value];
/** Pure extraction from the existing DOM, before scripts are removed. No JSON-LD context is fetched. */
export function pageMetadata($, acquiredUrl, linkBase = acquiredUrl) {
    const result = { status: "source_declared", sources: {}, json_ld: { status: "absent" } };
    const issues = new Set();
    const claims = new Map();
    const clean = (value, max = 500) => {
        if (value === undefined)
            return;
        if (typeof value !== "string") {
            issues.add("unsupported_value");
            return;
        }
        if (value.length > max) {
            issues.add("value_limit");
            return;
        }
        return value.replace(/\s+/g, " ").trim() || undefined;
    };
    const url = (value) => {
        if (!clean(value, 2048))
            return;
        try {
            // clean validated a bounded string; only the URL parser may normalize its identity.
            const resolved = new URL(value, linkBase);
            if (/^https?:$/.test(resolved.protocol) && !resolved.username && !resolved.password && resolved.href.length <= 2048)
                return resolved.href;
        }
        catch { /* An invalid declaration is not a navigation target. */ }
        issues.add("unsupported_value");
    };
    const claim = (field, values, source, priority = 0) => {
        const present = values.filter((value) => !!value);
        if (!present.length)
            return;
        const prior = claims.get(field);
        if (prior && prior.priority < priority)
            return;
        const combined = [...new Set([...(prior?.priority === priority ? prior.values : []), ...present])];
        // Retain one extra value to detect overflow/conflict without unbounded accumulation.
        claims.set(field, { priority, values: combined.slice(0, field === "authors" ? 11 : 2), source });
    };
    const metas = {
        "og:title": ["title", 1], "twitter:title": ["title", 2],
        author: ["authors", 0], "article:author": ["authors", 1],
        "article:published_time": ["published_time", 0], "article:modified_time": ["modified_time", 0],
    };
    const citationMetas = {
        citation_title: { field: "title", max: 500, count: 4 },
        citation_author: { field: "author", max: 200, count: 10 },
        citation_date: { field: "date", max: 200, count: 4 },
        citation_publication_date: { field: "publication_date", max: 200, count: 4 },
        citation_online_date: { field: "online_date", max: 200, count: 4 },
        citation_doi: { field: "doi", max: 200, count: 4 },
        citation_arxiv_id: { field: "arxiv_id", max: 200, count: 4 },
        citation_pdf_url: { field: "pdf_url", max: 2048, count: 4 },
    };
    const citationDeclarations = [];
    const citationCounts = new Map();
    let citationObserved = false, citationOmitted = false;
    const scripts = [];
    let domNodes = 0, jsonChars = 0, jsonFailure;
    // These bound metadata work, not the caller's HTML parsing or total process memory.
    const visit = (node, depth, inHead) => {
        if (++domNodes > 20_000 || depth > 64) {
            issues.add("dom_limit");
            jsonFailure = "limit";
            return;
        }
        const attrs = node.attribs ?? {};
        inHead ||= node.name === "head";
        if (node.name === "html")
            claim("language", [clean(attrs.lang, 100)], "html:lang");
        if (inHead && node.name === "title")
            claim("title", [clean(node.children?.[0]?.data)], "html:title");
        if (inHead && node.name === "meta") {
            const key = clean(attrs.property ?? attrs.name, 100)?.toLowerCase();
            const mapping = key && Object.hasOwn(metas, key) ? metas[key] : undefined;
            if (mapping)
                claim(mapping[0], [clean(attrs.content, mapping[0] === "title" ? 500 : 200)], `meta:${key}`, mapping[1]);
            const citationKey = [attrs.name, attrs.property].map((value) => clean(value, 100)?.toLowerCase())
                .find((value) => !!value && Object.hasOwn(citationMetas, value));
            const citation = citationKey ? citationMetas[citationKey] : undefined;
            if (citation && citationKey) {
                citationObserved = true;
                const value = clean(attrs.content, citation.max);
                const resolvedUrl = value && citation.field === "pdf_url" ? url(value) : undefined;
                const count = citationCounts.get(citationKey) ?? 0;
                if (!value)
                    citationOmitted = true;
                else if (count >= citation.count || citationDeclarations.length >= 32)
                    citationOmitted = true;
                else {
                    citationCounts.set(citationKey, count + 1);
                    citationDeclarations.push({ field: citation.field, source: `meta:${citationKey}`, value, ...(resolvedUrl ? { resolved_url: resolvedUrl } : {}) });
                }
            }
        }
        if (inHead && node.name === "link" && clean(attrs.rel, 100)?.toLowerCase().split(" ").includes("canonical")) {
            claim("canonical_url", [url(attrs.href)], "html:canonical");
        }
        if (node.name === "script" && clean(attrs.type, 100)?.toLowerCase() === "application/ld+json") {
            const raw = node.children?.[0]?.data ?? "";
            jsonChars += raw.length;
            if (scripts.length >= 8 || raw.length > 65_536 || jsonChars > 262_144)
                jsonFailure = "limit";
            else
                scripts.push(raw);
        }
        if (["script", "style", "template", "noscript", "svg"].includes(node.name ?? ""))
            return;
        for (const child of node.children ?? []) {
            if (domNodes >= 20_000) {
                issues.add("dom_limit");
                jsonFailure = "limit";
                break;
            }
            visit(child, depth + 1, inHead);
        }
    };
    visit($.root()[0], 0, false);
    const nodes = [];
    let work = 0;
    const bounded = (value, depth = 0) => {
        if (++work > 4096 || depth > 16)
            return false;
        if (Array.isArray(value))
            return value.every((child) => bounded(child, depth + 1));
        if (object(value) && !contextSupported(value["@context"])) {
            jsonFailure = "unsupported_context";
            return false;
        }
        return !object(value) || Object.values(value).every((child) => bounded(child, depth + 1));
    };
    const contextEntry = (value) => (typeof value === "string" && SCHEMA.test(value)) ||
        (object(value) && Object.keys(value).length === 1 && typeof value["@vocab"] === "string" && SCHEMA.test(value["@vocab"]));
    const contextSupported = (value) => value === undefined ||
        (Array.isArray(value) ? value.length <= 8 && value.every(contextEntry) : contextEntry(value));
    const collect = (value, script, pointer) => {
        if (Array.isArray(value)) {
            value.forEach((item, index) => collect(item, script, `${pointer}/${index}`));
            return;
        }
        if (!object(value)) {
            jsonFailure ??= "unsupported_shape";
            return;
        }
        nodes.push({ value, script, pointer });
        if (value["@graph"] !== undefined)
            collect(value["@graph"], script, `${pointer}/@graph`);
    };
    if (!jsonFailure)
        for (const [script, raw] of scripts.entries()) {
            let data;
            try {
                data = JSON.parse(raw);
            }
            catch {
                jsonFailure = "malformed";
                break;
            }
            if (!bounded(data)) {
                jsonFailure ??= "limit";
                break;
            }
            collect(data, script, "");
            if (jsonFailure)
                break;
        }
    // Exact IDs (including fragments) resolve only unique local, one-hop graph references.
    const ids = new Map();
    for (const { value } of nodes) {
        const id = url(value["@id"]);
        if (id)
            ids.set(id, ids.has(id) ? null : value);
    }
    const dereference = (value) => {
        if (!object(value) || Object.keys(value).some((key) => key !== "@id"))
            return value;
        const id = url(value["@id"]);
        return id && ids.has(id) ? ids.get(id) : value;
    };
    const pageUrl = (value) => {
        let resolved = dereference(value);
        // A string page reference can name a graph node too; honor its declared URL.
        if (typeof resolved === "string") {
            const id = url(resolved);
            if (id && ids.has(id))
                resolved = ids.get(id);
        }
        return url(object(resolved) ? resolved.url ?? resolved["@id"] : resolved);
    };
    const identity = (value) => { const parsed = new URL(value); parsed.hash = ""; return parsed.href; };
    const acquired = identity(acquiredUrl);
    const typeOf = (value) => {
        const types = list(value["@type"]).filter((type) => typeof type === "string")
            .map((type) => type.replace(/^https?:\/\/schema\.org\//, ""));
        return types.some((type) => ARTICLE_TYPES.has(type)) ? "article" : types.some((type) => PAGE_TYPES.has(type)) ? "page" : undefined;
    };
    let ambiguous = false;
    const matches = nodes.filter(({ value }) => {
        if (!typeOf(value))
            return false;
        const declarations = [...list(value.url), ...list(value.mainEntityOfPage)];
        const identities = declarations.map(pageUrl);
        const matchesPage = identities.some((id) => id && identity(id) === acquired);
        if (matchesPage && identities.some((id) => !id || identity(id) !== acquired)) {
            ambiguous = true;
            return false;
        }
        return matchesPage;
    });
    // A page wrapper is not another article. Do not merge fields between entities.
    const articles = matches.filter(({ value }) => typeOf(value) === "article");
    const candidates = articles.length ? articles : matches;
    if (jsonFailure)
        result.json_ld = { status: "unavailable", reason: jsonFailure };
    else if (scripts.length) {
        const selected = candidates[0];
        if (ambiguous || candidates.length > 1)
            result.json_ld = { status: "unavailable", reason: "ambiguous" };
        else if (!selected)
            result.json_ld = { status: "unavailable", reason: nodes.some(({ value }) => typeOf(value)) ? "no_page_match" : "unsupported_type" };
        else {
            result.json_ld = { status: "matched", script_index: selected.script, pointer: selected.pointer };
            const value = selected.value;
            claim("title", [clean(value.headline ?? value.name)], "json_ld", 3);
            claim("language", [clean(value.inLanguage, 100)], "json_ld", 3);
            claim("published_time", [clean(value.datePublished, 200)], "json_ld", 3);
            claim("modified_time", [clean(value.dateModified, 200)], "json_ld", 3);
            const authors = list(value.author);
            if (authors.length > 10)
                issues.add("value_limit");
            else {
                const names = authors.map((author) => {
                    const resolved = dereference(author);
                    return clean(object(resolved) ? resolved.name : resolved, 200);
                });
                if (names.some((name) => !name))
                    issues.add("unsupported_authors");
                else
                    claim("authors", names, "json_ld", 3);
            }
        }
    }
    for (const [field, { values, source }] of claims) {
        if (field !== "authors" && values.length > 1) {
            issues.add(`conflicting_${field}`);
            continue;
        }
        if (field === "authors" && values.length > 10) {
            issues.add("value_limit");
            continue;
        }
        if (field === "authors")
            result.authors = values;
        else
            result[field] = values[0];
        result.sources[field] = source;
        // Includes JSON escaping; reserve room for the bounded diagnostic vocabulary.
        if (JSON.stringify(result).length > 11_000) {
            delete result[field];
            delete result.sources[field];
            issues.add("output_limit");
        }
    }
    if (citationObserved) {
        const fields = new Set(citationDeclarations.map(({ field }) => field));
        for (const field of fields) {
            if (field === "author")
                continue; // Multiple citation_author declarations are an ordered list.
            if (new Set(citationDeclarations.filter((item) => item.field === field).map(({ value }) => value)).size > 1) {
                issues.add(`conflicting_citation_${field}`);
            }
        }
        result.citation_declarations = [];
        if (citationOmitted)
            result.citation_declarations_omitted = true;
        for (const declaration of citationDeclarations) {
            result.citation_declarations.push(declaration);
            if (JSON.stringify(result).length > 10_500) {
                result.citation_declarations.pop();
                citationOmitted = true;
                result.citation_declarations_omitted = true;
                issues.add("output_limit");
                break;
            }
        }
        if (citationOmitted)
            result.citation_declarations_omitted = true;
    }
    if (issues.size)
        result.issues = [...issues];
    return result;
}

// Adapted from pi-web-access declared-web-links.ts (MIT); discovery never performs IO.
const RELATIONS = new Set(["api-catalog", "describedby", "service-desc", "service-doc", "service-meta"]);
export function hasDeclaredRelation(value) {
    return (value ?? "").toLowerCase().split(/\s+/).some((item) => RELATIONS.has(item));
}
function resolve(value, base) {
    if (!value || value.length > 4096)
        return;
    try {
        const url = new URL(value, base);
        if (/^https?:$/.test(url.protocol) && !url.username && !url.password && url.href.length <= 4096)
            return url.href;
    }
    catch { /* Invalid declarations have no target. */ }
}
function split(input, separator, protectTargets) {
    const parts = [];
    let start = 0, target = false, quoted = false, escaped = false;
    for (let i = 0; i < input.length; i++) {
        const char = input[i];
        if (quoted) {
            if (escaped)
                escaped = false;
            else if (char === "\\")
                escaped = true;
            else if (char === '"')
                quoted = false;
        }
        else if (char === '"' && !target)
            quoted = true;
        else if (protectTargets && char === "<")
            target = true;
        else if (protectTargets && char === ">")
            target = false;
        else if (char === separator && !target) {
            parts.push(input.slice(start, i));
            start = i + 1;
        }
    }
    if (quoted || target)
        return;
    parts.push(input.slice(start));
    return parts;
}
function parameters(input) {
    const parts = split(input, ";", false);
    if (!parts || parts.shift()?.trim())
        return;
    const result = new Map();
    for (const part of parts) {
        const match = /^\s*([!#$%&'*+\-.^_`|~A-Za-z0-9]+)(?:\s*=\s*(?:"((?:\\.|[^"])*)"|(\S+)))?\s*$/.exec(part);
        if (!match)
            return;
        const name = match[1].toLowerCase();
        if (!result.has(name))
            result.set(name, match[2] === undefined ? (match[3] ?? "") : match[2].replace(/\\(.)/g, "$1"));
    }
    return result;
}
export function declaredLinks($, header, responseUrl) {
    const found = new Map();
    let linksTruncated = false;
    let bytes = 2;
    const retain = (link) => {
        const previous = found.get(link.url);
        const size = JSON.stringify(link).length - (previous ? JSON.stringify(previous).length : 0) + (!previous && found.size ? 1 : 0);
        if ((!previous && found.size >= 20) || bytes + size > 60_000) {
            linksTruncated = true;
            return;
        }
        found.set(link.url, link);
        bytes += size;
    };
    const add = (url, rel, type, source) => {
        const relations = [...new Set((rel ?? "").toLowerCase().split(/\s+/).filter((item) => RELATIONS.has(item)))];
        if (!url || !relations.length)
            return;
        const existing = found.get(url);
        if (existing) {
            retain({ ...existing, relations: [...new Set([...existing.relations, ...relations])], declared_by: [...new Set([...existing.declared_by, source])] });
            return;
        }
        const mediaType = type?.replace(/\s+/g, " ").trim().slice(0, 160);
        retain({ url, text: "", kind: "declared", relations, declared_by: [source], ...(mediaType ? { media_type: mediaType } : {}) });
    };
    if (header && header.length > 64_000)
        linksTruncated = true;
    else
        for (const part of split(header ?? "", ",", true) ?? []) {
            const target = /^\s*<([^>]*)>/.exec(part);
            if (!target)
                continue;
            const attrs = parameters(part.slice(target[0].length));
            // An anchor changes the declaration's subject; don't attach it to this document.
            if (attrs && !attrs.has("anchor"))
                add(resolve(target[1], responseUrl), attrs.get("rel"), attrs.get("type"), "http_link");
        }
    if ($) {
        const base = resolve($("base[href]").first().attr("href"), responseUrl) ?? responseUrl;
        $("link[rel][href],a[rel][href]").each((_i, element) => {
            const node = $(element);
            add(resolve(node.attr("href"), base), node.attr("rel"), node.attr("type"), "html");
        });
    }
    return { links: [...found.values()], linksTruncated };
}

import { GitHubRefNotFoundError, GitHubSourceError, readRepository, repositoryTarget } from "./github-files.js";
export function githubTarget(value) {
    const url = new URL(value);
    if (url.protocol !== "https:" || !["github.com", "www.github.com"].includes(url.hostname) || url.port || url.username || url.password)
        return;
    const match = /^\/([\w-]+)\/([\w.-]+)\/(pull|issues)\/([1-9]\d*)(?:\/(?:files|commits|checks))?\/?$/.exec(url.pathname);
    if (!match || match[2] === "." || match[2] === ".." || !Number.isSafeInteger(Number(match[4])))
        return;
    return { owner: match[1], repo: match[2], kind: match[3], number: match[4], anchor: url.hash };
}
async function jsonResponse(response, signal) {
    const reader = response.body?.getReader();
    if (!reader)
        throw new Error("empty GitHub response");
    const chunks = [];
    let bytes = 0;
    try {
        while (true) {
            signal.throwIfAborted();
            const part = await reader.read();
            if (part.done)
                break;
            bytes += part.value.byteLength;
            if (bytes > 2_000_000)
                throw new Error("GitHub response exceeds 2 MB");
            chunks.push(part.value);
        }
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    }
    finally {
        await reader.cancel().catch(() => { });
        reader.releaseLock();
    }
}
const scalar = (value, max = 1000) => typeof value === "string" ? value.slice(0, max) : value === null ? "none" : value === undefined ? "unknown" : String(value).slice(0, max);
const body = (value, max) => typeof value === "string" ? value.slice(0, max) + (value.length > max ? "\n[body truncated]" : "") : "";
function fence(text) {
    const marker = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
    return `${marker}diff\n${text}\n${marker}`;
}
/** A public-only token must be non-blank, at most 8192 bytes and free of control characters. */
export function admittedPublicToken(value) {
    if (value !== undefined && (!value.trim() || Buffer.byteLength(value) > 8192 || /[\0-\x1f\x7f]/.test(value)))
        throw new Error("invalid public token");
    return value;
}
/** Structured GitHub issue/PR/repository reads over owned REST IO.
 * Fixed destinations, at most eleven issue/PR requests (36 for file/ref traversal), one deadline.
 * Only explicit public-only credentials are accepted; never ambient gh auth.
 */
export function createGitHubReader(fetch, tokenSource) {
    return async (url, parent) => {
        const target = githubTarget(url) ?? repositoryTarget(url);
        if (!target)
            return;
        let publicToken;
        try {
            publicToken = admittedPublicToken(tokenSource?.());
        }
        catch {
            throw new GitHubSourceError("The admitted GitHub credential source is unavailable or invalid");
        }
        const deadline = AbortSignal.timeout(20_000);
        const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
        const path = `/repos/${target.owner}/${target.repo}`;
        let requests = 0;
        const get = async (suffix) => {
            signal.throwIfAborted();
            if (++requests > 36)
                throw new Error("GitHub request limit exceeded");
            const response = await fetch(`https://api.github.com${path}${suffix}`, {
                headers: { accept: "application/vnd.github+json", "user-agent": "pi-grasp", "x-github-api-version": "2022-11-28", ...(publicToken ? { authorization: `Bearer ${publicToken}` } : {}) },
                redirect: "error", signal,
            });
            if (!response.ok) {
                if (response.status === 422 && suffix.startsWith("/commits/")) {
                    const failure = await jsonResponse(response, signal);
                    if (failure?.message === `No commit found for SHA: ${decodeURIComponent(suffix.slice(9))}`)
                        throw new GitHubRefNotFoundError("GitHub ref not found");
                }
                else
                    await response.body?.cancel();
                throw new Error(`GitHub HTTP ${response.status}`);
            }
            return { value: await jsonResponse(response, signal), more: /rel="next"/.test(response.headers.get("link") ?? "") };
        };
        if ("tail" in target) {
            try {
                const repository = (await get("")).value;
                if (repository?.private !== false || repository?.visibility !== "public")
                    throw new GitHubSourceError("GitHub reader requires a verified public repository");
                return await readRepository(target, repository, get);
            }
            catch (error) {
                parent?.throwIfAborted();
                // Two-segment GitHub routes also include public pages such as /topics/python.
                if (target.kind === "repo" && error instanceof Error && error.message === "GitHub HTTP 404")
                    throw error;
                throw new GitHubSourceError(error instanceof Error ? error.message.slice(0, 400) : "GitHub source request failed");
            }
        }
        const repository = (await get("")).value;
        if (repository?.private !== false || repository?.visibility !== "public")
            throw new Error("GitHub reader requires a verified public repository");
        const canonical = `https://github.com/${target.owner}/${target.repo}/${target.kind}/${target.number}`;
        let item = (await get(`/${target.kind === "pull" ? "pulls" : "issues"}/${target.number}`)).value;
        const isPull = target.kind === "pull" || Boolean(item.pull_request);
        if (target.kind === "issues" && isPull)
            item = (await get(`/pulls/${target.number}`)).value;
        if (!item || typeof item.title !== "string" || item.number !== Number(target.number))
            throw new Error("Invalid GitHub issue/PR response");
        const sections = {};
        const specs = [
            ...(isPull ? [
                { name: "files", suffix: `/pulls/${target.number}/files?per_page=30` },
                { name: "commits", suffix: `/pulls/${target.number}/commits?per_page=20` },
                ...(/^[a-f0-9]{40,64}$/i.test(item.head?.sha ?? "") ? [
                    { name: "checks", suffix: `/commits/${item.head.sha}/check-runs?per_page=30` },
                    { name: "statuses", suffix: `/commits/${item.head.sha}/status?per_page=30` },
                ] : []),
                { name: "reviews", suffix: `/pulls/${target.number}/reviews?per_page=20` },
            ] : []),
            { name: "comments", suffix: `/issues/${target.number}/comments?per_page=20` },
            ...(isPull ? [{ name: "review_comments", suffix: `/pulls/${target.number}/comments?per_page=20` }] : []),
        ];
        let next = 0;
        const lane = async () => {
            while (next < specs.length) {
                const spec = specs[next++];
                try {
                    const result = await get(spec.suffix);
                    const list = spec.name === "checks" ? result.value.check_runs : spec.name === "statuses" ? result.value.statuses : result.value;
                    if (!Array.isArray(list))
                        throw new Error("Invalid GitHub list response");
                    sections[spec.name] = { state: "available", items: list.slice(0, 30).filter((x) => Boolean(x && typeof x === "object")), more: result.more || list.length > 30 };
                }
                catch (error) {
                    parent?.throwIfAborted();
                    sections[spec.name] = { state: "unavailable", items: [], error: deadline.aborted ? "deadline" : error instanceof Error && /^GitHub HTTP \d+$/.test(error.message) ? error.message : "request failed" };
                }
            }
        };
        await Promise.allSettled(Array.from({ length: Math.min(3, specs.length) }, lane));
        parent?.throwIfAborted();
        const anchor = /^#(issuecomment-|discussion_r|pullrequestreview-)(\d+)$/.exec(target.anchor);
        let requestedAnchor;
        let anchorError;
        if (anchor) {
            const section = anchor[1] === "issuecomment-" ? "comments" : anchor[1] === "discussion_r" ? "review_comments" : "reviews";
            if (!sections[section]?.items.some((entry) => String(entry.id) === anchor[2])) {
                try {
                    const suffix = section === "reviews" ? `/pulls/${target.number}/reviews/${anchor[2]}` : `/${section === "comments" ? "issues" : "pulls"}/comments/${anchor[2]}`;
                    const entry = (await get(suffix)).value;
                    const belonging = section === "comments" ? entry.issue_url : entry.pull_request_url;
                    if (String(entry.id) !== anchor[2] || belonging !== `https://api.github.com${path}/${section === "comments" ? "issues" : "pulls"}/${target.number}`)
                        throw new Error("anchor belongs to another issue/PR");
                    // A targeted fetch says nothing about the availability of its list.
                    requestedAnchor = { section, entry };
                }
                catch {
                    parent?.throwIfAborted();
                    anchorError = "requested comment unavailable or belongs to another issue/PR";
                }
            }
        }
        const parts = [
            `# ${target.owner}/${target.repo} #${target.number}: ${scalar(item.title)}`,
            `URL: ${canonical}\nType: ${isPull ? "pull request" : "issue"}\nState: ${item.merged_at ? "MERGED" : scalar(item.state)}\nAuthor: ${scalar(item.user?.login)}\nCreated: ${scalar(item.created_at)}\nUpdated: ${scalar(item.updated_at)}\nClosed: ${scalar(item.closed_at)}${isPull ? `\nMerged: ${scalar(item.merged_at)}\nDraft: ${scalar(item.draft)}\nBranches: ${scalar(item.head?.ref)} → ${scalar(item.base?.ref)}\nHead commit: ${scalar(item.head?.sha)}\nChanges: +${scalar(item.additions)} / -${scalar(item.deletions)}; ${scalar(item.changed_files)} files; ${scalar(item.commits)} commits` : ""}`,
            `## Body\n\n${body(item.body, 4000)}`,
        ];
        const links = [{ url: canonical, text: item.title.slice(0, 300), kind: "link" }];
        const addLink = (value, label) => { if (typeof value === "string" && /^https:\/\//.test(value) && value.length <= 4096)
            links.push({ url: value, text: label.slice(0, 300), kind: "link" }); };
        const addDiscussion = (section, entry) => {
            const anchor = section === "review_comments" ? `discussion_r${entry.id}` : section === "comments" ? `issuecomment-${entry.id}` : `pullrequestreview-${entry.id}`;
            const reference = `${canonical}#${anchor}`;
            parts.push(`### ${anchor}\n\n${scalar(entry.user?.login)} at ${scalar(entry.updated_at ?? entry.submitted_at)}${section === "reviews" ? `; verdict=${scalar(entry.state)}` : ""}${section === "review_comments" ? `; ${scalar(entry.path)}:${scalar(entry.line ?? entry.original_line)}; resolution=unknown` : ""}\nSource: ${reference}\n\n${body(entry.body, 4000)}`);
            addLink(reference, anchor);
        };
        for (const spec of specs) {
            const section = sections[spec.name];
            parts.push(`## ${spec.name.replace(/_/g, " ")}\n\n${section.state === "unavailable" ? `Unavailable: ${section.error}.` : `${section.items.length} returned${section.more ? "; additional pages omitted" : ""}.`}`);
            for (const entry of section.items) {
                if (spec.name === "files") {
                    parts.push(`- ${scalar(entry.filename)} (${scalar(entry.status)}, +${scalar(entry.additions)}/-${scalar(entry.deletions)})`);
                    addLink(entry.blob_url, scalar(entry.filename));
                }
                else if (spec.name === "commits")
                    parts.push(`- ${scalar(entry.sha, 12)} ${scalar(entry.commit?.message, 600)}`);
                else if (spec.name === "checks")
                    parts.push(`- ${scalar(entry.name)}: status=${scalar(entry.status)}, conclusion=${scalar(entry.conclusion)}`);
                else if (spec.name === "statuses")
                    parts.push(`- ${scalar(entry.context)}: ${scalar(entry.state)}`);
                else
                    addDiscussion(spec.name, entry);
            }
        }
        if (requestedAnchor) {
            parts.push("## Requested anchor\n\nRetrieved separately; list availability and pagination above are unchanged.");
            addDiscussion(requestedAnchor.section, requestedAnchor.entry);
        }
        // Diff excerpts follow the overview. find/focus reveals them without IO.
        if (typeof item.body === "string" && item.body.length > 4000)
            parts.push(`## Full body\n\n${body(item.body, 60000)}`);
        for (const entry of sections.files?.items ?? [])
            parts.push(`## Diff: ${scalar(entry.filename)}\n\n${typeof entry.patch === "string" ? `${fence(entry.patch.slice(0, 12000))}\nPatch is a provider excerpt${entry.patch.length > 12000 ? "; locally truncated at 12000 characters" : ""}; it is not the full file.` : "Patch unavailable; inspect the linked file."}`);
        const sectionMetadata = Object.fromEntries(Object.entries(sections).map(([name, section]) => [name, { state: section.state, returned: section.items.length, more: section.more, ...(section.error ? { error: section.error } : {}) }]));
        return { text: parts.join("\n\n"), links, metadata: { kind: isPull ? "pull" : "issue", number: Number(target.number), head_sha: item.head?.sha ?? null, sections: sectionMetadata, complete: false, ...(target.anchor ? { requested_anchor: target.anchor, anchor_present: parts.some((part) => part.startsWith(`### ${target.anchor.slice(1)}\n`)), ...(anchorError ? { anchor_error: anchorError } : {}) } : {}) } };
    };
}

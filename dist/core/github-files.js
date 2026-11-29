import { createHash } from "node:crypto";
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const MAX_FILE_BYTES = 1_000_000;
/** Semantic errors must not become an apparently successful HTML file read. */
export class GitHubSourceError extends Error {
}
export class GitHubRefNotFoundError extends Error {
}
const fail = (message) => { throw new GitHubSourceError(message); };
export function repositoryTarget(value) {
    const url = new URL(value);
    if (url.protocol !== "https:" || !["github.com", "www.github.com"].includes(url.hostname) || url.port || url.username || url.password)
        return;
    const match = /^\/([\w-]+)\/([\w.-]+)(?:\/(blob|tree)\/(.+?))?\/?$/.exec(url.pathname);
    if (!match || [".", ".."].includes(match[2]))
        return;
    let tail;
    try {
        tail = match[4] ? decodeURIComponent(match[4]).replace(/\/$/, "").split("/") : [];
    }
    catch {
        return fail("Invalid GitHub path encoding");
    }
    if (tail.some((part) => !part || part === "." || part === ".." || /[\x00-\x1f\\]/.test(part)))
        return fail("Invalid GitHub path");
    return { owner: match[1], repo: match[2], kind: (match[3] ?? "repo"), tail, anchor: url.hash };
}
/** Public-repository verification, HTTP limits and cancellation are owned by the caller. */
export async function readRepository(target, repository, get) {
    const base = `https://github.com/${target.owner}/${target.repo}`;
    const commit = async (ref) => {
        const value = (await get(`/commits/${encodeURIComponent(ref)}`)).value;
        if (!SHA.test(value?.sha ?? "") || !SHA.test(value?.commit?.tree?.sha ?? ""))
            return fail("Invalid GitHub commit response");
        return { sha: value.sha, tree: value.commit.tree.sha };
    };
    let resolved;
    if (target.kind === "repo") {
        if (typeof repository.default_branch !== "string" || !repository.default_branch || repository.default_branch.length > 1000)
            return fail("Repository default branch unavailable");
        resolved = { ...await commit(repository.default_branch), ref: repository.default_branch, path: [] };
    }
    else if (SHA.test(target.tail[0] ?? "")) {
        const ref = target.tail[0];
        const value = await commit(ref);
        if (value.sha.toLowerCase() !== ref.toLowerCase())
            return fail("Commit locator resolved to a different commit");
        resolved = { ...value, ref, path: target.tail.slice(1) };
    }
    else {
        const count = target.tail.length - (target.kind === "blob" ? 1 : 0);
        if (count < 1 || count > 16)
            return fail("Ref resolution requires at most 16 candidates; use a full commit permalink");
        const matches = [];
        for (let length = 1; length <= count; length++) {
            const ref = target.tail.slice(0, length).join("/");
            try {
                matches.push({ ...await commit(ref), ref, path: target.tail.slice(length) });
            }
            catch (error) {
                if (!(error instanceof GitHubRefNotFoundError) && (!(error instanceof Error) || error.message !== "GitHub HTTP 404"))
                    throw error;
            }
        }
        if (matches.length !== 1)
            return fail(matches.length ? "Ambiguous GitHub ref/path; use a full commit permalink" : "GitHub ref unavailable; use a full commit permalink");
        resolved = matches[0];
    }
    if (resolved.path.length > 16)
        return fail("GitHub path exceeds 16 directory levels");
    const path = resolved.path.join("/");
    const canonical = (kind, parts) => `${base}/${kind}/${resolved.sha}${parts.length ? "/" + parts.map(encodeURIComponent).join("/") : ""}`;
    const metadata = { requested_ref: resolved.ref, commit_sha: resolved.sha, path };
    const tree = async (sha) => {
        const value = (await get(`/git/trees/${sha}`)).value;
        if (value?.sha !== sha || !Array.isArray(value.tree) || typeof value.truncated !== "boolean")
            return fail("Invalid GitHub tree response");
        const entries = value.tree.map((entry) => {
            if (!entry || typeof entry.path !== "string" || !entry.path || entry.path.length > 4096 || /[\/\x00]/.test(entry.path) || !SHA.test(entry.sha ?? "") || !["tree", "blob", "commit"].includes(entry.type) || typeof entry.mode !== "string")
                return fail("Invalid GitHub tree entry");
            return { path: entry.path, sha: entry.sha, type: entry.type, mode: entry.mode };
        });
        return { entries, truncated: value.truncated };
    };
    const blob = async (entry) => {
        if (entry.type !== "blob")
            return fail("Requested path is not a text file (submodules are not followed)");
        const value = (await get(`/git/blobs/${entry.sha}`)).value;
        if (value?.sha !== entry.sha || value.encoding !== "base64" || typeof value.content !== "string" || !Number.isSafeInteger(value.size) || value.size < 0 || value.size > MAX_FILE_BYTES || value.content.length > 1_400_000)
            return fail("GitHub file unavailable or exceeds 1 MB");
        const encoded = value.content.replace(/\s/g, "");
        const bytes = Buffer.from(encoded, "base64");
        if (bytes.length !== value.size || bytes.toString("base64") !== encoded)
            return fail("Invalid GitHub blob encoding");
        const sha = createHash(entry.sha.length === 40 ? "sha1" : "sha256").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
        if (sha !== entry.sha)
            return fail("GitHub blob identity mismatch");
        let text;
        try {
            text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        }
        catch {
            return fail("GitHub file is not valid UTF-8 text");
        }
        if (text.includes("\0"))
            return fail("Binary GitHub files are unsupported");
        return text;
    };
    let directory = await tree(resolved.tree);
    let entry;
    for (const [index, part] of resolved.path.entries()) {
        entry = directory.entries.find((item) => item.path === part);
        if (!entry)
            return fail(directory.truncated ? "Path absent from a truncated GitHub tree" : "GitHub path not found at resolved commit");
        if (index < resolved.path.length - 1 || target.kind !== "blob") {
            if (entry.type !== "tree")
                return fail("GitHub path is not a directory; symlinks and submodules are not followed");
            directory = await tree(entry.sha);
        }
    }
    if (target.kind === "blob") {
        if (!entry)
            return fail("File path is required");
        const text = await blob(entry);
        let selection;
        if (target.anchor) {
            const lines = /^#L([1-9]\d*)(?:-L([1-9]\d*))?$/.exec(target.anchor);
            if (lines) {
                selection = { start_line: Number(lines[1]), end_line: Number(lines[2] ?? lines[1]) };
                if (!Number.isSafeInteger(selection.end_line) || selection.end_line < selection.start_line)
                    return fail("Invalid GitHub line anchor");
            }
        }
        return { text, literal: true, links: [], selection, metadata: { ...metadata, kind: entry.mode === "120000" ? "symlink" : "file", blob_sha: entry.sha, canonical_url: canonical("blob", resolved.path), complete: true, ...(target.anchor && !selection ? { anchor_unavailable: target.anchor.slice(0, 300) } : {}) } };
    }
    const selected = directory.entries.slice(0, 200);
    const links = selected.filter((item) => item.type !== "commit").map((item) => ({ url: canonical(item.type === "tree" ? "tree" : "blob", [...resolved.path, item.path]), text: item.path, kind: "link" }));
    const parts = [`# ${target.owner}/${target.repo}${path ? "/" + path : ""}`, `Commit: ${resolved.sha}`, ...selected.map((item) => `- ${item.path} (${item.mode === "120000" ? "symlink" : item.type})`)];
    let readme;
    if (target.kind === "repo") {
        const candidate = directory.entries.find((item) => item.path === "README.md") ?? directory.entries.find((item) => /^readme(?:\.(?:md|markdown|rst|txt))?$/i.test(item.path));
        if (candidate?.type === "blob" && candidate.mode !== "120000") {
            try {
                const text = await blob(candidate);
                parts.push(`## ${candidate.path}\n\n${text.slice(0, 60_000)}`);
                readme = { path: candidate.path, blob_sha: candidate.sha, url: canonical("blob", [candidate.path]), truncated: text.length > 60_000 };
            }
            catch (error) {
                if (!(error instanceof GitHubSourceError) && !(error instanceof Error && /^GitHub HTTP \d+$/.test(error.message)))
                    throw error;
                readme = { path: candidate.path, unavailable: true };
            }
        }
    }
    const truncated = directory.truncated || directory.entries.length > selected.length;
    return { text: parts.join("\n\n"), links, linksTruncated: truncated, metadata: { ...metadata, kind: target.kind, canonical_url: canonical("tree", resolved.path), tree_truncated: truncated, returned_entries: selected.length, complete: false, ...(readme ? { readme } : {}) } };
}

import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createWebReadTool } from "../src/web.js";
import { createGitHubReader } from "../src/github-read.js";
import { GitHubSourceError } from "../src/github-files.js";
import { DocumentStore } from "../src/documents.js";

const commitSha = "c".repeat(40), rootSha = "d".repeat(40), dirSha = "e".repeat(40);
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const sha = (bytes: Buffer) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
const call = async (tool: any, input: any) => (await tool.execute("test", input)).details;

function fixture(text: string | Buffer, options: { refs?: string[]; private?: boolean; badHash?: boolean; mode?: string } = {}) {
	const bytes = Buffer.isBuffer(text) ? text : Buffer.from(text), blobSha = sha(bytes);
	const calls: string[] = [];
	const fetch = vi.fn(async (url: string, init?: RequestInit) => {
		calls.push(url); init?.signal?.throwIfAborted();
		const path = new URL(url).pathname.replace("/repos/o/r", "");
		if (!path) return json({ private: options.private ?? false, visibility: options.private ? "private" : "public", default_branch: "main" });
		if (path.startsWith("/commits/")) {
			const ref = decodeURIComponent(path.slice(9));
			return (options.refs ?? ["main", commitSha]).includes(ref) ? json({ sha: commitSha, commit: { tree: { sha: rootSha } } }) : json({ message: `No commit found for SHA: ${ref}` }, 422);
		}
		if (path === `/git/trees/${rootSha}`) return json({ sha: rootSha, truncated: false, tree: [
			{ path: "src", sha: dirSha, type: "tree", mode: "040000" },
			{ path: "README.md", sha: blobSha, type: "blob", mode: "100644" },
		] });
		if (path === `/git/trees/${dirSha}`) return json({ sha: dirSha, truncated: false, tree: [{ path: "file.ts", sha: blobSha, type: "blob", mode: options.mode ?? "100644" }] });
		if (path === `/git/blobs/${blobSha}`) return json({ sha: blobSha, encoding: "base64", size: bytes.length, content: (options.badHash ? Buffer.alloc(bytes.length, 120) : bytes).toString("base64") });
		throw new Error(`Unexpected request: ${url}`);
	});
	const store = new DocumentStore();
	return { tool: createWebReadTool(undefined, fetch, store), fetch, calls, blobSha, store };
}

describe("versioned GitHub text sources", () => {
	it("preserves ordinary public GitHub pages that are not repositories", async () => {
		const fetch = vi.fn(async (url: string) => url.startsWith("https://api.github.com/") ? json({}, 404) : new Response(`<main>${"Public topic description. ".repeat(40)}</main>`, { headers: { "content-type": "text/html" } }));
		const result = await call(createWebReadTool(undefined, fetch), { url: "https://github.com/topics/python" });
		expect(result.github).toMatchObject({ adapter: "unavailable", fallback: "public_html" });
		expect(result.text).toContain("Public topic description");
	});
	it("reads a line anchor in a large file literally, with immutable identity and offline continuation", async () => {
		const lines = Array.from({ length: 1200 }, (_, i) => i === 0 ? "# literal comment, not a heading" : i === 4 ? "```embedded data fence" : `${i}: ${"long content ".repeat(5)}`);
		const text = lines.join("\r\n") + "\r\n";
		const f = fixture(text);
		const result = await call(f.tool, { url: "https://github.com/o/r/blob/main/src/file.ts#L500-L502", max_chars: 500 });
		expect(result.text).toBe(lines.slice(499, 502).join("\r\n") + "\r\n");
		expect(result.github).toMatchObject({ commit_sha: commitSha, blob_sha: f.blobSha, canonical_url: `https://github.com/o/r/blob/${commitSha}/src/file.ts` });
		expect(result.line_spans[0]).toMatchObject({ start_line: 500, end_line: 502 });
		expect(result.outline).toBeUndefined();
		expect(result.outline_truncated).toBeUndefined();
		const requests = f.calls.length;
		const found = await call(f.tool, { document_id: result.document_id, find_text: "1100:", max_chars: 500 });
		expect(found.text).toContain("1100:"); expect(found.omitted_spans).toBeUndefined();
		const start = await call(f.tool, { document_id: result.document_id, start_line: 4, end_line: 20, max_chars: 500 });
		const next = await call(f.tool, { cursor: start.next_cursor });
		expect(next.text.length).toBeGreaterThan(0); expect(next.line_spans[0].start_line).toBeGreaterThanOrEqual(4);
		expect(f.calls).toHaveLength(requests);
	});
	it("resolves slash-containing refs and refuses ambiguous paths", async () => {
		const f = fixture("one\ntwo\n", { refs: ["feature/a"] });
		expect((await call(f.tool, { url: "https://github.com/o/r/blob/feature/a/src/file.ts" })).github.requested_ref).toBe("feature/a");
		const ambiguous = fixture("x", { refs: ["feature", "feature/a"] });
		await expect(call(ambiguous.tool, { url: "https://github.com/o/r/blob/feature/a/src/file.ts" })).rejects.toThrow("Ambiguous");
		expect(ambiguous.calls.every((url) => url.startsWith("https://api.github.com/"))).toBe(true);
	});
	it("uses only the resolved commit's tree, reads a shallow directory, and returns a root README", async () => {
		const f = fixture("# Actual README\nEvidence\n");
		const directory = await call(f.tool, { url: `https://github.com/o/r/tree/${commitSha}/src` });
		expect(directory.text).toContain("file.ts"); expect(f.calls.some((url) => url.includes("/git/blobs/"))).toBe(false);
		expect(f.store.links(directory.document_id).links[0]?.url).toBe(`https://github.com/o/r/blob/${commitSha}/src/file.ts`);
		const root = await call(f.tool, { url: "https://github.com/o/r" });
		expect(root.text).toContain("Actual README"); expect(root.github.readme.blob_sha).toBe(f.blobSha);
	});
	it("does not replace invalid blob evidence with HTML or lossy text", async () => {
		for (const [f, message] of [
			[fixture("right", { badHash: true }), "GitHub blob identity mismatch"],
			[fixture(Buffer.from([255, 10])), "GitHub file is not valid UTF-8 text"],
			[fixture(Buffer.from([0, 10])), "Binary GitHub files are unsupported"],
		] as const) {
			const result = call(f.tool, { url: `https://github.com/o/r/blob/${commitSha}/src/file.ts` });
			await expect(result).rejects.toBeInstanceOf(GitHubSourceError);
			await expect(result).rejects.toMatchObject({ message });
			expect(f.calls.every((url) => url.startsWith("https://api.github.com/"))).toBe(true);
		}
	});
	it("does not follow symlinks, validates line bounds, and verifies public status before contents", async () => {
		const f = fixture("../target.txt", { mode: "120000" });
		const result = await call(f.tool, { url: `https://github.com/o/r/blob/${commitSha}/src/file.ts` });
		expect(result.github.kind).toBe("symlink"); expect(result.text).toBe("../target.txt");
		await expect(call(f.tool, { url: `https://github.com/o/r/blob/${commitSha}/src/file.ts#L99` })).rejects.toThrow("outside file");
		const privateRepo = fixture("secret", { private: true });
		await expect(createGitHubReader(privateRepo.fetch)("https://github.com/o/r")).rejects.toThrow("verified public");
		expect(privateRepo.calls).toHaveLength(1);
	});
});

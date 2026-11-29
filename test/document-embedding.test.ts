import { afterEach, expect, test, vi } from "vitest";
import { createLocalEmbeddingClient } from "../src/document-embedding.js";
afterEach(() => vi.unstubAllGlobals());
const client = () => createLocalEmbeddingClient({ endpoint: "http://127.0.0.1:19299", profile: "pinned-weights-projection-runtime" });
const vector = Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0);
test("local embedding authority cannot be redirected to remote URLs or ambient credentials", () => {
	for (const endpoint of ["https://127.0.0.1", "http://example.org", "http://user:secret@localhost", "http://localhost/?key=secret"]) expect(() => createLocalEmbeddingClient({ endpoint, profile: "pin" })).toThrow("loopback");
});
test("the protocol distinguishes formatted query text and typed image input", async () => {
	const request = vi.fn(async () => new Response(JSON.stringify({ data: [{ index: 0, embedding: vector }] })));
	vi.stubGlobal("fetch", request); const model = client();
	await model.embedText(["What changed?"], "query"); await model.embedImage("aGVsbG8=");
	expect(JSON.parse(request.mock.calls[0]![1]!.body as string).input).toEqual(["task: search result | query: What changed?"]);
	expect(JSON.parse(request.mock.calls[1]![1]!.body as string).input[0].content[0].type).toBe("image_url");
	expect(request.mock.calls[0]![1]!.redirect).toBe("error");
});
test("corrupt, short and duplicate indexed responses cannot become committed vectors", async () => {
	const request = vi.fn(); vi.stubGlobal("fetch", request); const model = client();
	for (const data of [[], [{ index: 1, embedding: vector }], [{ index: 0, embedding: [1] }], [{ index: 0, embedding: vector.map(() => 0) }]]) {
		request.mockResolvedValueOnce(new Response(JSON.stringify({ data })));
		await expect(model.embedText(["evidence"], "document")).rejects.toThrow();
	}
	request.mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ index: 0, embedding: vector }, { index: 0, embedding: vector }] })));
	await expect(model.embedText(["one", "two"], "document")).rejects.toThrow("indices");
});
test("changing model identity or vector dimensions changes index identity", () => {
	const a = client(); const b = createLocalEmbeddingClient({ endpoint: "http://127.0.0.1:19299", profile: "other-weights" });
	const c = createLocalEmbeddingClient({ endpoint: "http://127.0.0.1:19299", profile: "pinned-weights-projection-runtime", dimensions: 256 });
	expect(a.profile).not.toBe(b.profile); expect(a.profile).not.toBe(c.profile);
});

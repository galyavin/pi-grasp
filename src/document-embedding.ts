import { createHash } from "node:crypto";

export const DOCUMENT_VIEWS = ["text", "semantic", "visual", "ocr", "structure"] as const;
export type DocumentView = typeof DOCUMENT_VIEWS[number];

/** Frozen execution authority, independent of saved coverage or encoder capability.
 * Omission preserves ordinary-Pi defaults. Visual means image-vector indexing/
 * retrieval, not permission to attach original evidence images to Pi.
 */
export function documentViewAuthority(allowedViews?: readonly DocumentView[]): (views: readonly DocumentView[]) => void {
	if (allowedViews !== undefined && (!Array.isArray(allowedViews) || allowedViews.some(view => !DOCUMENT_VIEWS.includes(view)))) throw new Error("invalid allowed document views");
	const allowed = new Set(allowedViews ?? DOCUMENT_VIEWS);
	return views => {
		if (!Array.isArray(views) || !views.length || views.some(view => !DOCUMENT_VIEWS.includes(view))) throw new Error("invalid document views");
		for (const view of views) if (!allowed.has(view)) throw new Error(`Document view ${view} is not admitted by the frozen host grant`);
	};
}

export interface DocumentEmbeddingClient {
	/** Identity of weights, precision, projection, task formatting and dimensions. */
	profile: string;
	dimensions: number;
	embedText(texts: string[], kind: "query" | "document", signal?: AbortSignal): Promise<number[][]>;
	embedImage(data: string, signal?: AbortSignal): Promise<number[]>;
}
export interface LocalEmbeddingConfiguration {
	endpoint: string;
	/** An explicit revision/precision identity; changing it rebuilds derived vectors. */
	profile: string;
	dimensions?: number;
	/** Explicit per-request budget for both text and images; defaults are 30s text / 120s image. */
	timeoutMs?: number;
	/** Optional frozen authority; omission retains standalone defaults. */
	allowedViews?: readonly DocumentView[];
}
export function normalizedVector(value: unknown, dimensions: number): number[] {
	if (!Array.isArray(value) || value.length !== dimensions || value.some(n => typeof n !== "number" || !Number.isFinite(n))) throw new Error("embedding returned incompatible dimensions or nonfinite values");
	const norm = Math.hypot(...value);
	if (!Number.isFinite(norm) || norm < 1e-12) throw new Error("embedding returned a zero vector");
	return value.map(n => n / norm);
}

/** A host-granted loopback client, separate from public-source transport. */
export function createLocalEmbeddingClient(config: LocalEmbeddingConfiguration): DocumentEmbeddingClient {
	const assertViews = documentViewAuthority(config.allowedViews);
	// Visual search uses a text query against image vectors, not semantic
	// document indexing. Freeze this independently of the mutable config.
	const queryView = config.allowedViews?.includes("semantic") !== false ? "semantic" : "visual";
	const url = new URL(config.endpoint);
	if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.username || url.password || url.search || url.hash) throw new Error("embedding endpoint must be an explicit HTTP loopback URL without credentials");
	if (url.hostname === "localhost") url.hostname = "127.0.0.1";
	if (!config.profile || config.profile.length > 500) throw new Error("embedding profile must identify the admitted model/runtime");
	const dimensions = config.dimensions ?? 768;
	if (![128, 256, 512, 768].includes(dimensions)) throw new Error("unsupported EG2 dimensions");
	const textTimeout = config.timeoutMs ?? 30_000;
	// Local page vision can exceed the text budget even with a ready encoder.
	// This request budget never extends an enclosing work deadline or cancellation.
	const imageTimeout = config.timeoutMs ?? 120_000;
	if (!Number.isInteger(textTimeout) || textTimeout < 1 || textTimeout > 120_000) throw new Error("invalid embedding timeout");
	const endpoint = new URL(url.pathname.endsWith("/embeddings") ? url.href : `${url.href.replace(/\/$/, "")}/v1/embeddings`);
	const profile = createHash("sha256").update(JSON.stringify({ model: config.profile, dimensions, format: "eg2-search-title-passage1800-structure-utf16-v3", image: "typed-content-v1" })).digest("hex");
	const request = async (input: unknown[], timeout: number, signal?: AbortSignal): Promise<number[][]> => {
		const combined = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
		const response = await fetch(endpoint, { method: "POST", redirect: "error", signal: combined, headers: { "content-type": "application/json" }, body: JSON.stringify({ input, encoding_format: "float" }) });
		let size = 0;
		const parts: Uint8Array[] = [];
		const reader = response.body?.getReader();
		try {
			if (reader) for (;;) {
				const next = await reader.read();
				if (next.done) break;
				size += next.value.byteLength;
				if (size > 2_000_000) throw new Error("embedding response exceeds byte bound");
				parts.push(next.value);
			}
		} finally { await reader?.cancel().catch(() => {}); }
		if (!response.ok) throw new Error(`local embedding request failed: HTTP ${response.status}`);
		const body = JSON.parse(Buffer.concat(parts).toString("utf8"));
		if (!Array.isArray(body.data) || body.data.length !== input.length) throw new Error("embedding response count differs from request");
		const seen = new Set<number>();
		const output: number[][] = Array(input.length);
		for (const item of body.data) {
			if (!Number.isInteger(item.index) || item.index < 0 || item.index >= input.length || seen.has(item.index)) throw new Error("invalid embedding response indices");
			seen.add(item.index);
			const vector = normalizedVector(item.embedding, 768);
			output[item.index] = normalizedVector(vector.slice(0, dimensions), dimensions);
		}
		return output;
	};
	return {
		profile, dimensions,
		embedText(texts, kind, signal) {
			assertViews([kind === "document" ? "semantic" : queryView]);
			if (!texts.length || texts.length > 8 || texts.some(t => typeof t !== "string" || t.length > 6500)) throw new Error("embedding text batch exceeds admitted input bounds");
			return request(texts.map(t => kind === "query" ? `task: search result | query: ${t}` : t.startsWith("title: ") ? t : `title: none | text: ${t}`), textTimeout, signal);
		},
		async embedImage(data, signal) {
			assertViews(["visual"]);
			if (data.length > 4_000_000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new Error("invalid bounded page image");
			return (await request([{ content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${data}` } }] }], imageTimeout, signal))[0]!;
		},
	};
}

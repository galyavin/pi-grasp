import { load } from "cheerio";
import { describe, expect, it, vi } from "vitest";
import { pageMetadata } from "../src/page-metadata.js";
import { DocumentStore, prepareHtml } from "../src/documents.js";
import { createWebReadTool } from "../src/web.js";

const current = "https://example.com/guide";
const ld = (data: unknown) => `<script type="application/ld+json">${JSON.stringify(data)}</script>`;
const parse = (html: string) => pageMetadata(load(html), current);
const article = { "@type": "Article", url: current, headline: "Retry policy", author: { name: "API Team" }, datePublished: "2026-09-20T12:01:02+03:00" };
const content = '<main><h1>Retry policy</h1>' + '<p>Honor Retry-After; except when the operation is unsafe. 😀</p>'.repeat(24) + '</main>';
const head = `<html lang="en"><head><title>Retry &amp; policy</title><meta name="author" content="Head Author"><link rel="canonical" href="https://canonical.example/original">${ld(article)}</head>`;
const html = head + '<body><div>' + 'Unrelated catalog. '.repeat(100) + '</div>' + content + '</body></html>';
const invoke = async (tool: any, input: any): Promise<any> => (await tool.execute("metadata", input)).details;

describe("source-declared page metadata", () => {
	it("preserves head declarations, provenance and complete date strings before removing scripts", () => {
		const prepared = prepareHtml(head + content + '</html>', current, undefined, true);
		expect(prepared.html).not.toContain('application/ld+json');
		expect(prepared.pageMetadata).toMatchObject({
			status: "source_declared", title: "Retry & policy", authors: ["Head Author"], language: "en",
			canonical_url: "https://canonical.example/original", published_time: article.datePublished,
			sources: { title: "html:title", authors: "meta:author", published_time: "json_ld" },
			json_ld: { status: "matched", script_index: 0, pointer: "" },
		});
		expect(prepared.pageMetadata?.issues).toBeUndefined();
	});

	it("retains attributed scientific citation declarations without conflating date meanings", () => {
		const result = parse('<head>' +
			'<meta property="og:title" name="citation_title" content="Preprint title"><meta name="citation_title" content="Published title">' +
			'<meta name="citation_author" content="First Author"><meta name="citation_author" content="Second Author">' +
			'<meta name="citation_date" content="2024-01-02"><meta name="citation_publication_date" content="2024-02-03"><meta name="citation_online_date" content="2024-02-04">' +
			'<meta name="citation_doi" content="10.1234/one"><meta name="citation_doi" content="10.1234/two">' +
			'<meta name="citation_arxiv_id" content="2601.01234"><meta name="citation_pdf_url" content="/paper.pdf">' +
			'<meta name="article:modified_time" content="2024-03-05"></head>');
		expect(result.citation_declarations).toEqual([
			{ field: "title", source: "meta:citation_title", value: "Preprint title" },
			{ field: "title", source: "meta:citation_title", value: "Published title" },
			{ field: "author", source: "meta:citation_author", value: "First Author" },
			{ field: "author", source: "meta:citation_author", value: "Second Author" },
			{ field: "date", source: "meta:citation_date", value: "2024-01-02" },
			{ field: "publication_date", source: "meta:citation_publication_date", value: "2024-02-03" },
			{ field: "online_date", source: "meta:citation_online_date", value: "2024-02-04" },
			{ field: "doi", source: "meta:citation_doi", value: "10.1234/one" },
			{ field: "doi", source: "meta:citation_doi", value: "10.1234/two" },
			{ field: "arxiv_id", source: "meta:citation_arxiv_id", value: "2601.01234" },
			{ field: "pdf_url", source: "meta:citation_pdf_url", value: "/paper.pdf", resolved_url: "https://example.com/paper.pdf" },
		]);
		expect(result.issues).toEqual(expect.arrayContaining(["conflicting_citation_title", "conflicting_citation_doi"]));
		expect(result.published_time).toBeUndefined();
		expect(result.modified_time).toBe("2024-03-05");
		expect(result.sources.modified_time).toBe("meta:article:modified_time");
		expect(result.citation_declarations_omitted).toBeUndefined();
	});

	it("bounds citation values and declaration counts with explicit omission", () => {
		const markup = '<head>' + Array.from({ length: 5 }, (_, i) => `<meta name="citation_title" content="Title ${i}">`).join("") +
			Array.from({ length: 12 }, (_, i) => `<meta name="citation_author" content="Author ${i}">`).join("") +
			'<meta name="citation_author" content="' + 'x'.repeat(201) + '"></head>';
		const result = parse(markup);
		expect(result.citation_declarations?.filter(item => item.field === "title")).toHaveLength(4);
		expect(result.citation_declarations?.filter(item => item.field === "author")).toHaveLength(10);
		expect(result.citation_declarations_omitted).toBe(true);
		expect(result.issues).toEqual(expect.arrayContaining(["conflicting_citation_title", "value_limit"]));
		expect(JSON.stringify(result).length).toBeLessThan(11_000);
	});

	it("omits declarations at the serialized metadata budget instead of exceeding it", () => {
		const longUrl = (index: number) => `https://example.com/${"x".repeat(1900)}-${index}.pdf`;
		const markup = '<head>' + Array.from({ length: 4 }, (_, i) => `<meta name="citation_pdf_url" content="${longUrl(i)}">`).join("") +
			Array.from({ length: 4 }, (_, i) => `<meta name="citation_title" content="${String(i).repeat(500)}">`).join("") +
			Array.from({ length: 10 }, (_, i) => `<meta name="citation_author" content="${String(i).repeat(200)}">`).join("") + '</head>';
		const result = parse(markup);
		expect(result.citation_declarations_omitted).toBe(true);
		expect(result.citation_declarations!.length).toBeLessThan(18);
		expect(JSON.stringify(result).length).toBeLessThan(11_000);
	});

	it("ignores a foreign article that appears first, without merging its fields", () => {
		const foreign = { ...article, url: "https://example.com/recommendation", author: { name: "Wrong Author" }, datePublished: "2001-01-01", dateModified: "2002-01-01" };
		const result = parse(ld([foreign, article]));
		expect(result).toMatchObject({ authors: ["API Team"], published_time: article.datePublished, json_ld: { status: "matched", pointer: "/1" } });
		expect(result.modified_time).toBeUndefined();
	});

	it("resolves common graph page/author references, preferring the associated article over its page wrapper", () => {
		const result = parse(ld({ "@context": "https://schema.org", "@graph": [
			{ "@id": "#page", "@type": "WebPage", url: current, name: "Wrapper", dateModified: "2001-01-01" },
			{ "@id": "#person", "@type": "Person", name: "API Team" },
			{ "@id": "#article", "@type": "TechArticle", mainEntityOfPage: { "@id": "#page" }, headline: "Article", author: [{ "@id": "#person" }, { name: "Editor" }], dateModified: "2026-09-21T01:00:00Z", inLanguage: "en-GB" },
		] }));
		expect(result).toMatchObject({ title: "Article", authors: ["API Team", "Editor"], modified_time: "2026-09-21T01:00:00Z", language: "en-GB", json_ld: { status: "matched", pointer: "/@graph/2" } });
	});

	it.each([
		["two matching articles", [article, { ...article, author: { name: "Another" } }]],
		["conflicting page identities", { ...article, mainEntityOfPage: "https://example.com/other" }],
		["ambiguous graph reference", { "@graph": [{ "@type": "WebPage", "@id": "#p", url: current }, { "@type": "WebPage", "@id": "#p", url: current }] , "@type": "Article", url: current, mainEntityOfPage: { "@id": "#p" } }],
	])("withholds ambiguous JSON-LD: %s", (_label, data) => {
		const result = parse('<title>Head title survives</title>' + ld(data));
		expect(result).toMatchObject({ title: "Head title survives", json_ld: { status: "unavailable", reason: "ambiguous" } });
		expect(result.authors).toBeUndefined();
		expect(result.published_time).toBeUndefined();
	});

	it("does not authorize identity through canonical, base, query removal, or dateCreated", () => {
		for (const url of ["https://other.example/guide", `${current}?other=1`, `${current}/`]) {
			const result = parse(`<base href="https://other.example/"><link rel="canonical" href="${url}">` + ld({ ...article, url }));
			expect(result.json_ld).toMatchObject({ status: "unavailable", reason: "no_page_match" });
			expect(result.authors).toBeUndefined();
		}
		expect(parse(ld({ "@type": "WebPage", "@id": "#page", dateCreated: "2000-01-01" })).published_time).toBeUndefined();
		expect(parse(ld({ "@type": "Article", headline: "No identity" })).json_ld.reason).toBe("no_page_match");
		const prepared = prepareHtml('<base href="https://assets.example/base/"><link rel="canonical" href="original">' + ld({ ...article, url: "guide" }), current, undefined, true);
		expect(prepared.pageMetadata).toMatchObject({ canonical_url: "https://assets.example/base/original", json_ld: { status: "unavailable", reason: "no_page_match" } });
		expect(prepared.baseUrl).toBe("https://assets.example/base/");
	});

	it("distinguishes absent, unsupported and malformed JSON-LD", () => {
		expect(parse('<p>No metadata</p>').json_ld).toEqual({ status: "absent" });
		expect(parse(ld({ "@type": "Product", url: current, name: "Widget" })).json_ld.reason).toBe("unsupported_type");
		expect(parse(ld({ "@context": "https://foreign.example/schema", ...article })).json_ld.reason).toBe("unsupported_context");
		expect(parse(ld({ ...article, author: { "@context": { name: "not-a-name" }, name: "Alias" } })).json_ld.reason).toBe("unsupported_context");
		expect(parse(ld(null)).json_ld.reason).toBe("unsupported_shape");
		const malformed = parse(ld(article) + '<script type="application/ld+json">{"@type":</script>');
		expect(malformed.json_ld.reason).toBe("malformed");
		expect(malformed.authors).toBeUndefined();
	});

	it("preserves URL path/query identity instead of applying prose whitespace cleanup", () => {
		for (const suffix of ["/a  b", "?topic=a  b"]) {
			const declared = current + suffix;
			const markup = load(`<link rel="canonical" href="${declared}">` + ld({ ...article, url: declared }));
			const different = pageMetadata(markup, declared.replace("  ", "%20"));
			expect(different.json_ld.reason).toBe("no_page_match");
			expect(different.authors).toBeUndefined();
			expect(different.canonical_url).toBe(new URL(declared).href);
			expect(pageMetadata(markup, new URL(declared).href).json_ld.status).toBe("matched");
		}
	});

	it("requires a page declaration rather than an entity ID alone", () => {
		for (const id of ["#recommended", current, `${current}#recommended`]) {
			const result = parse(ld({ "@type": "Article", "@id": id, headline: "Unrelated article", author: { name: "Wrong Author" } }));
			expect(result.json_ld).toEqual({ status: "unavailable", reason: "no_page_match" });
			expect(result.title).toBeUndefined();
			expect(result.authors).toBeUndefined();
		}
	});

	it("does not bypass a graph page identity or publish an incomplete author list", () => {
		for (const reference of ["#page", { "@id": "#page" }]) {
			const result = parse(ld({ "@graph": [
				{ "@type": "WebPage", "@id": "#page", url: "https://other.example/article" },
				{ "@type": "Article", mainEntityOfPage: reference, author: "Wrong Author" },
			] }));
			expect(result.json_ld.reason).toBe("no_page_match");
			expect(result.authors).toBeUndefined();
		}
		const result = parse(ld({ "@graph": [
			{ ...article, author: [{ name: "Known" }, { "@id": "#person" }] },
			{ "@id": "#person", name: "First" }, { "@id": "#person", name: "Second" },
		] }));
		expect(result.json_ld.status).toBe("matched");
		expect(result.authors).toBeUndefined();
		expect(result.issues).toContain("unsupported_authors");
	});

	it("bounds bytes, script count, JSON depth/work and DOM traversal without guessing from a prefix", () => {
		const nested = (depth: number) => '['.repeat(depth) + '0' + ']'.repeat(depth);
		const cases = [
			ld({ ...article, body: "x".repeat(65_536) }),
			ld(article).repeat(9),
			ld({ ...article, body: "x".repeat(60_000) }).repeat(5),
			`<script type="application/ld+json">${nested(1000)}</script>`,
			ld({ ...article, ignored: Array(4100).fill(1) }),
			'<div>'.repeat(70) + ld(article) + '</div>'.repeat(70),
			'<i></i>'.repeat(20_001) + ld(article),
		];
		for (const markup of cases) {
			const result = parse('<title>Retained head</title>' + markup);
			expect(result).toMatchObject({ title: "Retained head", json_ld: { status: "unavailable", reason: "limit" } });
			expect(result.authors).toBeUndefined();
		}
		expect(parse(`<script type="application/ld+json">{"@context":${nested(1000)}}</script>`).json_ld.reason).toBe("unsupported_context");
	});

	it("reports conflicting and overlong declarations, with bounded serialized output", () => {
		const result = parse('<title>One</title><title>Two</title><meta name="constructor" content="No claim"><link rel="canonical" href="/one"><link rel="canonical" href="/two">' + '<meta name="author" content="' + 'x'.repeat(201) + '">');
		expect(result.title).toBeUndefined();
		expect(result.canonical_url).toBeUndefined();
		expect(result.authors).toBeUndefined();
		expect(result.issues).toEqual(expect.arrayContaining(["conflicting_title", "conflicting_canonical_url", "value_limit"]));
		const bounded = parse(ld({ ...article, author: Array.from({ length: 10 }, (_, i) => ({ name: String.fromCharCode(i < 8 ? i + 1 : i + 6).repeat(200) })) }));
		expect(JSON.stringify(bounded).length).toBeLessThan(12_000);
		expect(bounded.issues).toContain("output_limit");
	});
});

describe("metadata through web_read and retained navigation", () => {
	it("keeps declarations in main/full/cursor views without changing offsets, URL, acquisition time or link base", async () => {
		const store = new DocumentStore();
		const fetch = vi.fn(async () => new Response(html.replace('</head>', '<base href="https://assets.example/"></head>').replace('</main>', '<a href="details">Details</a></main>'), { headers: { "content-type": "text/html" } }));
		const read = createWebReadTool(undefined, fetch, store);
		const out = await invoke(read, { url: current, max_chars: 500 });
		expect(out).toMatchObject({ url: current, extraction: "landmark", full_document_available: true, page_metadata: { title: "Retry & policy", authors: ["Head Author"], published_time: article.datePublished } });
		expect(out.acquired_at).not.toBe(article.datePublished);
		expect(store.links(out.document_id)).toMatchObject({ url: current, links: expect.arrayContaining([expect.objectContaining({ url: "https://assets.example/details" })]) });
		const full = await invoke(read, { document_id: out.full_document_id });
		const next = await invoke(read, { cursor: out.next_cursor });
		const canonical = await invoke(read, { document_id: out.document_id });
		const focused = await invoke(read, { document_id: out.document_id, find_text: "Retry-After" });
		for (const view of [full, next, canonical, focused]) expect(view.page_metadata).toEqual(out.page_metadata);
		for (const view of [out, next, focused]) for (const span of view.spans) expect(view.text.slice(span.output_start, span.output_end)).toBe(canonical.text.slice(span.start, span.end));
		out.page_metadata.authors[0] = "Mutated result";
		expect((await invoke(read, { document_id: out.document_id })).page_metadata.authors).toEqual(["Head Author"]);
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it.each(["reducer", "visible_text"])("preserves metadata when the browser uses %s, associating against the final URL", async (extraction) => {
		const visibleText = 'Visible operation, with a qualification. '.repeat(60);
		const renderer = { render: vi.fn(async () => ({
			html: head + (extraction === "visible_text" ? '<body><button>' + visibleText + '</button></body></html>' : content + '</html>'),
			visibleText, finalUrl: current, settled: true,
		})) };
		const fetch = vi.fn(async () => { throw new Error("Unexpected request"); });
		const read = createWebReadTool(renderer, fetch);
		const out = await invoke(read, { url: "https://example.com/redirect", render: "always" });
		expect(out).toMatchObject({ acquisition: "rendered", extraction, url: "https://example.com/redirect", final_url: current, page_metadata: { published_time: article.datePublished, json_ld: { status: "matched" } } });
		expect((await invoke(read, { document_id: out.document_id })).page_metadata).toEqual(out.page_metadata);
		expect(renderer.render).toHaveBeenCalledTimes(1);
		expect(fetch).not.toHaveBeenCalled();
	});

	it.each(["application/xml", "application/json", "text/plain"])("does not label %s as HTML page metadata", async (contentType) => {
		const read = createWebReadTool(undefined, async () => new Response('<title>Other format</title>' + content, { headers: { "content-type": contentType } }));
		expect((await invoke(read, { url: current })).page_metadata).toBeUndefined();
	});
});

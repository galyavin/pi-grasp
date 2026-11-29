import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createWebReadTool,
	decodeEntities,
	findSections,
	htmlToText,
	parseDuckDuckGoHtml,
	parseRedditAtom,
	readHeadings,
	reduceDocument,
	unwrapDuckDuckGoUrl,
} from "../src/web.js";
import { type RenderedAcquirer, WebRuntime } from "../src/web-runtime.js";

type Handler = (
	path: string,
	body: string,
) => { status?: number; type: string; text: string };

let server: Server | undefined;

async function listen(handler: Handler): Promise<string> {
	server = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
		request.on("end", () => {
			const result = handler(
				request.url ?? "/",
				Buffer.concat(chunks).toString("utf8"),
			);
			response.writeHead(result.status ?? 200, { "content-type": result.type });
			response.end(result.text);
		});
	});
	await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
	const address = server.address() as AddressInfo;
	return `http://127.0.0.1:${address.port}`;
}

interface InvocableTool {
	execute: (
		toolCallId: string,
		input: never,
		signal: AbortSignal | undefined,
		onProgress: undefined,
		context: never,
	) => Promise<{ content: Array<{ type: string; text?: string }> }>;
}

async function invoke(
	tool: InvocableTool,
	input: unknown,
	signal?: AbortSignal,
): Promise<Record<string, unknown>> {
	const result = await tool.execute(
		"call-1",
		input as never,
		signal,
		undefined,
		{} as never,
	);
	const content = result.content[0];
	if (!content || content.type !== "text" || content.text === undefined)
		throw new Error("Missing tool text");
	return JSON.parse(content.text) as Record<string, unknown>;
}

afterEach(() => {
	vi.unstubAllGlobals();
});

afterEach(async () => {
	if (!server) return;
	const closing = server;
	server = undefined;
	await new Promise<void>((resolve, reject) =>
		closing.close((error) => (error ? reject(error) : resolve())),
	);
});

describe("html reduction", () => {
	it("decodes entities and drops non-rendered elements while keeping block breaks", () => {
		expect(decodeEntities("a &amp; b &#39;c&#39; &#x2F; d &unknown;")).toBe(
			"a & b 'c' / d &unknown;",
		);
		expect(
			htmlToText(
				"<html><head><style>p{color:red}</style></head><body><script>bad()</script><h1>Title</h1><p>One &amp; two</p><p>Three</p><!-- gone --></body></html>",
			),
		).toBe("Title\n\nOne & two\n\nThree");
	});

	it("leaves an out-of-range numeric entity undecoded instead of throwing", () => {
		// String.fromCodePoint rejects anything above U+10FFFF, and a page can
		// contain such an entity, so decoding must not be able to fail the tool.
		expect(decodeEntities("a &#1114112; b")).toBe("a &#1114112; b");
		expect(decodeEntities("&#x110000;")).toBe("&#x110000;");
		expect(decodeEntities("&#99999999999999999999;")).toBe(
			"&#99999999999999999999;",
		);
		// The boundary itself still decodes.
		expect(decodeEntities("&#x10FFFF;")).toBe(String.fromCodePoint(0x10ffff));
		expect(() => htmlToText("<p>&#1114112;</p>")).not.toThrow();
	});

	it("recovers the real target from a DuckDuckGo redirect wrapper", () => {
		expect(
			unwrapDuckDuckGoUrl(
				"//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fdoc&rut=x",
			),
		).toBe("https://example.org/doc");
		expect(unwrapDuckDuckGoUrl("https://example.org/direct")).toBe(
			"https://example.org/direct",
		);
	});

	it("parses ranked results and stops at the requested limit", () => {
		const html = `
			<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fone.example">First &amp; best</a>
			<a class="result__snippet" href="#">Snippet <b>one</b></a>
			<a class="result__a" href="https://two.example">Second</a>
			<a class="result__snippet" href="#">Snippet two</a>
			<a class="result__a" href="https://three.example">Third</a>`;
		expect(parseDuckDuckGoHtml(html, 2)).toEqual([
			{
				title: "First & best",
				url: "https://one.example",
				snippet: "Snippet one",
			},
			{ title: "Second", url: "https://two.example", snippet: "Snippet two" },
		]);
	});
});

describe("document reduction", () => {
	const CODE = [
		"async function main() {",
		"    const data = await read();",
		"    if (data) {",
		"        console.log(data);",
		"    }",
		"}",
	].join("\n");

	it("restores line breaks a per-line-element highlighter never wrote as text", () => {
		// MongoDB's docs render one <table><tr><td> per source line for line
		// numbers; there is no literal newline anywhere in the markup. Lifting
		// without treating </tr> as a break merged six C statements into one
		// unrunnable line: "...bulk;bson_t *doc;bool r;...".
		const html =
			"<pre><table><tbody>" +
			"<tr><td>int a = 1;</td></tr>" +
			"<tr><td>int b = 2;</td></tr>" +
			"</tbody></table></pre>";
		const out = reduceDocument(html);
		const fence = out.match(/```\n([\s\S]*?)\n```/);
		expect(fence?.[1]).toBe("int a = 1;\nint b = 2;");
	});

	it('restores line breaks Shiki writes as <span class="line"> instead of tags', () => {
		// tailwindcss.com's terminal panels use exactly this shape and merged
		// "npm create vite@latest my-project" with "cd my-project" into one
		// unrunnable command.
		const html =
			"<pre><code>" +
			'<span class="line"><span>npm install</span></span>' +
			'<span class="line highlighted"><span>cd my-project</span></span>' +
			"</code></pre>";
		const out = reduceDocument(html);
		const fence = out.match(/```\n([\s\S]*?)\n```/);
		expect(fence?.[1]).toBe("npm install\ncd my-project");
	});

	it("does not treat a class merely containing the word line as a line marker", () => {
		// "underline", "headline", etc. must not fire the break -- only "line"
		// as its own space-separated class token.
		const out = reduceDocument(
			'<pre><code><span class="underline">a</span><span class="headline">b</span></code></pre>',
		);
		expect(out).toContain("```\nab\n```");
	});

	it("keeps code exactly, including indentation the text reducer would collapse", () => {
		const out = reduceDocument(`<pre><code>${CODE}</code></pre><p>After.</p>`);
		const fence = out.match(/```\n([\s\S]*?)\n```/);
		expect(fence?.[1]).toBe(CODE);
		// The whole point: a fence that lost its indentation would look like
		// code while not being the code.
		expect(out).toContain("\n        console.log(data);");
		expect(out).toContain("After.");
	});

	it("decodes entities inside code without collapsing its layout", () => {
		const out = reduceDocument(
			"<pre><code>if (a &lt; b &amp;&amp; c &gt; d) {\n    go();\n}</code></pre>",
		);
		expect(out).toContain("if (a < b && c > d) {\n    go();\n}");
	});

	it("turns headings and list items into markdown and drops page chrome", () => {
		const out = reduceDocument(
			'<nav><a href="/x">Menu One</a><a href="/y">Menu Two</a></nav>' +
				"<h1>Title</h1><h3>Sub</h3><ul><li>alpha</li><li>beta</li></ul>" +
				"<footer>Footer text</footer>",
		);
		expect(out).toContain("# Title");
		expect(out).toContain("### Sub");
		expect(out).toContain("- alpha");
		expect(out).not.toContain("Menu One");
		// Only nav is chrome wherever it appears; header, footer and aside are
		// kept because inside an article they hold the title, byline and notes.
		expect(out).toContain("Footer text");
	});

	it("reports headings with the offsets find() slices on", () => {
		const out = reduceDocument("<h1>One</h1><p>a</p><h2>Two</h2><p>b</p>");
		const heads = readHeadings(out);
		expect(heads.map((h) => [h.level, h.title])).toEqual([
			[1, "One"],
			[2, "Two"],
		]);
		expect(out.slice(heads[1]?.offset ?? 0).startsWith("## Two")).toBe(true);
	});
});

describe("findSections", () => {
	const doc = reduceDocument(
		"<h2>Alpha</h2><p>alpha body</p>" +
			"<h3>`beta.method(x)`#</h3><p>beta body</p>" +
			"<h2>Gamma</h2><p>gamma body</p>",
	);

	it("returns only the matching section, bounded by the next peer heading", () => {
		const found = findSections(doc, "beta.method", 10_000);
		expect(found.matches).toBe(1);
		expect(found.text).toContain("beta body");
		expect(found.text).not.toContain("gamma body");
		expect(found.text).not.toContain("alpha body");
	});

	it("matches through backticks, anchor marks, and case", () => {
		// Real headings look like "`fsPromises.readFile(path[, options])`#".
		expect(findSections(doc, "BETA.METHOD", 10_000).matches).toBe(1);
		expect(findSections(doc, "`beta.method`", 10_000).matches).toBe(1);
	});

	it("reports how many matched and how many fit, not just the count", () => {
		const many = reduceDocument(
			Array.from(
				{ length: 12 },
				(_unused, i) => `<h2>Item ${i}</h2><p>${"x".repeat(400)}</p>`,
			).join(""),
		);
		const bounded = findSections(many, "Item", 1000);
		// Reporting 12 matches while returning 2 sections, with no truncation
		// signal, would have the caller believe it had seen every match.
		expect(bounded.matches).toBe(12);
		expect(bounded.returned).toBeLessThan(12);
		expect(bounded.truncated).toBe(true);
		const whole = findSections(many, "Item", 1_000_000);
		expect(whole).toMatchObject({
			matches: 12,
			returned: 12,
			truncated: false,
		});
	});

	it("returns the head of the first match when nothing fits the budget", () => {
		const big = reduceDocument(`<h2>Huge</h2><p>${"y".repeat(5000)}</p>`);
		const found = findSections(big, "Huge", 500);
		// An empty result would be indistinguishable from "no such section".
		expect(found).toMatchObject({ matches: 1, returned: 1, truncated: true });
		expect(found.text.length).toBe(500);
	});

	it("walks every match through the cursor and then stops", () => {
		const many = reduceDocument(
			Array.from(
				{ length: 7 },
				(_unused, i) => `<h2>Item ${i}</h2><p>${"x".repeat(300)}</p>`,
			).join(""),
		);
		let from = 0;
		let seen = 0;
		let calls = 0;
		for (;;) {
			const page = findSections(many, "Item", 700, from);
			seen += page.returned;
			calls += 1;
			// Without a cursor the matches beyond the first budget were
			// unreachable, exactly the defect the window cursor already fixed.
			if (!page.truncated) break;
			from += page.returned;
			expect(calls).toBeLessThan(10);
		}
		expect(seen).toBe(7);
	});

	it("reports no matches rather than guessing", () => {
		const found = findSections(doc, "nothing-like-this", 10_000);
		expect(found).toEqual({
			matches: 0,
			returned: 0,
			truncated: false,
			text: "",
		});
	});

	it("never treats a comment inside a code fence as a heading", () => {
		const out = reduceDocument(
			"<h2>Setup</h2><pre><code># Install deps\nnpm ci\n# Build\nnpm run build</code></pre>",
		);
		// A shell comment is not a section; treating it as one pollutes the
		// outline and lets a section boundary land inside a code block.
		expect(readHeadings(out).map((h) => h.title)).toEqual(["Setup"]);
		expect(findSections(out, "Install deps", 10_000).matches).toBe(0);
	});

	it("keeps an article's own title when header wraps it", () => {
		// <article><header><h1> is ordinary markup; stripping header by tag
		// removed the h1 from real documentation pages.
		const out = reduceDocument(
			"<nav>Menu</nav><article><header><h1>Real Title</h1></header><p>Body text</p></article>",
		);
		expect(out).toContain("# Real Title");
		expect(out).toContain("Body text");
		expect(out).not.toContain("Menu");
	});

	it("strips the anchor mark headings render inside themselves", () => {
		const out = reduceDocument('<h2>File system<a href="#fs">#</a></h2>');
		expect(readHeadings(out).map((h) => h.title)).toEqual(["File system"]);
	});

	it("drops a heading's self-link whatever glyph it renders", () => {
		// Sites use #, the pilcrow, an emoji, or the word "link" for the same
		// permalink; matching the glyph would miss most of them.
		for (const mark of ["#", "\u00b6", "\u00a7", "\ud83d\udd17", "link", ""]) {
			const out = reduceDocument(
				`<h2>Title<a href="#x" class="anchor">${mark}</a></h2>`,
			);
			expect(readHeadings(out).map((h) => h.title)).toEqual(["Title"]);
		}
	});

	it("does not truncate a tag at a literal > inside a quoted attribute", () => {
		// discuss.python.org: <link ... media="(width >= 40rem)" rel="stylesheet"
		// .../> — a naive [^>]* tag matcher stops at that inner >, leaking the
		// attribute remainder as text. Reduced a 256KB page to 25 bytes of
		// garbage in production before this was found.
		const html =
			'<link media="(width >= 40rem)" rel="stylesheet" />' +
			"<h2>Real Heading</h2><p>Body text.</p>";
		const out = reduceDocument(html);
		expect(out).not.toContain("40rem");
		expect(out).not.toContain("rel=");
		expect(out).toContain("# Real Heading");
		expect(out).toContain("Body text.");
	});

	it("handles a quoted attribute containing a literal <, not only >", () => {
		const html = '<div data-expr="a < b">Content</div>';
		expect(reduceDocument(html)).toBe("Content");
	});

	it("keeps a title that the self-link wraps rather than decorates", () => {
		// MDN renders <h2 id="syntax"><a href="#syntax">Syntax</a></h2>.
		// Dropping the anchor wholesale left "##" and erased every section
		// heading on the page, which silently disabled find() there.
		const wrapped = reduceDocument(
			'<h2 id="s"><a class="heading-anchor" href="#s">Syntax</a></h2>',
		);
		expect(readHeadings(wrapped).map((h) => h.title)).toEqual(["Syntax"]);
		// The decoration case must still be stripped.
		const decorated = reduceDocument(
			'<h2>Title<a href="#x">\ud83d\udd17</a></h2>',
		);
		expect(readHeadings(decorated).map((h) => h.title)).toEqual(["Title"]);
	});

	it("protects comments in a multi-line code element outside pre", () => {
		const out = reduceDocument(
			"<h2>Real</h2><code># Install\nnpm ci\n# Build\nnpm run build</code>",
		);
		expect(readHeadings(out).map((h) => h.title)).toEqual(["Real"]);
	});

	it("keeps a title that legitimately ends in a hash", () => {
		// Removing a trailing "#" from the rendered text cannot tell an anchor
		// mark from a language name, so the anchor is dropped as an element
		// while it is still identifiable as one.
		const out = reduceDocument(
			'<h2>C#<a href="#c">#</a></h2><h3>F#</h3><h4>Issue #42</h4>',
		);
		expect(readHeadings(out).map((h) => h.title)).toEqual([
			"C#",
			"F#",
			"Issue #42",
		]);
	});

	it("keeps in-content callouts and bylines that tag-based chrome removal ate", () => {
		const out = reduceDocument(
			"<nav>Site menu</nav>" +
				"<article><header><h1>T</h1></header><p>Body</p>" +
				"<aside>Note: important callout</aside>" +
				"<footer>By Jane Doe, 2026-01-01</footer></article>",
		);
		expect(out).toContain("# T");
		expect(out).toContain("important callout");
		expect(out).toContain("By Jane Doe");
		// nav is chrome wherever it appears.
		expect(out).not.toContain("Site menu");
	});
});

describe("web_read", () => {

	const rendered = (
		overrides: Partial<Awaited<ReturnType<RenderedAcquirer["render"]>>> = {},
	): RenderedAcquirer => ({
		render: vi.fn(async () => ({
			finalUrl: "https://rendered.example/final",
			html: `<body><h1>Rendered title</h1><p>${"rendered signal ".repeat(80)}</p></body>`,
			visibleText: `Rendered title\n${"rendered signal ".repeat(80)}`,
			settled: true,
			...overrides,
		})),
	});

	const redditAtom = `<?xml version="1.0" encoding="UTF-8"?>
		<feed xmlns="http://www.w3.org/2005/Atom">
			<title>Fixture : test</title>
			<entry>
				<author><name>/u/poster</name></author>
				<content type="html">&lt;!-- SC_OFF --&gt;&lt;div class=&quot;md&quot;&gt;&lt;p&gt;Complete public post body with &lt;a href=&quot;https://target.example/item&quot;&gt;outbound target&lt;/a&gt;.&lt;/p&gt;&lt;/div&gt;&lt;!-- SC_ON --&gt;</content>
				<id>t3_abc123</id><title>Public post title</title>
				<link href="https://www.reddit.com/r/test/comments/abc123/public_post/" />
			</entry>
			<entry>
				<author><name>/u/commenter</name></author>
				<content type="html">&lt;!-- SC_OFF --&gt;&lt;div class=&quot;md&quot;&gt;&lt;p&gt;Representative public comment.&lt;/p&gt;&lt;/div&gt;&lt;!-- SC_ON --&gt;</content>
				<id>t1_reply1</id><title>/u/commenter on Public post title</title>
				<link href="https://www.reddit.com/r/test/comments/abc123/public_post/reply1/" />
			</entry>
			</feed>`;

	it("disposes a guarded failed Atom response without waiting for its body", async () => {
		let closed = false;
		const heldServer = createServer((_request, response) => {
			response.once("close", () => {
				closed = true;
			});
			response.writeHead(503, { "content-type": "text/plain" });
			response.write("unfinished error body");
		});
		await new Promise<void>((resolve) =>
			heldServer.listen(0, "127.0.0.1", resolve),
		);
		const origin = `http://127.0.0.1:${(heldServer.address() as AddressInfo).port}`;
		const runtime = new WebRuntime(
			{},
			{ publicWebTestPolicy: { allowPrivateOrigins: new Set([origin]) } },
			process.env.PI_GRASP_TEST_BROWSER,
		);
		const fakeFetch = vi.fn(async (target: string, init?: RequestInit) =>
			target.endsWith("/.rss")
				? runtime.fetch(`${origin}/atom`, init)
				: new Response("<html>Loading</html>", {
						headers: { "content-type": "text/html" },
					}),
		);
		try {
			await expect(
				invoke(createWebReadTool(runtime, fakeFetch), {
					url: "https://www.reddit.com/r/test/comments/abc123/public_post/",
				}),
			).rejects.toThrow("acquisition_http_503");
			await runtime.stop();
			expect(fakeFetch).toHaveBeenCalledTimes(2);
			await expect.poll(() => closed, { timeout: 1_000 }).toBe(true);
		} finally {
			heldServer.closeAllConnections();
			await new Promise<void>((resolve, reject) =>
				heldServer.close((error) => (error ? reject(error) : resolve())),
			);
			await runtime.stop();
		}
	});

	it.each(["auto", "always"])(
		"rejects a cancelled %s read before any acquisition",
		async (render) => {
			const cancelled = new Error("child cancelled");
			const runtime = rendered();
			const fakeFetch = vi.fn(async () => new Response("static text"));
			await expect(
				invoke(
					createWebReadTool(runtime, fakeFetch),
					{ url: "https://example.org/page", render },
					AbortSignal.abort(cancelled),
				),
			).rejects.toBe(cancelled);
			expect(fakeFetch).not.toHaveBeenCalled();
			expect(runtime.render).not.toHaveBeenCalled();
		},
	);

	it.each([
		"https://example.org/page",
		"https://www.reddit.com/r/test/comments/abc123/public_post/",
	])(
		"does not start follow-on acquisition after cancellation: %s",
		async (url) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const caller = new AbortController();
			const cancelled = new Error("child cancelled");
			const runtime = rendered();
			const fakeFetch = vi.fn(async (target: string) => {
				entered.resolve();
				await release.promise;
				return new Response(
					target.endsWith("/.rss") ? redditAtom : "<html>Loading</html>",
					{
						headers: { "content-type": "text/html" },
					},
				);
			});
			const outcome = invoke(
				createWebReadTool(runtime, fakeFetch),
				{ url },
				caller.signal,
			).then(
				() => undefined,
				(error: unknown) => error,
			);
			await entered.promise;
			caller.abort(cancelled);
			release.resolve();
			expect(await outcome).toBe(cancelled);
			expect(fakeFetch).toHaveBeenCalledTimes(1);
			expect(runtime.render).not.toHaveBeenCalled();
		},
	);

	it.each([
		["static", "caller"],
		["static", "deadline"],
		["Atom", "caller"],
		["Atom", "deadline"],
	])(
		"keeps both abort sources and drains %s acquisition on %s abort",
		async (phase, source) => {
			const deadlines: AbortController[] = [];
			const timeout = vi
				.spyOn(AbortSignal, "timeout")
				.mockImplementation((ms) => {
					expect(ms).toBe(20_000);
					const controller = new AbortController();
					deadlines.push(controller);
					return controller.signal;
				});
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const caller = new AbortController();
			const interrupted = new Error(`${source} aborted`);
			let acquiredSignal: AbortSignal | undefined;
			let settled = false;
			const fakeFetch = vi.fn(async (target: string, init?: RequestInit) => {
				if (phase === "Atom" && !target.endsWith("/.rss")) {
					return new Response("<html>Loading</html>", {
						headers: { "content-type": "text/html" },
					});
				}
				acquiredSignal = init?.signal ?? undefined;
				entered.resolve();
				await release.promise;
				acquiredSignal?.throwIfAborted();
				return new Response("static text");
			});
			const outcome = invoke(
				createWebReadTool(undefined, fakeFetch),
				{ url: "https://www.reddit.com/r/test/comments/abc123/public_post/" },
				caller.signal,
			)
				.then(
					() => undefined,
					(error: unknown) => error,
				)
				.then((result) => {
					settled = true;
					return result;
				});
			try {
				await entered.promise;
				const deadline = deadlines.at(-1);
				expect(deadline).toBeDefined();
				(source === "caller" ? caller : deadline)?.abort(interrupted);
				expect(acquiredSignal?.aborted).toBe(true);
				expect(acquiredSignal?.reason).toBe(interrupted);
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(settled).toBe(false);
				release.resolve();
				expect(await outcome).toBe(interrupted);
				expect(fakeFetch).toHaveBeenCalledTimes(phase === "Atom" ? 2 : 1);
			} finally {
				release.resolve();
				await outcome;
				timeout.mockRestore();
			}
		},
	);

	it.each([false, true])(
		"drains an admitted renderer without masking its failure: %s",
		async (fail) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const caller = new AbortController();
			const cancelled = new Error("child cancelled");
			const renderFailure = new Error("renderer cleanup failed");
			const runtime = rendered();
			const renderer: RenderedAcquirer = {
				render: async (url) => {
					entered.resolve();
					await release.promise;
					if (fail) throw renderFailure;
					return runtime.render(url);
				},
			};
			let settled = false;
			const outcome = invoke(
				createWebReadTool(renderer),
				{ url: "https://example.org/page", render: "always" },
				caller.signal,
			)
				.then(
					() => undefined,
					(error: unknown) => error,
				)
				.then((result) => {
					settled = true;
					return result;
				});
			await entered.promise;
			caller.abort(cancelled);
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(settled).toBe(false);
			release.resolve();
			expect(await outcome).toBe(fail ? renderFailure : cancelled);
		},
	);

	it("finishes bounded-body cancellation before reporting caller cancellation", async () => {
		const cleanupEntered = Promise.withResolvers<void>();
		const releaseCleanup = Promise.withResolvers<void>();
		const caller = new AbortController();
		const cancelled = new Error("child cancelled");
		let cleaned = false;
		let settled = false;
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					controller.enqueue(new Uint8Array(4_000_001).fill(120));
				},
				async cancel() {
					cleanupEntered.resolve();
					await releaseCleanup.promise;
					cleaned = true;
					throw new Error("body cancellation failed");
				},
			},
			{ highWaterMark: 0 },
		);
		const outcome = invoke(
			createWebReadTool(undefined, async () => new Response(body)),
			{ url: "https://example.org/page" },
			caller.signal,
		)
			.then(
				() => undefined,
				(error: unknown) => error,
			)
			.then((result) => {
				settled = true;
				return result;
			});
		try {
			await cleanupEntered.promise;
			caller.abort(cancelled);
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(settled).toBe(false);
			expect(cleaned).toBe(false);
			releaseCleanup.resolve();
			expect(await outcome).toBe(cancelled);
			expect(cleaned).toBe(true);
		} finally {
			releaseCleanup.resolve();
			await outcome;
		}
	});

	it("does not render nonrecoverable static HTTP failures", async () => {
		let bodyAccessed = false;
		const runtime = rendered();
		const fakeFetch = vi.fn(async () => {
			const response = new Response(null, {
				status: 404,
				statusText: "Forbidden",
				headers: { "content-type": "text/html" },
			});
			Object.defineProperty(response, "body", {
				get: () => {
					bodyAccessed = true;
					return new Response("<p id='cf-chl-widget'>challenge</p>").body;
				},
			});
			return response;
		});
		await expect(
			invoke(createWebReadTool(runtime, fakeFetch as typeof fetch), {
				url: "https://failure.example/page",
			}),
		).rejects.toThrow("Request failed: 404 Forbidden");
		expect(bodyAccessed).toBe(false);
		expect(runtime.render).not.toHaveBeenCalled();
	});

	it("reduces html to text and reports exact truncation", async () => {
		const base = await listen(() => ({
			type: "text/html; charset=utf-8",
			text: `<body><p>${"chunk ".repeat(400)}</p></body>`,
		}));
		const full = await invoke(createWebReadTool(undefined, fetch), {
			url: `${base}/page`,
		});
		expect(full.truncated).toBe(false);
		expect(String(full.text).startsWith("chunk chunk")).toBe(true);

		const clipped = await invoke(createWebReadTool(undefined, fetch), {
			url: `${base}/page`,
			max_chars: 500,
		});
		expect(clipped).toMatchObject({ truncated: true, chars: 500 });
		expect(String(clipped.text)).toHaveLength(500);
	});

	it("returns non-html payloads unchanged", async () => {
		const base = await listen(() => ({
			type: "text/plain",
			text: "  plain body  ",
		}));
		expect(
			await invoke(createWebReadTool(undefined, fetch), { url: `${base}/raw` }),
		).toMatchObject({ text: "plain body", truncated: false });
	});

	it("distinguishes exact-cap completion from source and presentation truncation", async () => {
		const exact = "a".repeat(4_000_000);
		const base = await listen((path) => ({
			type: "text/plain",
			text: path === "/exact" ? exact : `${exact}b`,
		}));
		const complete = await invoke(createWebReadTool(undefined, fetch), {
			url: `${base}/exact`,
		});
		expect(complete).toMatchObject({ total_chars: 4_000_000, truncated: true });
		expect(complete.source_truncated).toBeUndefined();
		const partial = await invoke(createWebReadTool(undefined, fetch), {
			url: `${base}/overflow`,
		});
		expect(partial).toMatchObject({
			total_chars: 4_000_000,
			truncated: true,
			source_truncated: true,
		});
	});

	it("handles a multibyte character cut by the byte cap without reading past it", async () => {
		let cancelled = false;
		let reads = 0;
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					reads += 1;
					if (reads === 1) {
						controller.enqueue(
							new TextEncoder().encode(`${"a".repeat(3_999_999)}😀`),
						);
						return;
					}
					controller.enqueue(new Uint8Array([120]));
				},
				cancel() {
					cancelled = true;
				},
			},
			{ highWaterMark: 0 },
		);
		const fakeFetch = vi.fn(
			async () =>
				new Response(body, {
					status: 200,
					headers: { "content-type": "text/plain" },
				}),
		);
		const details = await invoke(
			createWebReadTool(undefined, fakeFetch as typeof fetch),
			{
				url: "https://bounded.example/text",
			},
		);
		expect(details.source_truncated).toBe(true);
		expect(details.total_chars).toBe(4_000_000);
		expect(cancelled).toBe(true);
		expect(reads).toBe(1);
	});

	it.each(["application/json", "application/xml"])(
		"rejects an oversized static %s document",
		async (type) => {
			const fakeFetch = vi.fn(
				async () =>
					new Response("x".repeat(4_000_001), {
						status: 200,
						headers: { "content-type": type },
					}),
			);
			await expect(
				invoke(createWebReadTool(undefined, fakeFetch as typeof fetch), {
					url: "https://bounded.example/structured",
				}),
			).rejects.toThrow("exceeds 4000000 bytes");
		},
	);

	it("bounds the heading outline independently of the body window", async () => {
		const html = `<h1>${"a".repeat(30_000)}</h1><h2>${"b".repeat(30_000)}</h2><p>${"body ".repeat(200)}</p>`;
		const base = await listen(() => ({ type: "text/html", text: html }));
		const reader = createWebReadTool(undefined, fetch);
		const details = await invoke(reader, {
			url: `${base}/outline`,
		});
		const outline = details.outline as string[];
		expect(outline.map((title) => title.length)).toEqual([200, 200]);
		expect(details.metadata_omitted).toContain("outline");
		expect(details.outline_truncated).toBe(true);
		const retained = await invoke(reader, { document_id: details.document_id, metadata: "full" });
		expect((retained.outline as string[]).map((title) => title.length)).toEqual([30_000, 10_000]);
		expect(retained.outline_truncated).toBe(true);
		expect(retained.text).toBeUndefined();
	});

	it("preserves outline order without a flag below the auxiliary budget", async () => {
		const base = await listen(() => ({
			type: "text/html",
			text: `<h1>First</h1><p>${"body ".repeat(150)}</p><h2>Second</h2>`,
		}));
		const details = await invoke(createWebReadTool(undefined, fetch), {
			url: `${base}/outline`,
		});
		expect(details.outline).toEqual(["First", "Second"]);
		expect(details.outline_truncated).toBeUndefined();
	});

	it("returns a bounded HTML prefix with source partiality", async () => {
		const html = `<h1>Prefix</h1><p>${"x".repeat(4_000_000)}</p>`;
		const base = await listen(() => ({ type: "text/html", text: html }));
		const details = await invoke(createWebReadTool(undefined, fetch), {
			url: `${base}/large`,
		});
		expect(details.source_truncated).toBe(true);
		expect(details.truncated).toBe(true);
		expect(String(details.text)).toContain("# Prefix");
	});

	it.each([
		"application/pdf",
		"image/png",
		"audio/mpeg",
		"video/mp4",
		"font/woff2",
		"application/zip",
		"application/gzip",
		"application/x-tar",
		"application/x-7z-compressed",
		"application/vnd.rar",
	])("rejects known binary media before static decoding: %s", async (type) => {
		const fakeFetch = vi.fn(
			async () =>
				new Response(new Uint8Array([0, 1, 2]), {
					status: 200,
					headers: { "content-type": `${type}; charset=binary` },
				}),
		);
		await expect(
			invoke(createWebReadTool(undefined, fakeFetch as typeof fetch), {
				url: "https://binary.example/payload",
			}),
		).rejects.toThrow(
			type === "application/pdf"
				? "PDF reader unavailable; run npm run install:documents"
				: `does not support media type ${type}`,
		);
	});

	it.each([undefined, "application/octet-stream", "application/x-custom"])(
		"retains text behavior for missing or ambiguous media type: %s",
		async (type) => {
			const fakeFetch = vi.fn(
				async () =>
					new Response(
						type ? "plain signal" : new TextEncoder().encode("plain signal"),
						{
							status: 200,
							headers: type ? { "content-type": type } : undefined,
						},
					),
			);
			const details = await invoke(
				createWebReadTool(undefined, fakeFetch as typeof fetch),
				{
					url: "https://ambiguous.example/payload",
				},
			);
			expect(details.text).toBe("plain signal");
		},
	);

	it("automatically renders a sparse non-Reddit extraction", async () => {
		// A page whose real content requires client-side JavaScript reduces to
		// almost nothing with no other signal -- confirmed live on
		// discuss.python.org (256KB -> 25 chars) and reddit.com (8KB -> 6
		// chars). Both returned HTTP 200 with a body large enough that "sparse"
		// is not simply "the response was empty".
		const base = await listen(() => ({
			type: "text/html",
			// Mirrors the real shape: a large document whose visible text is
			// almost entirely inside <script> and <nav>, both stripped, leaving
			// only a title-sized fragment -- not raw size, but extraction yield.
			text:
				"<html><body>" +
				`<script>${"x".repeat(30_000)}</script>` +
				`<nav>${'<a href="/x">link</a>'.repeat(500)}</nav>` +
				"<p>Hi</p></body></html>",
		}));
		const runtime = rendered();
		const d = await invoke(createWebReadTool(runtime, fetch), {
			url: `${base}/shell`,
		});
		expect(runtime.render).toHaveBeenCalledWith(`${base}/shell`, undefined);
		expect(d).toMatchObject({
			acquisition: "rendered",
			rendered: true,
			settled: true,
			extraction: "reducer",
		});
		expect(String(d.text)).toContain("Rendered title");
	});

	it("does not flag a legitimately short page as sparse", async () => {
		const base = await listen(() => ({
			type: "text/html",
			text: `<p>${"word ".repeat(200)}</p>`,
		}));
		const d = await invoke(createWebReadTool(undefined, fetch), {
			url: `${base}/short`,
		});
		expect(d.chars).toBeGreaterThan(500);
		expect(d.sparse).toBeUndefined();
		expect(d).toMatchObject({ acquisition: "static", rendered: false });
	});

	it("does not flag a non-markup response as sparse", async () => {
		const base = await listen(() => ({ type: "application/json", text: "{}" }));
		const d = await invoke(createWebReadTool(undefined, fetch), {
			url: `${base}/api`,
		});
		expect(d.sparse).toBeUndefined();
		expect(d).toMatchObject({ acquisition: "static", rendered: false });
	});

	it("uses Atom as complementary coverage when native comments are unavailable", async () => {
		const runtime = rendered();
		const requested: string[] = [];
		const fakeFetch = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			requested.push(url);
			return url.endsWith("/.rss")
				? new Response(redditAtom, {
						status: 200,
						headers: { "content-type": "application/atom+xml" },
					})
				: new Response("<html><script>shell</script><p>Hi</p></html>", {
						status: 200,
						headers: { "content-type": "text/html" },
					});
		});
		const details = await invoke(
			createWebReadTool(runtime, fakeFetch as typeof fetch),
			{
				url: "https://www.reddit.com/r/test/comments/abc123/public_post/",
			},
		);
		expect(requested).toEqual([
			"https://www.reddit.com/svc/shreddit/comments/r/test/t3_abc123?sort=top",
			"https://www.reddit.com/r/test/comments/abc123/.rss",
		]);
		expect(runtime.render).not.toHaveBeenCalled();
		expect(details).toMatchObject({
			acquisition: "reddit_public",
			rendered: false,
			extraction: "reddit_records",
			partial: true,
			target_available: true,
			unavailable_surfaces: ["native_fragment"],
			returned_comments: 1,
			reply_hierarchy: "unavailable",
		});
		expect(String(details.text)).toContain("# Public post title");
		expect(String(details.text)).toContain(
			"[outbound target](https://target.example/item)",
		);
		expect(String(details.text)).toContain("Representative public comment");
	});

	it("fails an oversized Reddit Atom source without retry or renderer fallback", async () => {
		const runtime = rendered();
		const fakeFetch = vi
			.fn()
			.mockResolvedValueOnce(
				new Response("<html><p>Hi</p></html>", {
					status: 200,
					headers: { "content-type": "text/html" },
				}),
			)
			.mockResolvedValueOnce(
				new Response("x".repeat(4_000_001), {
					status: 200,
					headers: { "content-type": "application/atom+xml" },
				}),
			);
		await expect(
			invoke(createWebReadTool(runtime, fakeFetch as typeof fetch), {
				url: "https://www.reddit.com/r/test/comments/abc123/public_post/",
			}),
		).rejects.toThrow("acquisition exceeds byte limit");
		expect(fakeFetch).toHaveBeenCalledTimes(2);
		expect(runtime.render).not.toHaveBeenCalled();
	});

	it("guides explicit rendering when a non-sparse static result misses expected content", () => {
		expect(createWebReadTool().description).toContain(
			'Use render="always" for missing static content',
		);
	});

	it("uses canonical www native and Atom surfaces for a reddit.com alias", async () => {
		const runtime = rendered();
		const requested: string[] = [];
		const fakeFetch = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			requested.push(url);
			if (url.endsWith("/.rss")) {
				return new Response(redditAtom, {
					status: 200,
					headers: { "content-type": "application/atom+xml" },
				});
			}
			const response = new Response("<html><p>Hi</p></html>", {
				status: 200,
				headers: { "content-type": "text/html" },
			});
			Object.defineProperty(response, "url", {
				value: "https://www.reddit.com/r/test/comments/abc123/public_post/",
			});
			return response;
		});
		const details = await invoke(
			createWebReadTool(runtime, fakeFetch as typeof fetch),
			{ url: "https://reddit.com/r/test/comments/abc123/public_post/" },
		);
		expect(requested).toEqual([
			"https://www.reddit.com/svc/shreddit/comments/r/test/t3_abc123?sort=top",
			"https://www.reddit.com/r/test/comments/abc123/.rss",
		]);
		expect(runtime.render).not.toHaveBeenCalled();
		expect(details.acquisition).toBe("reddit_public");
	});

	it("rejects Reddit lookalike hosts from the public adapter", async () => {
		const runtime = rendered();
		const fakeFetch = vi.fn(
			async () =>
				new Response("<html><p>Hi</p></html>", {
					status: 200,
					headers: { "content-type": "text/html" },
				}),
		);
		const input =
			"https://www.reddit.com.evil.example/r/test/comments/abc123/public_post/";
		const details = await invoke(
			createWebReadTool(runtime, fakeFetch as typeof fetch),
			{ url: input },
		);
		expect(fakeFetch).toHaveBeenCalledTimes(1);
		expect(runtime.render).toHaveBeenCalledWith(
			"https://www.reddit.com.evil.example/r/test/comments/abc123/public_post/",
			undefined,
		);
		expect(details.acquisition).toBe("rendered");
	});

	it("rejects native and Atom responses redirected off Reddit", async () => {
		const runtime = rendered();
		const input = "https://reddit.com/r/test/comments/abc123/public_post/";
		const fakeFetch = vi.fn(async () => {
			const response = new Response("<html><p>Hi</p></html>", {
				status: 200,
				headers: { "content-type": "text/html" },
			});
			Object.defineProperty(response, "url", {
				value:
					"https://www.reddit.com.evil.example/r/test/comments/abc123/public_post/",
			});
			return response;
		});
		await expect(invoke(createWebReadTool(runtime, fakeFetch as typeof fetch), { url: input })).rejects.toThrow("source redirected outside Reddit");
		expect(fakeFetch).toHaveBeenCalledTimes(2);
		expect(runtime.render).not.toHaveBeenCalled();
	});

	it("fails a Reddit-public 429 loudly without retry or renderer fallback", async () => {
		const runtime = rendered();
		const fakeFetch = vi
			.fn()
			.mockResolvedValueOnce(
				new Response("<html><p>Hi</p></html>", {
					status: 200,
					headers: { "content-type": "text/html" },
				}),
			)
			.mockResolvedValueOnce(
				new Response("", { status: 429, statusText: "Too Many Requests" }),
			);
		await expect(
			invoke(createWebReadTool(runtime, fakeFetch as typeof fetch), {
				url: "https://www.reddit.com/r/test/comments/abc123/public_post/",
			}),
		).rejects.toThrow("acquisition_http_429");
		expect(fakeFetch).toHaveBeenCalledTimes(2);
		expect(runtime.render).not.toHaveBeenCalled();
	});

	it("forces Chromium directly and never touches static or Atom acquisition", async () => {
		const runtime = rendered();
		const fakeFetch = vi.fn();
		const details = await invoke(
			createWebReadTool(runtime, fakeFetch as unknown as typeof fetch),
			{
				url: "https://www.reddit.com/r/test/comments/abc123/public_post/",
				render: "always",
			},
		);
		expect(fakeFetch).not.toHaveBeenCalled();
		expect(runtime.render).toHaveBeenCalledTimes(1);
		expect(details).toMatchObject({ acquisition: "rendered", rendered: true });
	});

	it("reports a useful unsettled deadline snapshot honestly", async () => {
		const details = await invoke(
			createWebReadTool(
				rendered({ settled: false, warning: "deadline_snapshot" }),
			),
			{ url: "https://example.invalid", render: "always" },
		);
		expect(details).toMatchObject({
			acquisition: "rendered",
			rendered: true,
			settled: false,
			warning: "deadline_snapshot",
		});
	});

	it("uses visible text when the rendered reducer materially collapses", async () => {
		const visible = `High recall witness ${"visible signal ".repeat(100)}`;
		const details = await invoke(
			createWebReadTool(
				rendered({
					html: "<html><body><canvas></canvas><p>tiny</p></body></html>",
					visibleText: visible,
				}),
			),
			{ url: "https://example.invalid", render: "always" },
		);
		expect(details).toMatchObject({ extraction: "visible_text" });
		expect(String(details.text)).toContain("High recall witness");
	});

	it("preserves a bounded visible marker at the frozen Swagger collapse ratio", async () => {
		const visible = `Find pet by ID ${"v".repeat(1_775)}`;
		const details = await invoke(
			createWebReadTool(
				rendered({
					html: `<html><body><p>${"r".repeat(820)}</p></body></html>`,
					visibleText: visible,
				}),
			),
			{ url: "https://example.invalid", render: "always" },
		);
		expect(details).toMatchObject({ extraction: "visible_text" });
		expect(String(details.text)).toContain("Find pet by ID");
	});

	it("rejects Atom entity declarations and missing public post entries", () => {
		expect(() =>
			parseRedditAtom(
				'<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e "x">]><feed></feed>',
			),
		).toThrow("document declarations");
		expect(() =>
			parseRedditAtom(
				'<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"></feed>',
			),
		).toThrow("no public post entry");
	});

	it("hands back a cursor so a truncated page can be read to the end", async () => {
		const body = "abcdefghij".repeat(600); // 6000 chars of reduced text
		const base = await listen(() => ({ type: "text/plain", text: body }));
		const tool = createWebReadTool(undefined, fetch);
		let offset = 0;
		let assembled = "";
		let reads = 0;
		for (;;) {
			const page = await invoke(tool, {
				url: `${base}/doc`,
				max_chars: 2500,
				offset,
			});
			assembled += String(page.text);
			reads += 1;
			expect(page.total_chars).toBe(body.length);
			if (!page.truncated) {
				expect(page.next_offset).toBeUndefined();
				break;
			}
			offset = Number(page.next_offset);
		}
		// Previously the tail past max_chars was unreachable.
		expect(assembled).toBe(body);
		expect(reads).toBe(3);
	});

	it("refuses a non-http scheme and a malformed url", async () => {
		await expect(
			invoke(createWebReadTool(), { url: "file:///etc/passwd" }),
		).rejects.toThrow("web_read supports only http and https");
		await expect(
			invoke(createWebReadTool(), { url: "not a url" }),
		).rejects.toThrow("Invalid URL");
		await expect(
			invoke(createWebReadTool(rendered()), {
				url: "https://user:secret@example.com/",
				render: "always",
			}),
		).rejects.toThrow("credentials");
	});
});

vi.mock("../src/provider-http.js", () => ({ fetchProvider: (url: string, init: RequestInit) => globalThis.fetch(url, init), fetchPublic: (url: string, init: RequestInit) => globalThis.fetch(url, init) }));

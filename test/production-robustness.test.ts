import { describe, expect, it } from "vitest";
import assert from "node:assert/strict";
import { DocumentStore } from "../src/documents.js";

type Page = Record<string, any>;
function continueAll(store: DocumentStore, first: Page): Page[] {
	const pages = [first], cursors = new Set<string>();
	while (pages.at(-1)!.next_cursor) {
		const cursor = String(pages.at(-1)!.next_cursor);
		expect(cursors.has(cursor)).toBe(false); cursors.add(cursor);
		expect(pages.length).toBeLessThan(500);
		const next = store.resume(cursor);
		expect(store.resume(cursor)).toEqual(next);
		pages.push(next);
	}
	expect(pages.at(-1)!.truncated).toBe(false);
	return pages;
}

const boundaryCases = ["code", "table"].flatMap(kind => ["", "\n", " \n", "\n\n", "\t\r\n"].flatMap(prefix =>
	[500, 501, 750].flatMap(budget => [-1, 0, 1].map(delta => ({ kind, prefix, budget, delta })))));

describe("production document boundary regressions", () => {
	it.each(boundaryCases)("$kind with prefix=$prefix budget=$budget delta=$delta", ({ kind, prefix, budget, delta }) => {
		const length = budget + delta;
		const begin = kind === "code" ? "```\n" : "Caption\n| ", end = kind === "code" ? "\n```" : " |";
		const block = begin + "x".repeat(length - begin.length - end.length) + end;
		const source = prefix + block, store = new DocumentStore();
		const id = store.put({ text: source, metadata: {} });
		const pages = continueAll(store, store.read(id, { max_chars: budget }));
		for (const page of pages) expect(page.chars).toBeLessThanOrEqual(budget);
		const omitted = pages.flatMap(page => page.omitted_spans ?? []);
		if (length <= budget) {
			expect(omitted).toEqual([]);
			expect(pages.map(page => page.text).join("")).toBe(source);
		} else {
			expect(pages.map(page => page.text).join("")).toBe(prefix);
			expect(omitted).toEqual([{ start: prefix.length, end: source.length, reason: "atomic_span_exceeds_budget", required_chars: length }]);
			expect(store.read(id, { offset: prefix.length, end_offset: source.length, max_chars: length }).text).toBe(block);
		}
		store.clear();
	});
});

describe("generated retained-document journeys", () => {
	it.each(Array.from({ length: 200 }, (_value, seed) => seed))("preserves source, budgets and continuation identity for seed %i", seed => {
		let state = seed ^ 0x6142bb19;
		const random = (n: number) => ((state = Math.imul(state ^ state >>> 15, 1 | state) >>> 0) % n);
		const sizes = [1, 80, 300, 475, 500, 501, 650, 1300];
		const blocks: string[] = [];
		const blockCount = 5 + random(15);
		for (let index = 0; index < blockCount; index++) {
			const size = sizes[random(sizes.length)]!, kind = random(5), term = index % 3 ? "needle" : "other";
			if (kind === 0) blocks.push("```js\n" + `${term} /* 🧪 */ `.repeat(Math.ceil(size / 16)) + "\n```\n\n");
			else if (kind === 1) blocks.push(`Caption ${term}\n| ${term} | İßé🧪${" cell ".repeat(Math.ceil(size / 6))} |\n\n`);
			else if (kind === 2) blocks.push(`# Section ${index} ${term}\n\n`);
			else if (kind === 3) blocks.push(`Witness ${index} ${term}. ` + "Qualification remains. ".repeat(Math.ceil(size / 22)) + "\n\n");
			else blocks.push(`${term} ` + "unsplit ".repeat(Math.ceil(size / 8)) + "\n\n");
		}
		const source = blocks.join(""), store = new DocumentStore();
		const id = store.put({ text: source, metadata: {} }), budget = [500, 501, 750, 1500][random(4)]!;
		for (const selector of [{}, { focus: "needle" }, { find_text: "needle" }, { find: "Section" }]) {
			const pages = continueAll(store, store.read(id, { max_chars: budget, ...selector }));
			const delivered = new Uint8Array(source.length);
			for (const page of pages) {
				assert.ok(page.text.length <= budget, "body budget exceeded");
				assert.equal(page.chars, page.text.length);
				let prior = -1;
				for (const span of page.spans) {
					assert.ok(span.start >= prior && span.end <= source.length && span.end > span.start, "invalid or unordered span");
					prior = span.end;
					assert.equal(page.text.slice(span.output_start, span.output_end), source.slice(span.start, span.end));
					for (let offset = span.start; offset < span.end; offset++) {
						assert.equal(delivered[offset], 0, "source repeated"); delivered[offset] = 1;
					}
				}
				for (const span of page.omitted_spans ?? []) {
					assert.equal(span.required_chars, span.end - span.start);
					assert.ok(span.required_chars > budget, "fitting atomic span incorrectly omitted");
					assert.equal(store.read(id, { offset: span.start, end_offset: span.end, max_chars: span.required_chars }).text, source.slice(span.start, span.end));
					for (let offset = span.start; offset < span.end; offset++) {
						assert.equal(delivered[offset], 0, "omission overlaps delivered source"); delivered[offset] = 2;
					}
				}
			}
			if (Object.keys(selector).length === 0) assert.equal(delivered.filter(value => value === 0).length, 0, "sequential navigation drops source");
		}
		store.clear();
	});
});

import { describe, expect, it } from "vitest";
import { focusHitOffset, rankFocusPassages } from "../src/document-focus.js";
import { rankPassages, terms } from "../src/relevance.js";

function nativeOffset(body: string, query: string): number | undefined {
	const words = new Set([...new Set(terms(query))].slice(0, 32));
	for (const match of body.matchAll(/[\p{L}\p{N}_]+/gu)) {
		if (terms(match[0]).some((word) => words.has(word))) return match.index;
	}
	return undefined;
}

describe("document focus local matching", () => {
	it("preserves exact native ranking and word-anchor behavior", () => {
		const passages = [
			{ text: "Qwen3 supports retries retries", heading: "Retries" },
			{ text: "Retries with exponential_backoff" },
			{ text: "Qwen30 pretries unrelated" },
			{ text: "" },
		];
		for (const query of ["retries QWEN3", "exponential_backoff", "the and", "", "!!!", "30", "café"]) {
			expect(rankFocusPassages(passages, query)).toEqual(rankPassages(passages, query));
			for (const passage of passages) expect(focusHitOffset(passage.text, query)).toBe(nativeOffset(passage.text, query));
		}
	});

	it.each([
		["国产大模型评测", "大模型", 2],
		["新能源汽车锂电池", "锂", 5],
		["国产大模型评测与锂电池", "大模型 锂", 2],
		["国产大模型评测与锂电池", "锂   大模型", 2],
	])("selects and anchors embedded literal units in %s", (text, query, offset) => {
		expect(rankFocusPassages([{ text: "无关材料" }, { text }], query).map((hit) => hit.index)).toEqual([1]);
		expect(focusHitOffset(text, query)).toBe(offset);
	});

	it("finds a hit beyond 6000 chars without truncating the passage", () => {
		const prefix = "😀" + "背景".repeat(3100);
		const body = prefix + "国产大模型评测";
		expect(rankFocusPassages([{ text: "大型机械模型" }, { text: body }], "大模型").map((hit) => hit.index)).toEqual([1]);
		expect(focusHitOffset(body, "大模型")).toBe(prefix.length + 2);
	});

	it("does not turn separated Han characters into a phrase hit", () => {
		for (const text of ["大型机械模型", "大 模 型", "模型很大"]) {
			expect(rankFocusPassages([{ text }], "大模型")).toEqual([]);
			expect(focusHitOffset(text, "大模型")).toBeUndefined();
		}
	});

	it("keeps spaced units independent and rewards coverage and headings", () => {
		const passages = [
			{ text: "国产大模型评测" },
			{ text: "国产大模型评测锂电池", heading: "大模型" },
			{ text: "国产大模型评测锂电池" },
		];
		const hits = rankFocusPassages(passages, "大模型 锂");
		expect(hits.map((hit) => hit.index)).toEqual([1, 2, 0]);
		expect(hits[0]!.score).toBeCloseTo(hits[1]!.score * 1.5);
		expect(rankFocusPassages([{ text: "无关", heading: "大模型" }], "大模型")).toEqual([]);
	});

	it("retains native Qwen3 ranking and anchoring after many Han query units", () => {
		const query = Array.from({ length: 40 }, (_, i) => "汉".repeat(i + 1)).join(" ") + " Qwen3";
		const passages = [{ text: "QWEN3 Qwen3", heading: "Qwen3" }, { text: "Qwen30" }, { text: "unrelated" }];
		expect(rankFocusPassages(passages, query)).toEqual(rankPassages(passages, "Qwen3"));
		expect(focusHitOffset("Qwen30 " + "背景".repeat(3100) + " QWEN3", query)).toBe(6208);
	});

	it("preserves folded native offsets and Unicode word boundaries in mixed queries", () => {
		const prefix = "İ 😀 Qwen30 _Qwen3 Qwen3x ";
		const body = prefix + "QWEN3 国产大模型评测";
		expect(focusHitOffset(body, "大模型 qwen3")).toBe(prefix.length);
		expect(focusHitOffset("İ 😀 国产大模型评测", "大模型")).toBe(7);
		expect(focusHitOffset("İ 😀 QWEN3", "qwen3")).toBe(5);
		expect(rankFocusPassages([{ text: "Qwen30 _Qwen3 Qwen3x" }], "大模型 Qwen3")).toEqual([]);
		expect(focusHitOffset("Qwen30 _Qwen3 Qwen3x", "大模型 Qwen3")).toBeUndefined();
	});

	it("returns the earliest literal or native hit with stable score ties", () => {
		expect(focusHitOffset("国产大模型评测 Qwen3", "Qwen3 大模型")).toBe(2);
		expect(rankFocusPassages([{ text: "锂电池" }, { text: "锂电池" }], "锂 锂").map((hit) => hit.index)).toEqual([0, 1]);
		expect(rankFocusPassages([], "锂 Qwen3")).toEqual([]);
		expect(focusHitOffset("", "锂 Qwen3")).toBeUndefined();
	});
});

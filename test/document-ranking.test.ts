import { expect, test } from "vitest";
import { rankFocusPassages, rankFocusPassagesBounded } from "../src/document-focus.js";
test("bounded ranking preserves the corpus scores for ordinary native, Han and mixed queries", async () => {
	const passages = [{ text: "Qwen3 中文测试 正确结果", heading: "中文测试" }, { text: "Another Qwen3 result with no matching text" }, { text: "中文测试 汉字 evidence and another result" }];
	for (const query of ["result Qwen3", "中文测试", "Qwen3 中文测试"]) {
		const bounded = await rankFocusPassagesBounded(passages, query, new AbortController().signal);
		expect(bounded.complete).toBe(true); const legacy = rankFocusPassages(passages, query);
		expect(bounded.results.map(h => h.index)).toEqual(legacy.map(h => h.index));
		bounded.results.forEach((h, i) => expect(h.score).toBeCloseTo(legacy[i]!.score, 10));
	}
});
test("adversarial query units are rejected and cancellation runs during corpus ranking", async () => {
	const query = Array.from({ length: 500 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join(" ");
	await expect(rankFocusPassagesBounded([{ text: "sample" }], query, new AbortController().signal)).rejects.toThrow("query_limit");
	const controller = new AbortController(); const passages = Array.from({ length: 20000 }, () => ({ text: "repeated evidence ".repeat(100) }));
	const work = rankFocusPassagesBounded(passages, "evidence", controller.signal);
	setTimeout(() => controller.abort(), 0);
	const result = await work; expect(result.complete).toBe(false);
});

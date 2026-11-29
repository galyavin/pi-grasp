import { describe, expect, it } from "vitest";
import { providerDateEvidence } from "../src/date-evidence.js";

const date = "2024-02-29";

describe("provider date declarations", () => {
	it.each([
		["exa", "publishedDate", "published"],
		["parallel", "publish_date", "published"],
		["tavily", "published_date", "unspecified"],
		["brave", "page_age", "unspecified"],
	])("maps only documented meanings: %s.%s", (provider, field, kind) => {
		expect(providerDateEvidence(provider, { [field]: date })).toEqual([{ kind, field, value: date, parsed: date }]);
	});

	it("does not infer meanings from provider names, aliases, or page metadata fields", () => {
		for (const provider of ["unknown", "EXA", "tavily", "brave"]) {
			expect(providerDateEvidence(provider, { publishedDate: date })[0]?.kind).toBe("unspecified");
		}
		const fields = ["published_time", "modified_time", "dateModified", "lastUpdated", "dateCreated", "custom_date", "published_date"];
		expect(providerDateEvidence("exa", Object.fromEntries(fields.map((field) => [field, date]))))
			.toEqual(fields.map((field) => ({ kind: "unspecified", field, value: date, parsed: date })));
	});

	it("preserves conflicting fields, arrays, duplicates and invalid claims without choosing a winner", () => {
		const entry = { publishedDate: [date, "2023-02-29", date], published_date: "2001-01-01", modified_time: "1999-12-31" };
		const before = JSON.stringify(entry);
		expect(providerDateEvidence("exa", entry)).toEqual([
			{ kind: "published", field: "publishedDate", value: date, parsed: date },
			{ kind: "published", field: "publishedDate", value: "2023-02-29", invalid: true },
			{ kind: "published", field: "publishedDate", value: date, parsed: date },
			{ kind: "unspecified", field: "published_date", value: "2001-01-01", parsed: "2001-01-01" },
			{ kind: "unspecified", field: "modified_time", value: "1999-12-31", parsed: "1999-12-31" },
		]);
		expect(JSON.stringify(entry)).toBe(before);
	});

	it("does not extract missing, inherited, nested or incidental dates", () => {
		expect(providerDateEvidence("exa", {})).toEqual([]);
		expect(providerDateEvidence("tavily", { published_date: null, date: undefined, updated: [], title: date, url: date, candidate: date, metadata: { date } })).toEqual([]);
		expect(providerDateEvidence("exa", Object.create({ publishedDate: date }))).toEqual([]);
	});

	it("retains the raw value while normalizing only explicit known offsets", () => {
		const value = " 2024-02-29T12:01:02.12+03:30 ";
		expect(providerDateEvidence("exa", { publishedDate: value })).toEqual([
			{ kind: "published", field: "publishedDate", value, parsed: "2024-02-29T08:31:02.120Z" },
		]);
		expect(providerDateEvidence("exa", { publishedDate: "2024-02-29T00:00:00Z" })[0]?.parsed).toBe("2024-02-29T00:00:00.000Z");
	});

	it.each(["2024-02-29T12:01:02", "2024-02-29T12:01:02-00:00"])("never guesses a timezone: %s", (value) => {
		expect(providerDateEvidence("exa", { publishedDate: value })).toEqual([{ kind: "published", field: "publishedDate", value }]);
	});

	it.each([
		"", " ", "not a date", "2 days ago", "1700000000", "2024", "2024-02", "02/29/2024",
		"2023-02-29", "1900-02-29", "2024-02-30", "2024-04-31", "2024-00-10", "2024-13-01", "2024-01-00",
		"2024-02-30T00:00:00Z", "2024-01-01T24:00:00Z", "2024-01-01T00:60:00Z", "2024-01-01T00:00:60Z",
		"2024-01-01T00:00:00+24:00", "2024-01-01T00:00:00+00:60", "2024-01-01T00:00:00.1234Z",
	])("retains invalid or unsupported values without rollover: %s", (value) => {
		expect(providerDateEvidence("exa", { publishedDate: value })).toEqual([{ kind: "published", field: "publishedDate", value, invalid: true }]);
	});

	it.each(["2000-02-29", "2024-04-30", "0099-01-01"])("validates calendar dates without converting to instants: %s", (value) => {
		expect(providerDateEvidence("parallel", { publish_date: value })[0]).toEqual({ kind: "published", field: "publish_date", value, parsed: value });
	});

	it("retains non-string declarations as invalid without coercing epochs or traversing objects", () => {
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		const result = providerDateEvidence("brave", { date: [1700000000, false, circular, [date]], age: "2 days ago", page_fetched: date, fetched_content_timestamp: 1700000000 });
		expect(result.map((claim) => claim.value)).toEqual(["1700000000", "false", "[unsupported object]", "[unsupported array]", "2 days ago", date, "1700000000"]);
		expect(result.filter((claim) => claim.field !== "page_fetched").every((claim) => claim.invalid && !claim.parsed)).toBe(true);
		expect(result.every((claim) => claim.kind === "unspecified")).toBe(true);
	});

	it("bounds count, field and value, and never parses clipped declarations", () => {
		const longField = "date_" + "x".repeat(500);
		const result = providerDateEvidence("exa", { [longField]: date, publishedDate: date + " ".repeat(500), date: Array(1000).fill(date) });
		expect(result).toHaveLength(16);
		expect(result.every((claim) => claim.field.length <= 128 && claim.value.length <= 256)).toBe(true);
		expect(result.slice(0, 2).every((claim) => claim.invalid && !claim.parsed)).toBe(true);
		expect(result[0]?.value).toBe(date);
		expect(result.at(-1)?.collection_truncated).toBe(true);
		// Missing values and unrelated field position cannot hide usable declarations.
		expect(providerDateEvidence("exa", { date: Array(1000).fill(null), publishedDate: date })).toHaveLength(1);
		const crowded = Object.fromEntries(Array.from({ length: 128 }, (_, i) => [`noise_${i}`, date]));
		expect(providerDateEvidence("exa", { ...crowded, publishedDate: date })).toHaveLength(1);
	});
});

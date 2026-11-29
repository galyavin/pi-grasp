import { load } from "cheerio";
import { describe, expect, it } from "vitest";
import { discoverMedia } from "../src/media.js";

const base = "https://papers.example.test/articles/";

describe("bounded figure discovery", () => {
	it("discovers external SVG object/embed resources with safe URLs, selectors and figure captions", () => {
		const $ = load(`<main>
			<figure><object id="model" type="image/svg+xml" data="figures/model.svg?rev=2" aria-label="Model diagram"></object><figcaption>Model architecture, version 2.</figcaption></figure>
			<figure><embed id="results" src="/figures/results" type="image/svg+xml"><figcaption>Results by category.</figcaption></figure>
			<figure><object type="application/pdf" data="paper.pdf"></object><figcaption>Not an SVG.</figcaption></figure>
			<figure><object id="extension" data="/figures/extension.SVG"></object><figcaption>Supplementary figure.</figcaption></figure>
		</main>`);
		expect(discoverMedia($, base).items).toEqual([
			{ kind: "svg", url: "https://papers.example.test/articles/figures/model.svg?rev=2", selector: '[id="model"]', alt: "Model diagram", caption: "Model architecture, version 2." },
			{ kind: "svg", url: "https://papers.example.test/figures/results", selector: '[id="results"]', caption: "Results by category." },
			{ kind: "svg", url: "https://papers.example.test/figures/extension.SVG", selector: '[id="extension"]', caption: "Supplementary figure." },
		]);
	});

	it("keeps capture selectors for unsafe resource declarations and reports item truncation", () => {
		const unsafe = discoverMedia(load('<main><figure><object id="local" type="image/svg+xml" data="data:image/svg+xml,hidden"></object><figcaption>Local drawing.</figcaption></figure></main>'), base);
		expect(unsafe.items).toEqual([{ kind: "svg", selector: '[id="local"]', caption: "Local drawing." }]);

		const many = load('<main>' + Array.from({ length: 21 }, (_, i) => `<figure><embed id="f${i}" type="image/svg+xml" src="/f${i}.svg"></figure>`).join("") + '</main>');
		const bounded = discoverMedia(many, base);
		expect(bounded.items).toHaveLength(20);
		expect(bounded.items[0]).toMatchObject({ kind: "svg", url: "https://papers.example.test/f0.svg", selector: '[id="f0"]' });
		expect(bounded.truncated).toBe(true);
		expect(JSON.stringify(bounded.items).length).toBeLessThanOrEqual(8000);
	});
});

import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import { load } from "cheerio";

/** Parses acquired bytes only. No scripts, resource loaders, or network callbacks. */
export function mainContent(html: string): { html: string; method: "landmark" | "readability" | "reducer" } {
	const $ = load(html);
	$("script,style,template,noscript,svg").remove();
	// Landmarks preserve documentation headings, warnings, tables and examples
	// that article heuristics may drop. Multiple posts are kept together in main.
	const main = $("main,[role='main']").filter((_i, el) => $(el).text().trim().length >= 200).first();
	const articles = $("article");
	const landmark = main.length ? main : articles.length === 1 ? articles : undefined;
	if (landmark?.length && landmark.text().trim().length >= 200) {
		landmark.find("nav,[role='navigation']").remove();
		return { html: landmark.toString(), method: "landmark" };
	}
	try {
		const { document } = parseHTML($.html());
		const article = new Readability(document as unknown as Document, { keepClasses: true }).parse();
		if (article?.content && (article.textContent?.trim().length ?? 0) >= 200) {
			return { html: article.content, method: "readability" };
		}
	} catch { /* Malformed or non-article markup remains readable by the reducer. */ }
	return { html, method: "reducer" };
}

/** Narrow observable challenge signatures, not an assertion that a page is good. */
export function htmlObstacle(html: string): "challenge" | undefined {
	const $ = load(html);
	const title = $("title").first().text().trim();
	const heading = $("h1").first().text().trim();
	const wallTitle = /^(?:just a moment[.!…]*|attention required!?(?:\s*\|\s*cloudflare)?|verify (?:you are|you're) human|security verification|access denied|robot check)$/i;
	const challengeMarkup = /(?:\/cdn-cgi\/challenge-platform\/|cf-chl-|cf_chl_opt|g-recaptcha|h-captcha|challenge-form)/i.test(html);
	if ((wallTitle.test(title) || wallTitle.test(heading)) && (challengeMarkup || /verify|checking your browser|security check|enable javascript and cookies/i.test($("body").text()))) return "challenge";
	return undefined;
}

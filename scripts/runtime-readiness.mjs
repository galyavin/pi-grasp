import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DocumentWorker } from "../dist/core/document-worker.js";
import { checkOwnedBrowser } from "../dist/core/web-runtime.js";
import { paths } from "./runtime-setup.mjs";

export async function checkChromium(executable, nativeOwnerHelperPath, signal) {
	await checkOwnedBrowser(executable, signal, nativeOwnerHelperPath);
	console.log(`Chromium ready: ${executable}`);
}

export async function checkDocuments(config, signal) {
	const worker = new DocumentWorker(config);
	try {
		const fixture = name => join(paths.root, "runtime-fixtures", `${name}.pdf`);
		const native = await worker.extract(readFileSync(fixture("native")), { pages: [1], signal });
		if (!native.text.includes("31415")) throw new Error("PDF extraction did not produce the expected evidence");
		const rendered = await worker.file(fixture("native"), { operation: "render", page: 1 }, signal);
		if (!rendered.image?.data || rendered.image.page !== 1 || rendered.image.width <= 0) throw new Error("PDF page rendering did not produce the expected image");
		const ocr = await worker.extract(readFileSync(fixture("scanned")), { pages: [1], forceOcr: true, signal });
		if (!ocr.text.includes("4827")) throw new Error("PDF OCR did not produce the expected evidence");
	} finally { await worker.stop(); }
}

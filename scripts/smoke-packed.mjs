#!/usr/bin/env node

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { execNpm } from "./npm-cli.mjs";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({ options: { archive: { type: "string" }, pi: { type: "string" } } });
const sourceManifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
// --pi <exact version> qualifies against another Pi release (CI passes the newest); default is the pinned devDependency.
const piVersion = values.pi ?? sourceManifest.devDependencies["@earendil-works/pi-coding-agent"];
const peers = Object.keys(sourceManifest.peerDependencies).map(name => {
	const version = name === "@earendil-works/pi-coding-agent" ? piVersion : sourceManifest.devDependencies[name];
	assert.match(String(version), /^\d+\.\d+\.\d+$/, `Qualification requires an exact peer: ${name}`);
	return `${name}@${version}`;
});
const temporaryRoot = mkdtempSync(join(tmpdir(), "pi-grasp-packed-"));
process.env.PI_CODING_AGENT_DIR = join(temporaryRoot, "agent");
try {
	const packed = values.archive ? resolve(values.archive) : execNpm(
		["pack", "--pack-destination", temporaryRoot, "--quiet"],
		{ cwd: packageRoot, encoding: "utf8" },
	).trim().split(/\r?\n/).at(-1);
	assert.ok(packed?.endsWith(".tgz"), "npm did not produce a package tarball");
	execNpm(
		["install", "--prefix", temporaryRoot, "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", values.archive ? packed : join(temporaryRoot, packed), ...peers],
		{ encoding: "utf8" },
	);
	const installed = join(temporaryRoot, "node_modules", "pi-grasp");
	const manifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
	assert.deepEqual(manifest.peerDependencies, sourceManifest.peerDependencies);
	assert.deepEqual(manifest.pi.extensions, ["./extensions/index.js"]);
	for (const name of Object.keys(manifest.dependencies)) {
		const installedDependency = JSON.parse(readFileSync(join(temporaryRoot, "node_modules", name, "package.json"), "utf8"));
		assert.equal(installedDependency.version, manifest.dependencies[name]);
	}
	assert.match(readFileSync(join(installed, "NOTICE"), "utf8"), /Nico Bailon/);
	const { mainContent } = await import(pathToFileURL(join(installed, "dist", "core", "html-content.js")).href);
	const content = mainContent(`<main><h1>Guide</h1><p>${"Useful retained evidence. ".repeat(30)}</p></main>`);
	assert.equal(content.method, "landmark");
	const { prepareHtml, DocumentStore } = await import(pathToFileURL(join(installed, "dist", "core", "documents.js")).href);
	const prepared = prepareHtml('<title>Packed page</title><script type="application/ld+json">{"@type":"Article","url":"https://example.com/guide","author":{"name":"Author"}}</script>', 'https://example.com/guide', undefined, true);
	assert.deepEqual(prepared.pageMetadata.authors, ["Author"]);
	assert.equal(prepared.pageMetadata.json_ld.status, "matched");
	const store = new DocumentStore();
	const title = "Retained heading ".repeat(30);
	const id = store.put({ text: "Source evidence. ".repeat(80), metadata: { outline: [title.trim()] } });
	const preview = store.read(id, { max_chars: 500 });
	assert.ok(preview.metadata_omitted.includes("outline"));
	const expanded = store.metadata(id);
	assert.deepEqual(expanded.outline, [title.trim()]);
	assert.equal(expanded.text, undefined);
	store.clear();
	// Exercise the packed library's own native custody and committed evidence,
	// without a checkout import, sibling dependency or external acquisition.
	const { DocumentLibrary } = await import(pathToFileURL(join(installed, "dist", "core", "document-library.js")).href);
	const evidenceText = "Packed immutable evidence for concurrent research readers.";
	const retained = join(temporaryRoot, "retained");
	const libraries = Array.from({ length: 3 }, () => new DocumentLibrary(
		{ directory: retained }, async () => new Response(evidenceText, { headers: { "content-type": "text/plain" } }), undefined,
	));
	try {
		const prepared = await libraries[0].prepare({ request_key: "packed-custody", url: "https://example.com/packed-evidence", views: ["text"] });
		assert.equal(prepared.status, "complete");
		const reads = await Promise.all(libraries.map(library => library.read({ source_id: prepared.source_id })));
		for (const read of reads) assert.equal(read.details.text, evidenceText);
		const found = await libraries[1].search({ query: "immutable", source_ids: [prepared.source_id], mode: "literal" });
		assert.equal(found.results[0].source_id, prepared.source_id);
	} finally {
		await Promise.all(libraries.map(library => library.stop()));
		assert.ok(libraries.every(library => !library.hasActiveEffect()));
	}
	const piRoot = join(temporaryRoot, "node_modules", "@earendil-works", "pi-coding-agent");
	assert.equal(JSON.parse(readFileSync(join(piRoot, "package.json"), "utf8")).version, piVersion);
	const { DefaultResourceLoader, SettingsManager } = await import(pathToFileURL(join(piRoot, "dist/index.js")).href);
	const loader = new DefaultResourceLoader({ cwd: temporaryRoot, agentDir: join(temporaryRoot, "agent"), settingsManager: SettingsManager.inMemory(),
		additionalExtensionPaths: [join(installed, "extensions", "index.js")], noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
	await loader.reload();
	const result = loader.getExtensions();
	assert.deepEqual(result.errors, []);
	assert.deepEqual([...result.extensions[0].tools.keys()].sort(), [
		"document_prepare", "document_read", "document_search", "github_search", "load_research", "web_crawl", "web_read", "web_search", "web_view",
	]);
	const extension = result.extensions[0];
	assert.match(JSON.stringify(extension.tools.get("document_prepare").definition.parameters), /"structure"/);
	assert.doesNotMatch(JSON.stringify(extension.tools.get("document_read").definition.parameters), /structure_anchor/);
	assert.match(JSON.stringify(extension.tools.get("document_read").definition.parameters), /"view".*"structure"/);
	assert.match(JSON.stringify(extension.tools.get("document_read").definition.parameters), /pdf_canvas_top_left/);
	assert.match(readFileSync(join(installed, "python", "document_layout.py"), "utf8"), /2\.126\.0/);
	const { structureUnits } = await import(pathToFileURL(join(installed, "dist", "core", "document-layout.js")).href);
	assert.equal(typeof structureUnits, "function");
	try {
		await assert.rejects(
			extension.tools.get("web_read").definition.execute("packed-metadata", { url: "https://example.com/guide", metadata: "full" }),
			/metadata="full" requires document_id alone/,
		);
		await assert.rejects(
			extension.tools.get("web_read").definition.execute("packed-metadata", { document_id: "missing-snapshot", metadata: "full" }),
			/document_expired/,
		);
		await assert.rejects(
			extension.tools.get("web_view").definition.execute("packed-view", { url: "https://example.com/chart", mode: "image", selector: "#chart" }),
			/selector and wait_ms require screenshot mode/,
		);
		await assert.rejects(
			extension.tools.get("web_read").definition.execute("packed-read", { url: "file:///private" }),
			/web_read supports only http and https/,
		);
		const github = await extension.tools.get("github_search").definition.execute(
			"packed-github", { legs: [{ id: "one", scope: "repositories", query: "is:private" }] },
		);
		assert.equal(github.details.legs[0].status, "invalid");
	} finally {
		for (const close of extension.handlers.get("session_shutdown") ?? []) await close({}, {});
	}
	process.stdout.write("Packed production installation registered eight research tools plus their selector and executed local validation paths.\n");
} finally {
	rmSync(temporaryRoot, { recursive: true, force: true });
}

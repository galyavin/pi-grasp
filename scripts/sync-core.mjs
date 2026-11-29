#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const names = ["web", "public-web", "web-runtime", "github", "documents", "document-worker", "web-crawl", "read-presentation", "relevance", "document-focus", "document-library", "document-input", "document-embedding", "document-layout", "document-tools", "date-evidence", "source-records", "acquisition", "usage-log", "reddit-source", "x-source", "hn-source", "html-body", "html-content", "github-read", "github-files", "declared-links", "page-metadata", "sitemaps", "media", "web-visual", "runtime-paths", "provider-http", "host", "tool-owner", "tool-loading", "native-locks", "document-store-paths", "windows-owner"];
const args = process.argv.slice(2);
const check = args.length === 1 && args[0] === "--check";
const prepack = args.length === 1 && args[0] === "--prepack";
if (args.length > 1 || (args.length === 1 && !check && !prepack)) {
	throw new Error("Usage: node scripts/sync-core.mjs [--check|--prepack]");
}

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const lock = JSON.parse(readFileSync(join(root, "npm-shrinkwrap.json"), "utf8"));
const provenancePath = join(root, "dist", "core", "provenance.json");
const compiler = join(root, "node_modules", "typescript", "bin", "tsc");

function identity() {
	const dependencies = {};
	for (const name of Object.keys(manifest.dependencies).sort()) {
		const locked = lock.packages?.[`node_modules/${name}`];
		if (!locked?.integrity || manifest.dependencies?.[name] !== locked.version) {
			throw new Error(`Packaged ${name} identity does not match its lock`);
		}
		dependencies[name] = { version: locked.version, integrity: locked.integrity };
	}
	return dependencies;
}

function documentRuntimeIdentity() {
	const files = [...readdirSync(join(root, "scripts")).filter((name) => name.endsWith(".mjs") && !name.startsWith("smoke-")).sort().map((name) => `scripts/${name}`), ...readdirSync(join(root, "python")).filter((name) => /\.(py|txt|md)$/.test(name)).sort().map((name) => `python/${name}`)];
	for (const directory of ["native", "runtime-fixtures"]) {
		files.push(...readdirSync(join(root, directory), { recursive: true, withFileTypes: true })
			.filter(entry => entry.isFile() && /\.(c|h|go|mod|node|exe|pdf)$/.test(entry.name))
			.map(entry => join(entry.parentPath, entry.name).slice(root.length + 1).replaceAll("\\", "/")).sort());
	}
	for (const artifact of ["darwin-arm64.node", "darwin-x64.node", "linux-arm64.node", "linux-x64.node", "win32-x64.node", "pi-grasp-owner-win32-x64.exe"]) {
		if (!files.includes(`native/prebuilds/${artifact}`)) throw new Error(`Missing native prebuild: ${artifact}`);
	}
	for (const fixture of ["native.pdf", "scanned.pdf"]) {
		if (!files.includes(`runtime-fixtures/${fixture}`)) throw new Error(`Missing PDF readiness fixture: ${fixture}`);
	}
	return Object.fromEntries(files.map((name) => [name, hash(readFileSync(join(root, name)))]));
}

function assertProvenance() {
	const recorded = JSON.parse(readFileSync(provenancePath, "utf8"));
	if (recorded.schema !== "pi-grasp/core-provenance/v1") {
		throw new Error("Package core provenance schema is missing or unsupported");
	}
	if (JSON.stringify(recorded.dependencies) !== JSON.stringify(identity())) {
		throw new Error("Package dependency identity does not match provenance");
	}
	if (JSON.stringify(recorded.documentRuntime) !== JSON.stringify(documentRuntimeIdentity())) {
		throw new Error("Document runtime source does not match provenance");
	}
	for (const name of names) {
		const source = `src/${name}.ts`;
		if (recorded.modules?.[source] !== hash(readFileSync(join(root, source)))) {
			throw new Error(`Packaged source does not match provenance: ${source}`);
		}
		for (const suffix of ["js", "d.ts"]) {
			const artifact = `dist/core/${name}.${suffix}`;
			if (recorded.artifacts?.[artifact] !== hash(readFileSync(join(root, artifact)))) {
				throw new Error(`Packaged artifact does not match provenance: ${artifact}`);
			}
		}
	}
}

if (prepack) assertProvenance();
if (!existsSync(compiler)) {
	if (prepack) {
		process.stdout.write("Packed core and source match provenance.\n");
		process.exit(0);
	}
	throw new Error("Local TypeScript compiler missing; run npm ci --legacy-peer-deps");
}

const output = mkdtempSync(join(tmpdir(), "pi-grasp-build-"));
try {
	const run = spawnSync(process.execPath, [compiler, "-p", join(root, "tsconfig.json"), "--outDir", output], {
		cwd: root,
		encoding: "utf8",
	});
	if (run.error || run.status !== 0) {
		throw new Error(`Package source compilation failed: ${run.error?.message ?? `${run.stdout}${run.stderr}`}`);
	}
	const artifacts = {};
	const entries = [];
	for (const name of names) {
		for (const suffix of ["js", "d.ts"]) {
			const relative = `dist/core/${name}.${suffix}`;
			const content = readFileSync(join(output, `${name}.${suffix}`));
			artifacts[relative] = hash(content);
			entries.push([relative, content]);
		}
	}
	const provenance = {
		schema: "pi-grasp/core-provenance/v1",
		compiler: `typescript@${JSON.parse(readFileSync(join(root, "node_modules", "typescript", "package.json"), "utf8")).version}`,
		modules: Object.fromEntries(names.map((name) => [`src/${name}.ts`, hash(readFileSync(join(root, "src", `${name}.ts`)))])),
		dependencies: identity(),
		documentRuntime: documentRuntimeIdentity(),
		artifacts,
	};
	entries.push(["dist/core/provenance.json", Buffer.from(`${JSON.stringify(provenance, null, 2)}\n`)]);
	for (const [relative, expected] of entries) {
		const target = join(root, relative);
		if (check || prepack) {
			if (!existsSync(target) || !readFileSync(target).equals(expected)) {
				throw new Error(`Stale generated package file: ${relative}`);
			}
		} else {
			mkdirSync(dirname(target), { recursive: true });
			writeFileSync(target, expected);
		}
	}
	process.stdout.write(check || prepack ? "Package core matches local source.\n" : "Package core built from local source.\n");
} finally {
	rmSync(output, { recursive: true, force: true });
}

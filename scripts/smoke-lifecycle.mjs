#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { execNpm } from "./npm-cli.mjs";

const repo = resolve(import.meta.dirname, "..");
const temp = mkdtempSync(join(tmpdir(), "pi-grasp-lifecycle-"));
const sourceRoot = join(temp, "package");
const project = join(temp, "project");
const agentDir = join(temp, "agent");
const source = "git:https://pi-grasp-fixture.invalid/test/search.git";
const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_GRASP_CACHE_DIR: join(temp, "runtimes"), PI_OFFLINE: "0", PI_TELEMETRY: "0", PI_SKIP_VERSION_CHECK: "1", npm_config_cache: join(temp, "npm-cache"), GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${pathToFileURL(sourceRoot).href}.insteadOf`, GIT_CONFIG_VALUE_0: "https://pi-grasp-fixture.invalid/test/search.git" };
env.PI_GRASP_DOCUMENT_ROOTS = project;
for (const key of [
	"EXA_API_KEY", "TAVILY_API_KEY", "BRAVE_API_KEY", "PARALLEL_API_KEY", "DIFFBOT_API_TOKEN",
	"BRIGHTDATA_API_KEY", "BRIGHTDATA_SERP_ZONE", "PI_GRASP_GITHUB_PUBLIC_TOKEN",
	"PI_GRASP_USAGE_LOG", "PI_GRASP_NATIVE_OWNER_HELPER_PATH",
]) delete env[key];
const hostRoot = process.env.PI_GRASP_TEST_PI_ROOT || join(repo, "node_modules/@earendil-works/pi-coding-agent");
const coreOnly = process.argv.includes("--core-only");
const liveWeb = process.env.PI_GRASP_TEST_LIVE_WEB === "1";
const retained = join(temp, "retained"), localEvidence = join(project, "evidence.txt");
if (process.platform === "linux") {
	delete env.PI_GRASP_DOCUMENT_STORE_DIR;
	env.XDG_DATA_HOME = join(temp, "data");
} else env.PI_GRASP_DOCUMENT_STORE_DIR = retained;
const cli = join(hostRoot, "dist/bundle/cli.js");
function run(binary, args, cwd = project, extra = {}) {
	try { return execFileSync(binary, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 8 * 1024 * 1024, ...extra }).trim(); }
	catch (error) { throw new Error(`${binary} ${args.join(" ")}\n${error.stdout || ""}\n${error.stderr || error.message}`); }
}
const pi = (...args) => run(process.execPath, [cli, ...args]);
const script = (target, name, ...args) => run(process.execPath, [join(target, "scripts", name), ...args], target);
function commit(message) {
	run("git", ["add", "."], sourceRoot);
	run("git", ["-c", "user.name=Lifecycle fixture", "-c", "user.email=fixture@invalid", "commit", "-m", message], sourceRoot);
}
try {
	mkdirSync(project);
	const archive = execNpm(["pack", "--quiet", "--pack-destination", temp], { cwd: repo, env, encoding: "utf8" }).trim().split(/\r?\n/).at(-1);
	run("tar", ["-xzf", join(temp, archive), "-C", temp]);
	writeFileSync(join(sourceRoot, ".gitignore"), "node_modules/\n.document-runtime/\n");
	run("git", ["init", "-b", "main"], sourceRoot); commit("Initial private fixture");
	pi("install", source);
	const target = pi("list").split(/\r?\n/).map(line => line.trim()).find(line => line.startsWith(temp) && /[\\/]git[\\/]/.test(line));
	assert.ok(target);
	const status = () => JSON.parse(script(target, "runtimes.mjs", "status"));
	const initial = status();
	assert.equal(existsSync(initial.base), false, "core install must not opt into runtimes");
	assert.equal(existsSync(join(target, "node_modules/@earendil-works/pi-coding-agent")), false);
	for (const scope of [[], ["--local", "--approve"]]) {
		pi("install", target, ...scope); pi("remove", target, ...scope);
		assert.ok(existsSync(target), "local removal must preserve the user-owned directory");
	}
	writeFileSync(localEvidence, "Retained evidence has lifecycle witness 31415.\n");
	function verifyTools(previous, optional = false, missingLock = false) {
		const probe = `
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const { loadExtensions } = await import(${JSON.stringify(pathToFileURL(join(hostRoot, "dist/core/extensions/loader.js")).href)});
const loaded = await loadExtensions([${JSON.stringify(join(target, "extensions/index.js"))}], ${JSON.stringify(project)});
assert.deepEqual(loaded.errors, []);
const ext = loaded.extensions[0], tools = ext.tools;
const { VERSION } = await import(${JSON.stringify(pathToFileURL(join(hostRoot, "dist/index.js")).href)});
const release = /^([0-9]+)[.]([0-9]+)[.][0-9]+(?:[+][A-Za-z0-9_.-]+)?$/.exec(VERSION);
const lazy = release !== null && (Number(release[1]) > 1 || (Number(release[1]) === 1 && Number(release[2]) >= 6));
assert.equal(tools.size, lazy ? 9 : 8);
assert.equal(tools.has('load_research'), lazy);
const call = (name, input) => tools.get(name).definition.execute('lifecycle', input);
try {
	if (${missingLock}) {
		await assert.rejects(call('web_read', { url: 'file:///private' }), /supports only http and https/);
		await assert.rejects(call('document_prepare', { action: 'inspect' }), /Native file locking is unavailable/);
		console.log('web tools available');
	} else {
		const saved = ${JSON.stringify(previous)} || (await call('document_prepare', { request_key: 'lifecycle', file: ${JSON.stringify(localEvidence)} })).details.source_id;
		assert.ok(saved);
		assert.match((await call('document_read', { source_id: saved })).details.text || '', /31415/);
		if (${liveWeb} && !${JSON.stringify(previous)}) {
			const page = await call('web_read', { url: 'https://www.rfc-editor.org/rfc/rfc9110.txt' });
			assert.match(JSON.stringify(page.content), /HTTP Semantics/i);
			const search = await call('web_search', { query: 'Node.js Node-API documentation', limit: 5 });
			assert.ok(search.details.results?.length, JSON.stringify(search.details));
		}
		if (${optional}) {
			const { DocumentWorker } = await import(${JSON.stringify(pathToFileURL(join(target, "dist/core/document-worker.js")).href)});
			const { bundledNativeHelper } = await import(${JSON.stringify(pathToFileURL(join(target, "dist/core/windows-owner.js")).href)});
			const worker = new DocumentWorker({ nativeOwnerHelperPath: bundledNativeHelper() });
			try { assert.match((await worker.extract(readFileSync(${JSON.stringify(join(repo, "runtime-fixtures/native.pdf"))}))).text, /31415/); }
			finally { await worker.stop(); }
		}
		console.log(saved);
	}
} finally { for (const close of ext.handlers.get('session_shutdown') ?? []) await close({}, {}); }
`;
		return run(process.execPath, ["--input-type=module", "-e", probe], project).split(/\r?\n/).at(-1);
	}
	const saved = verifyTools(null);
	const addon = join(target, "native", "prebuilds", `${process.platform}-${process.arch}.node`);
	renameSync(addon, `${addon}.fixture-hidden`);
	try { assert.equal(verifyTools(null, false, true), "web tools available"); }
	finally { renameSync(`${addon}.fixture-hidden`, addon); }
	if (!coreOnly) {
		script(target, "install-documents.mjs");
		script(target, "install-chromium.mjs");
		const installed = status();
		assert.deepEqual(installed.enabled, { documents: true, chromium: true });
		const marker = join(installed.documents, "update-witness");
		writeFileSync(marker, "survives ordinary updates");
		writeFileSync(join(sourceRoot, "fixture-revision"), "2\n");
		commit("Ordinary update");
		pi("update", source);
		assert.equal(run("git", ["rev-parse", "HEAD"], target), run("git", ["rev-parse", "HEAD"], sourceRoot));
		assert.ok(existsSync(marker), "normal Git update must preserve runtime files");
		script(target, "runtimes.mjs", "check");
		const reqPath = join(sourceRoot, "python/requirements.txt");
		writeFileSync(reqPath, readFileSync(reqPath, "utf8") + "\n# Lifecycle fixture revision\n");
		const provenancePath = join(sourceRoot, "dist/core/provenance.json");
		const provenance = JSON.parse(readFileSync(provenancePath, "utf8"));
		provenance.documentRuntime["python/requirements.txt"] = createHash("sha256").update(readFileSync(reqPath)).digest("hex");
		writeFileSync(provenancePath, JSON.stringify(provenance, null, 2) + "\n");
		commit("New document runtime identity");
		pi("update", source);
		assert.equal(status().present.documents, false, "package update must not set up the new runtime");
		assert.ok(existsSync(marker), "update must keep the earlier working runtime");
		assert.throws(() => script(target, "runtimes.mjs", "check"), /PDF runtime/);
		assert.equal(verifyTools(saved), saved, "retained text must work before explicit runtime restore");
		script(target, "runtimes.mjs", "restore");
		assert.notEqual(status().documents, installed.documents);
		assert.ok(existsSync(marker), "the previous generation remains available to a rollback");
		assert.equal(verifyTools(saved, true), saved);
		script(target, "runtimes.mjs", "clean");
		assert.equal(existsSync(installed.base), false);
	}
	pi("remove", source); assert.equal(existsSync(target), false);
	const libraryDirectory = env.XDG_DATA_HOME && process.platform === "linux"
		? join(env.XDG_DATA_HOME, "pi-grasp", "research-documents") : undefined;
	const library = libraryDirectory ? join(libraryDirectory, readdirSync(libraryDirectory)[0]) : retained;
	assert.ok(existsSync(join(library, "catalog.json")));
	pi("install", source);
	assert.equal(verifyTools(saved), saved);
	pi("remove", source);
	console.log(coreOnly ? "Pi Git install, tool registration, retained evidence, removal and reinstall passed." : "Pi Git install, optional setup, update, explicit restoration, evidence reuse, removal and reinstall passed.");
} finally {
	rmSync(temp, { recursive: true, force: true });
}

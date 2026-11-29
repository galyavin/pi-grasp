import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageEntry = join(packageRoot, "extensions", "index.js");
const managedPiRoot = join(
	packageRoot,
	"node_modules",
	"@earendil-works",
	"pi-coding-agent",
);

function versionAt(root) {
	if (!root) return undefined;
	try {
		return JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
	} catch {
		return undefined;
	}
}

function withoutSearchCredentials(run) {
	const names = [
		"EXA_API_KEY",
		"TAVILY_API_KEY",
		"BRAVE_API_KEY",
		"PARALLEL_API_KEY",
		"DIFFBOT_API_TOKEN",
		"BRIGHTDATA_API_KEY",
		"BRIGHTDATA_SERP_ZONE",
		"PI_GRASP_GITHUB_PUBLIC_TOKEN",
	];
	const previous = new Map(names.map((name) => [name, process.env[name]]));
	for (const name of names) delete process.env[name];
	return Promise.resolve()
		.then(run)
		.finally(() => {
			for (const [name, value] of previous) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		});
}

function textResult(result) {
	const text = result.content?.find((item) => item.type === "text")?.text;
	assert.equal(typeof text, "string", "tool must return model-visible text");
	return JSON.parse(text);
}

function modelSchema(tool) {
	return JSON.parse(JSON.stringify(tool.parameters));
}

const piInstallations = [
	{ root: managedPiRoot, version: JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"))
		.devDependencies["@earendil-works/pi-coding-agent"] },
];

for (const installation of piInstallations) {
	test(
		`Pi ${installation.version} discovers the package and executes its local validation paths`,
		async () => {
			assert.equal(versionAt(installation.root), installation.version);
			assert.ok(existsSync(packageEntry), "package extension entry is missing");
			const manifest = JSON.parse(
				readFileSync(join(packageRoot, "package.json"), "utf8"),
			);
			assert.deepEqual(manifest.pi.extensions, ["./extensions/index.js"]);

			const agentDir = mkdtempSync(join(tmpdir(), "pi-grasp-loader-"));
			const priorAgentDir = process.env.PI_CODING_AGENT_DIR;
			const store = join(agentDir, "retained");
			try {
				process.env.PI_CODING_AGENT_DIR = agentDir;
				writeFileSync(join(agentDir, "pi-grasp.json"), JSON.stringify({
					documentLibrary: { directory: store, maxBytes: 256_000_000 },
				}));
				await withoutSearchCredentials(async () => {
					const { DefaultResourceLoader, SettingsManager } = await import(pathToFileURL(join(installation.root, "dist/index.js")).href);
					const resources = new DefaultResourceLoader({ cwd: packageRoot, agentDir, settingsManager: SettingsManager.inMemory(), additionalExtensionPaths: [packageEntry],
						noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
					await resources.reload();
					const loaded = resources.getExtensions();
					assert.deepEqual(loaded.errors, []);
					assert.equal(loaded.extensions.length, 1);
					const extension = loaded.extensions[0];
					assert.equal(resolve(extension.resolvedPath), packageEntry);
					assert.deepEqual([...extension.tools.keys()].sort(), [
						"document_prepare",
						"document_read",
						"document_search",
						"github_search",
						"load_research",
						"web_crawl",
						"web_read",
						"web_search",
						"web_view",
					]);

					const coreWeb = await import(
						pathToFileURL(join(packageRoot, "dist", "core", "web.js")).href
					);
					const coreGithub = await import(
						pathToFileURL(join(packageRoot, "dist", "core", "github.js")).href
					);
					const canonical = {
						web_search: coreWeb.createWebSearchTool({
							exaApiKey: "",
							tavilyApiKey: "",
							braveApiKey: "",
							parallelApiKey: "",
						}),
						web_read: coreWeb.createWebReadTool(),
						github_search: new coreGithub.GitHubSearchRuntime().createTool(),
					};
					for (const [name, expected] of Object.entries(canonical)) {
						const actual = extension.tools.get(name)?.definition;
						assert.ok(actual, `${name} is not registered`);
						assert.deepEqual(modelSchema(actual), modelSchema(expected));
					}

					const read = extension.tools.get("web_read").definition;
					const prepare = extension.tools.get("document_prepare").definition;
					const inventory = await prepare.execute("inspect-configured-store", { action: "inspect" });
					assert.equal(inventory.details.max_bytes, 256_000_000);
					assert.ok(existsSync(join(store, ".evidence.lock")));
					await assert.rejects(
						read.execute("invalid-url", { url: "file:///private" }, undefined),
						/web_read supports only http and https/,
					);
					const github = extension.tools.get("github_search").definition;
					const result = textResult(
						await github.execute("invalid-query", {
							legs: [{ id: "one", scope: "repositories", query: "tool is:private" }],
							}, undefined),
					);
					assert.equal(result.outcome, "failed");
					assert.deepEqual(
						result.legs.map(({ status, failure_code, request_attempt_started }) => ({
							status,
							failure_code,
							request_attempt_started,
						})),
						[
							{
								status: "invalid",
								failure_code: "invalid_query",
								request_attempt_started: false,
							},
						],
					);

					const shutdown = extension.handlers.get("session_shutdown") ?? [];
					assert.equal(shutdown.length, 1);
					await shutdown[0]({}, {});
					await assert.rejects(
						github.execute("after-shutdown", {
							legs: [{ id: "one", scope: "repositories", query: "tool is:private" }],
							}, undefined),
						/session is shutting down/,
					);
				});
			} finally {
				if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
				else process.env.PI_CODING_AGENT_DIR = priorAgentDir;
				rmSync(agentDir, { recursive: true, force: true });
			}
		},
	);
}

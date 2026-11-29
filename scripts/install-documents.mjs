#!/usr/bin/env node
import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { runtimePython } from "../dist/core/runtime-paths.js";
import { bundledNativeHelper } from "../dist/core/windows-owner.js";
import { paths, enabled, candidate, attemptEnvironment, publish, run, runtimeSettings, setup } from "./runtime-setup.mjs";
import { checkDocuments } from "./runtime-readiness.mjs";

const args = process.argv.slice(2);
if (args.length > 1 || args.some(arg => !["--check", "--rebuild"].includes(arg))) throw new Error("Usage: install-documents.mjs [--check|--rebuild]");
const checker = join(paths.root, "python", "check_runtime.py");
const probeScript = join(paths.root, "python", "check_platform.py");
const pythonEnv = { PYTHONNOUSERSITE: "1", PYTHONDONTWRITEBYTECODE: "1", PIP_DISABLE_PIP_VERSION_CHECK: "1" };

function probe(command) {
	const args = command === "py" ? ["-3", probeScript] : [probeScript];
	const result = spawnSync(command, args, { env: { ...process.env, ...pythonEnv }, encoding: "utf8", timeout: 15_000 });
	if (result.error || result.status !== 0) throw new Error(result.error?.message || result.stderr.trim() || `${command} is unsupported`);
	return JSON.parse(result.stdout);
}

function selectPython(previous) {
	const explicit = process.env.PYTHON;
	const candidates = explicit ? [explicit] : [previous, "python3", "py", "python"].filter(Boolean);
	const failures = [];
	for (const command of new Set(candidates)) {
		try { return probe(command).executable; }
		catch (error) { failures.push(`${command}: ${error.message}`); }
	}
	throw new Error(`No compatible Python found. Set PYTHON to a CPython 3.12–3.14 executable.\n${failures.join("\n")}`);
}

try {
	const profile = runtimeSettings().documents;
	const nativeOwnerHelperPath = (profile ? profile.nativeOwnerHelperPath : process.env.PI_GRASP_NATIVE_OWNER_HELPER_PATH) ?? bundledNativeHelper();
	if (args.includes("--check")) {
		await checkDocuments({ ...profile, nativeOwnerHelperPath }, AbortSignal.timeout(120_000));
		console.log("PDF extraction, rendering and OCR ready.");
	} else await setup(async signal => {
		const verify = async (pythonExecutable, env) => {
			await run(pythonExecutable, [checker], { env, signal });
			await checkDocuments({ pythonExecutable, nativeOwnerHelperPath }, signal);
		};
		const previous = enabled("documents")?.python;
		const installed = args.includes("--rebuild") ? undefined : paths.python;
		const explicit = process.env.PYTHON ? selectPython(previous) : undefined;
		if (installed && existsSync(installed)) {
			try {
				if (explicit && probe(installed).executable !== explicit) throw new Error("Interpreter selection changed");
				await verify(installed, { ...process.env, ...pythonEnv });
				console.log(`Document runtime ready: ${installed}`);
				return;
			} catch { signal.throwIfAborted(); }
		}
		const interpreter = explicit ?? selectPython(previous);
		const generation = candidate("documents");
		const executable = runtimePython(generation.path);
		const env = { ...attemptEnvironment(generation.path), ...pythonEnv };
		await run(interpreter, ["-m", "venv", generation.path], { env, signal });
		await run(executable, ["-m", "pip", "install", "--no-deps", "--only-binary=:all:", "--no-binary=antlr4-python3-runtime", "-r", join(paths.root, "python", "requirements.txt")], { env, signal });
		await run(executable, ["-m", "pip", "check"], { env, signal });
		await verify(executable, env);
		signal.throwIfAborted();
		publish("documents", generation, { python: interpreter });
		console.log(`Document runtime ready: ${generation.path}`);
	});
} catch (error) {
	console.error(`PDF runtime: ${error.message}\nRecover with npm run install:documents -- --rebuild in ${paths.root}`);
	process.exitCode = 1;
}

#!/usr/bin/env node
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { browserExecutableAt } from "../dist/core/web-runtime.js";
import { bundledNativeHelper } from "../dist/core/windows-owner.js";
import { paths, candidate, attemptEnvironment, publish, run, runtimeSettings, setup } from "./runtime-setup.mjs";
import { checkChromium } from "./runtime-readiness.mjs";

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
if (args.length > 1 || args.some(arg => !["--check", "--rebuild"].includes(arg))) throw new Error("Usage: install-chromium.mjs [--check|--rebuild]");
try {
	const profile = runtimeSettings().browser;
	const nativeOwnerHelperPath = profile?.nativeOwnerHelperPath ?? process.env.PI_GRASP_NATIVE_OWNER_HELPER_PATH ?? bundledNativeHelper();
	if (args.includes("--check")) {
		await checkChromium(profile?.executablePath ?? browserExecutableAt(), nativeOwnerHelperPath, AbortSignal.timeout(45_000));
	} else await setup(async signal => {
		const installed = args.includes("--rebuild") ? undefined : browserExecutableAt();
		if (installed && existsSync(installed)) {
			try { await checkChromium(installed, nativeOwnerHelperPath, signal); return; }
			catch { signal.throwIfAborted(); }
		}
		const generation = candidate("chromium");
		const cli = join(dirname(require.resolve("playwright/package.json")), "cli.js");
		const env = { ...attemptEnvironment(generation.path), PLAYWRIGHT_BROWSERS_PATH: generation.path };
		await run(process.execPath, [cli, "install", "--no-shell", "chromium"], { env, signal });
		await checkChromium(browserExecutableAt(generation.path), nativeOwnerHelperPath, signal);
		signal.throwIfAborted();
		publish("chromium", generation);
	});
} catch (error) {
	console.error(`Browser runtime: ${error.message}\nRecover with npm run install:chromium -- --rebuild in ${paths.root}`);
	process.exitCode = 1;
}

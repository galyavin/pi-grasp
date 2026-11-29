#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { paths, enabled, featurePath, run, runtimeSettings, setup } from "./runtime-setup.mjs";

const command = process.argv[2];
if (process.argv.length !== 3 || !["restore", "check", "clean", "status"].includes(command)) throw new Error("Usage: runtimes.mjs restore|check|clean|status");
const features = ["documents", "chromium"];
const directories = path => existsSync(path) ? readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name) : [];
const removeIfEmpty = path => { if (existsSync(path) && readdirSync(path).length === 0) rmdirSync(path); };

function clean() {
	const preserved = [];
	for (const name of features) {
		const component = join(paths.base, name);
		const generations = join(component, "generations");
		for (const key of directories(generations)) {
			const revisions = join(generations, key);
			for (const id of directories(revisions)) {
				const generation = join(revisions, id);
				if (existsSync(join(generation, ".verified"))) rmSync(generation, { recursive: true });
				else preserved.push(generation);
			}
			removeIfEmpty(revisions);
		}
		removeIfEmpty(generations);
		const selection = enabled(name);
		for (const legacy of directories(component).filter(value => value !== "generations")) {
			const directory = join(component, legacy);
			// Legacy releases recorded opt-in only after completing setup. They
			// did not record settlement by generation, so leave unknown copies.
			if (selection && legacy === (name === "documents" ? paths.documentIdentity : paths.chromiumIdentity) && !selection.generations) rmSync(directory, { recursive: true });
			else preserved.push(directory);
		}
		rmSync(featurePath(name), { force: true });
		removeIfEmpty(component);
	}
	for (const entry of readdirSync(paths.base)) {
		if (/^(documents|chromium|owner)\.json\.[a-f0-9-]{36}\.tmp$/.test(entry)) rmSync(join(paths.base, entry), { force: true });
	}
	if (preserved.length === 0) {
		rmSync(join(paths.base, "owner.json"));
		removeIfEmpty(paths.base);
	} else console.log(`Preserved runtime directories without a retirement record:\n${preserved.join("\n")}\nRemove them manually after all installers and their subprocesses have exited.`);
}

try {
	if (command === "status") {
		console.log(JSON.stringify({ ...paths, enabled: Object.fromEntries(features.map(name => [name, !!enabled(name)])), present: { documents: existsSync(paths.python), chromium: existsSync(paths.chromium) } }, null, 2));
	} else if (command === "clean") {
		if (existsSync(paths.base)) {
			const owner = JSON.parse(readFileSync(join(paths.base, "owner.json"), "utf8"));
			if (owner.schema !== 1 || owner.packageRoot !== paths.root) throw new Error("Refusing to remove an unowned runtime cache");
			await setup(clean);
		}
		console.log(`Removed verified optional runtimes and opt-in state: ${paths.base}`);
	} else {
		const config = command === "check" ? runtimeSettings() : {};
		let failed = false;
		for (const name of features) {
			const overridden = name === "documents" ? config.documents?.pythonExecutable : config.browser?.executablePath;
			if (!enabled(name) && !(command === "check" && overridden)) continue;
			const args = [join(paths.root, "scripts", `install-${name}.mjs`)];
			if (command === "check") args.push("--check");
			try { await run(process.execPath, args); }
			catch (error) { failed = true; console.error(`${name}: ${error.message}`); }
		}
		if (failed) process.exitCode = 1;
		else console.log(command === "check" ? "Selected optional runtimes verified." : "Opted-in optional runtimes ready.");
	}
} catch (error) {
	console.error(`Optional runtime ${command} failed: ${error.message}`);
	process.exitCode = 1;
}

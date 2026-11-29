import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { execNpm } from "../scripts/npm-cli.mjs";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function copyPackageFixture(target) {
	mkdirSync(target, { recursive: true });
	for (const path of [
		"LICENSE",
		"NOTICE",
		"README.md",
		"dist",
		"extensions",
		"npm-shrinkwrap.json",
		"package.json",
		"scripts",
		"src",
		"python",
		"native",
		"runtime-fixtures",
		"tsconfig.json",
	]) {
		cpSync(join(packageRoot, path), join(target, path), { recursive: true });
	}
}

test("a standalone packed directory can repack and rejects altered core artifacts", () => {
	const parent = mkdtempSync(join(tmpdir(), "pi-grasp-standalone-"));
	const standalone = join(parent, "package");
	try {
		copyPackageFixture(standalone);
		const packOutput = execNpm(["pack", "--dry-run", "--json"], {
			cwd: standalone,
			encoding: "utf8",
		});
		const report = JSON.parse(packOutput.slice(packOutput.lastIndexOf("\n[") + 1));
		assert.equal(report[0]?.name, "pi-grasp");
		assert.ok(report[0]?.files.some(({ path }) => path === "NOTICE"));
		assert.ok(report[0]?.files.some(({ path }) => path === "native/prebuilds/pi-grasp-owner-win32-x64.exe"));
		assert.ok(report[0]?.files.some(({ path }) => path === "runtime-fixtures/scanned.pdf"));
		assert.ok(
			report[0]?.files.some(({ path }) => path === "scripts/sync-core.mjs"),
			"portable prepack validator must be included",
		);

		const artifact = join(standalone, "dist", "core", "web.js");
		writeFileSync(artifact, `${readFileSync(artifact, "utf8")}\n// altered\n`);
		const rejected = spawnSync(
			process.execPath,
			["scripts/sync-core.mjs", "--prepack"],
			{ cwd: standalone, encoding: "utf8" },
		);
		assert.notEqual(rejected.status, 0);
		assert.match(`${rejected.stdout}${rejected.stderr}`, /does not match provenance: dist\/core\/web\.js/);
	} finally {
		rmSync(parent, { recursive: true, force: true });
	}
});

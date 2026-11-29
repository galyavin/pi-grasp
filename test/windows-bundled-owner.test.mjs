import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { bundledNativeHelper, normalizeWindowsEnvironment, prepareBundledJobs } from "../dist/core/windows-owner.js";
import { protectedNativeScratch } from "../dist/core/document-worker.js";

const skip = process.platform !== "win32" || process.arch !== "x64";
const windowsOwner = new URL("../dist/core/windows-owner.js", import.meta.url).href;
const workload = `
const {spawn}=require('node:child_process');
const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
console.log(JSON.stringify({leader:process.pid,descendant:child.pid}));
setInterval(()=>{},1000);
`;

function launch(helper, id, cwd) {
	const proc = spawn(helper, ["--run"], { cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
	proc.stderr.resume();
	proc.stdin.on("error", () => {});
	proc.stdin.write(JSON.stringify({ executable: process.execPath, args: ["-e", workload], cwd, env: { SYSTEMROOT: process.env.SYSTEMROOT }, jobId: id }) + "\n");
	return proc;
}

async function readiness(child) {
	let text = "";
	const timer = setTimeout(() => child.kill(), 8000);
	try {
		for await (const chunk of child.stdout) {
			text += chunk;
			if (text.includes("\n")) return JSON.parse(text.split("\n")[0]);
		}
		throw new Error("No readiness from the contained process");
	} finally { clearTimeout(timer); }
}

async function verifyExited(...pids) {
	for (const pid of pids) {
		assert.ok(Number.isInteger(pid) && pid > 0);
		const deadline = Date.now() + 5000;
		for (;;) {
			try { process.kill(pid, 0); }
			catch (error) { if (error.code === "ESRCH") break; throw error; }
			assert.ok(Date.now() < deadline, `PID ${pid} survived its owner`);
			await delay(50);
		}
	}
}

test("native launch environment has one value for each Windows key", () => {
	const normalized = normalizeWindowsEnvironment({ Path: "first", PATH: "last", Temp: "ambient", Missing: undefined });
	assert.deepEqual({ ...normalized }, { PATH: "last", TEMP: "ambient" });
});

for (const action of ["cancel", "helper crash"]) {
	test(`bundled Windows owner cleans up after ${action}`, { skip, timeout: 20_000 }, async () => {
		const installed = bundledNativeHelper();
		assert.ok(installed);
		const caseAlias = join(dirname(installed), basename(installed).toUpperCase());
		const alias = existsSync(caseAlias) ? caseAlias : `${dirname(installed)}\\.\\${basename(installed)}`;
		const helper = action === "cancel" ? alias : installed;
		const scratch = await protectedNativeScratch(helper, process.execPath, process.execPath, 5000, AbortSignal.timeout(5000));
		assert.ok(existsSync(scratch));
		const id = randomUUID();
		const jobs = prepareBundledJobs(helper, id);
		assert.ok(jobs, "an alias must use the bundled ownership protocol");
		const proc = launch(helper, id, scratch);
		const closed = once(proc, "close");
		let receipts = "", settled = false;
		proc.stderr.on("data", bytes => { receipts += bytes.toString(); });
		try {
			const { leader, descendant } = await readiness(proc);
			if (action === "cancel") proc.stdin.end('{"op":"cancel"}\n');
			else proc.kill();
			await closed;
			await jobs.settle();
			settled = true;
			if (action === "cancel") assert.match(receipts, /"op":"settled","activeProcesses":0/);
			else assert.doesNotMatch(receipts, /"op":"settled"/);
			await verifyExited(leader, descendant);
		} finally {
			if (proc.exitCode === null && proc.signalCode === null) proc.kill();
			await closed;
			if (!settled) await jobs.settle();
			await rm(scratch, { recursive: true });
		}
	});
}

test("loss of Pi closes the lifetime Job and retires helper and descendants", { skip, timeout: 20_000 }, async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-job-life-test-"));
	const program = `
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {createInterface} from 'node:readline';
import {bundledNativeHelper, prepareBundledJobs} from ${JSON.stringify(windowsOwner)};
const launch = ${launch.toString()};
const workload = ${JSON.stringify(workload)};
const helper = bundledNativeHelper(), id = randomUUID();
const ownership = prepareBundledJobs(helper, id);
const child = launch(helper, id, process.cwd());
createInterface({ input: child.stdout }).once('line', (line) => {
 const value = JSON.parse(line);
 console.log(JSON.stringify({...value, helper: child.pid}));
});
setInterval(() => {}, 1000);
`;
	const parent = spawn(process.execPath, ["--input-type=module", "-e", program], { cwd: dir, stdio: ["ignore", "pipe", "inherit"] });
	const exited = once(parent, "exit");
	try {
		const { leader, descendant, helper } = await readiness(parent);
		parent.kill();
		await exited;
		await verifyExited(helper, leader, descendant);
	} finally {
		if (parent.exitCode === null && parent.signalCode === null) parent.kill();
		await exited;
		await rm(dir, { recursive: true });
	}
});

import { constants, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The hooks see every open of the usage log: the flags used, and a point just after the open where a test can swap the file.
const hooks = vi.hoisted(() => ({ opens: [] as Array<{ path: string; flags: number }>, afterOpen: undefined as undefined | (() => void), beforeOpen: undefined as undefined | (() => void) }));
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		openSync: ((...args: Parameters<typeof actual.openSync>) => {
			hooks.beforeOpen?.();
			hooks.opens.push({ path: String(args[0]), flags: Number(args[1]) });
			const fd = actual.openSync(...args);
			hooks.afterOpen?.();
			return fd;
		}) as typeof actual.openSync,
	};
});
import { NOFOLLOW, USAGE_UNAVAILABLE, UsageLog } from "../src/usage-log.js";

let base: string;
beforeEach(() => { base = realpathSync(mkdtempSync(join(tmpdir(), "t18-usagelog-"))); hooks.opens.length = 0; hooks.afterOpen = undefined; hooks.beforeOpen = undefined; });
afterEach(() => rmSync(base, { recursive: true, force: true }));

const RECORD = [{ v: 1, type: "lane", sent: true }];
const notices: Array<string | null> = [];
const bind = (file: string) => { notices.length = 0; return new UsageLog(file, (note) => notices.push(note)); };
/** An outside directory with a log file in it that must never change. */
function outside(name = "outside") {
	const dir = join(base, name); mkdirSync(join(dir, "logs"), { recursive: true });
	const file = join(dir, "logs", "search-usage.jsonl"); writeFileSync(file, "outside bytes\n");
	return { dir, file, bytes: () => readFileSync(file, "utf8") };
}
const layout = (root = base) => { const home = join(root, "home"); mkdirSync(join(home, "logs"), { recursive: true }); return { home, file: join(home, "logs", "search-usage.jsonl") }; };

describe("usage log append guard", () => {
	it("writes a normal layout with no note", () => {
		const { file } = layout(); const log = bind(file);
		log.append(RECORD); log.append(RECORD);
		expect(readFileSync(file, "utf8")).toBe(JSON.stringify(RECORD[0]) + "\n" + JSON.stringify(RECORD[0]) + "\n");
		expect((statMode(file) & 0o777)).toBe(0o600);
		expect(notices).toEqual([]);
	});

	it("(a) never writes through a symlinked log file; the target is byte-identical and the note is shown", () => {
		const { file } = layout(), target = outside();
		symlinkSync(target.file, file);
		bind(file).append(RECORD);
		expect(target.bytes()).toBe("outside bytes\n");
		expect(notices).toEqual([USAGE_UNAVAILABLE]);
	});

	it("(d) never writes into a file hard-linked at the log name; the target is byte-identical and the note is shown", () => {
		const { file } = layout(), target = outside();
		linkSync(target.file, file); // a real hard link: same inode, owned by us, a regular file, no symlink anywhere
		expect(statSync(file).nlink).toBe(2);
		bind(file).append(RECORD);
		expect(target.bytes()).toBe("outside bytes\n");
		expect(readFileSync(file, "utf8")).toBe("outside bytes\n");
		expect(notices).toEqual([USAGE_UNAVAILABLE]);
	});

	it("(a) a dangling symlink at the log name creates nothing at its target", () => {
		const { file } = layout(), missing = join(base, "outside-missing.jsonl");
		symlinkSync(missing, file);
		bind(file).append(RECORD);
		expect(existsSync(missing)).toBe(false);
		expect(notices).toEqual([USAGE_UNAVAILABLE]);
	});

	it("(b) never writes through a symlinked logs directory", () => {
		const home = join(base, "home"), target = outside(); mkdirSync(home);
		symlinkSync(join(target.dir, "logs"), join(home, "logs"));
		bind(join(home, "logs", "search-usage.jsonl")).append(RECORD);
		expect(target.bytes()).toBe("outside bytes\n");
		expect(notices).toEqual([USAGE_UNAVAILABLE]);
	});

	it("(c) never writes through a symlinked parent (the host data folder itself)", () => {
		const target = outside();
		symlinkSync(target.dir, join(base, "home"));
		bind(join(base, "home", "logs", "search-usage.jsonl")).append(RECORD);
		expect(target.bytes()).toBe("outside bytes\n");
		expect(notices).toEqual([USAGE_UNAVAILABLE]);
	});

	it("a symlink swapped in after binding is caught (the home becomes a link)", () => {
		const { home, file } = layout(), target = outside(), log = bind(file);
		log.append(RECORD);
		rmSync(home, { recursive: true }); symlinkSync(target.dir, home);
		log.append(RECORD);
		expect(target.bytes()).toBe("outside bytes\n");
		expect(notices).toEqual([USAGE_UNAVAILABLE]);
	});

	it("a swap above the walk is caught by the resolved-path comparison, not by lstat", () => {
		const first = join(base, "a"), second = join(base, "b");
		for (const dir of [first, second]) mkdirSync(join(dir, "home", "logs"), { recursive: true });
		writeFileSync(join(second, "home", "logs", "search-usage.jsonl"), "second bytes\n");
		const link = join(base, "p"); symlinkSync(first, link);
		const log = bind(join(link, "home", "logs", "search-usage.jsonl"));
		log.append(RECORD);
		expect(notices).toEqual([]);
		rmSync(link); symlinkSync(second, link); // every lexical component below the link is still a plain directory
		log.append(RECORD);
		expect(readFileSync(join(second, "home", "logs", "search-usage.jsonl"), "utf8")).toBe("second bytes\n");
		expect(notices).toEqual([USAGE_UNAVAILABLE]);
	});

	it("a file swapped after the open is not written: the open descriptor must be the file now at the path", () => {
		const { file } = layout(), log = bind(file);
		hooks.afterOpen = () => { hooks.afterOpen = undefined; renameSync(file, file + ".old"); writeFileSync(file, ""); };
		log.append(RECORD);
		expect(readFileSync(file + ".old", "utf8")).toBe("");
		expect(readFileSync(file, "utf8")).toBe("");
		expect(notices).toEqual([USAGE_UNAVAILABLE]);
	});

	it("recovers: the note clears when a later append is safe again", () => {
		const { file } = layout(), target = outside(), log = bind(file);
		rmSync(file, { force: true }); symlinkSync(target.file, file);
		log.append(RECORD);
		rmSync(file); log.append(RECORD);
		expect(target.bytes()).toBe("outside bytes\n");
		expect(readFileSync(file, "utf8")).toBe(JSON.stringify(RECORD[0]) + "\n");
		expect(notices).toEqual([USAGE_UNAVAILABLE, null]);
	});

	it("opens write-only, append-only and without following a link", () => {
		const { file } = layout(); bind(file).append(RECORD); bind(file).append(RECORD);
		const flags = hooks.opens.filter((open) => open.path === file).map((open) => open.flags);
		expect(flags.length).toBeGreaterThanOrEqual(2);
		for (const value of flags) {
			expect(value & constants.O_WRONLY).toBe(constants.O_WRONLY);
			expect(value & constants.O_APPEND).toBe(constants.O_APPEND);
			expect(value & NOFOLLOW).toBe(NOFOLLOW); // O_NOFOLLOW_ANY on macOS, O_NOFOLLOW elsewhere
			if (process.platform === "darwin") expect(NOFOLLOW).toBe(0x20000000);
			expect(value & constants.O_NONBLOCK).toBe(constants.O_NONBLOCK); // a planted FIFO must never block the host
		}
		expect(flags[0]! & (constants.O_CREAT | constants.O_EXCL)).toBe(constants.O_CREAT | constants.O_EXCL); // first creation is exclusive
	});
});

import { statSync } from "node:fs";
function statMode(path: string): number { return statSync(path).mode; }

import { execFileSync } from "node:child_process";
import { openSync as rawOpen, closeSync as rawClose } from "node:fs";
import { usageLogFor } from "../src/usage-log.js";
describe("review additions", () => {
	it("a logs directory swapped for a link just before the open is not written through (the second directory check)", () => {
		const { home, file } = layout(), target = outside(), log = bind(file);
		log.append(RECORD);
		hooks.beforeOpen = () => { hooks.beforeOpen = undefined; renameSync(join(home, "logs"), join(home, "logs.real")); symlinkSync(join(target.dir, "logs"), join(home, "logs")); };
		log.append(RECORD);
		expect(target.bytes()).toBe("outside bytes\n");
		expect(notices).toEqual([USAGE_UNAVAILABLE]);
	});

	it("a FIFO at the log name is refused without writing (a reader is held open so the test itself cannot block)", () => {
		const { file } = layout();
		execFileSync("/usr/bin/mkfifo", [file]);
		const reader = rawOpen(file, constants.O_RDONLY | constants.O_NONBLOCK);
		try { bind(file).append(RECORD); } finally { rawClose(reader); }
		expect(notices).toEqual([USAGE_UNAVAILABLE]);
	});

	it("a notice callback attached after a failure hears it", () => {
		const { file } = layout(), target = outside();
		rmSync(file, { force: true }); symlinkSync(target.file, file);
		usageLogFor(file).append(RECORD);
		const late: Array<string | null> = [];
		usageLogFor(file, (note) => late.push(note));
		expect(late).toEqual([USAGE_UNAVAILABLE]);
	});
});

import { closeSync, openSync, constants, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Races and owner checks the plain-fs tests cannot reach. Hooks around every fs call the guard makes.
const hooks = vi.hoisted(() => ({
	beforeOpen: undefined as undefined | (() => void),
	afterOpen: undefined as undefined | (() => void),
	beforeLstat: undefined as undefined | ((path: string) => void),
	uidFor: undefined as undefined | ((path: string | number) => number | undefined),
	shortWrite: false,
}));
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const withUid = <T extends { uid: number }>(stat: T, key: string | number): T => {
		const uid = hooks.uidFor?.(key);
		return uid === undefined ? stat : Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid });
	};
	return {
		...actual,
		openSync: ((...args: Parameters<typeof actual.openSync>) => { hooks.beforeOpen?.(); const fd = actual.openSync(...args); hooks.afterOpen?.(); return fd; }) as typeof actual.openSync,
		lstatSync: ((path: string, ...rest: unknown[]) => { hooks.beforeLstat?.(String(path)); return withUid((actual.lstatSync as any)(path, ...rest), String(path)); }) as typeof actual.lstatSync,
		fstatSync: ((fd: number, ...rest: unknown[]) => withUid((actual.fstatSync as any)(fd, ...rest), fd)) as typeof actual.fstatSync,
		writeSync: ((fd: number, buffer: any, ...rest: unknown[]) => {
			if (hooks.shortWrite && Buffer.isBuffer(buffer)) return (actual.writeSync as any)(fd, buffer.subarray(0, 3));
			if (hooks.shortWrite && typeof buffer === "string") return (actual.writeSync as any)(fd, buffer.slice(0, 3));
			return (actual.writeSync as any)(fd, buffer, ...rest);
		}) as typeof actual.writeSync,
	};
});
import { USAGE_UNAVAILABLE, UsageLog } from "../src/usage-log.js";

let base: string;
beforeEach(() => { base = realpathSync(mkdtempSync(join(tmpdir(), "t18-usagelog-race-"))); Object.assign(hooks, { beforeOpen: undefined, afterOpen: undefined, beforeLstat: undefined, uidFor: undefined, shortWrite: false }); });
afterEach(() => rmSync(base, { recursive: true, force: true }));
const RECORD = [{ v: 1, type: "lane", sent: true }];
const notices: Array<string | null> = [];
const bind = (file: string) => { notices.length = 0; return new UsageLog(file, (note) => notices.push(note)); };
function outside() { const dir = join(base, "outside"); mkdirSync(join(dir, "logs"), { recursive: true }); const file = join(dir, "logs", "search-usage.jsonl"); writeFileSync(file, "outside bytes\n"); return { dir, file, bytes: () => readFileSync(file, "utf8") }; }
const layout = () => { const home = join(base, "home"); mkdirSync(join(home, "logs"), { recursive: true }); return { home, file: join(home, "logs", "search-usage.jsonl") }; };
const fds = () => readdirSync("/dev/fd").length;

describe("usage log races and owner checks", () => {
	it("R1 post-open nlink: open goes through a swapped dir to an outside file (nlink 1 at fstat), then the dir is restored and the name hard-linked to it before the re-stat", () => {
		const { home, file } = layout(), target = outside(), log = bind(file);
		log.append(RECORD); // healthy, file exists
		const logs = join(home, "logs"), real = join(home, "logs.real");
		hooks.beforeOpen = () => { hooks.beforeOpen = undefined; renameSync(logs, real); symlinkSync(join(target.dir, "logs"), logs); };
		hooks.afterOpen = () => { hooks.afterOpen = undefined; rmSync(logs); renameSync(real, logs); };
		let checkDirs = 0;
		hooks.beforeLstat = (path) => {
			if (path === logs) checkDirs++;
			if (path === file && checkDirs >= 2) { hooks.beforeLstat = undefined; rmSync(file); linkSync(target.file, file); }
		};
		log.append(RECORD);
		expect(target.bytes()).toBe("outside bytes\n");
		expect(notices).toEqual([USAGE_UNAVAILABLE]);
	});

	it("R2 owner check on the walk: a logs directory owned by another uid is refused", () => {
		const { home, file } = layout(), log = bind(file);
		hooks.uidFor = (key) => key === join(home, "logs") ? 4242 : undefined;
		log.append(RECORD);
		expect(existsSync(file)).toBe(false);
		expect(notices).toEqual([USAGE_UNAVAILABLE]);
	});

	it("R3 owner check on the parent: a host data folder owned by another uid is refused", () => {
		const { home, file } = layout(), log = bind(file);
		hooks.uidFor = (key) => key === home ? 4242 : undefined;
		log.append(RECORD);
		expect(existsSync(file)).toBe(false);
		expect(notices).toEqual([USAGE_UNAVAILABLE]);
	});

	it("R4 owner check on the file: a log file owned by another uid is refused (fstat and the re-stat)", () => {
		const { file } = layout(); writeFileSync(file, "x\n"); const log = bind(file);
		hooks.uidFor = (key) => typeof key === "number" || key === file ? 4242 : undefined;
		log.append(RECORD);
		expect(readFileSync(file, "utf8")).toBe("x\n");
		expect(notices).toEqual([USAGE_UNAVAILABLE]);
	});

	it("R5 short write: the note is shown", () => {
		const { file } = layout(), log = bind(file);
		hooks.shortWrite = true;
		log.append(RECORD);
		expect(notices).toEqual([USAGE_UNAVAILABLE]);
		hooks.shortWrite = false;
		log.append(RECORD);
		// what a counting reader sees after recovery: a torn first line
		expect(readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => { try { JSON.parse(line); return "ok"; } catch { return "torn"; } })).toEqual(["torn"]);
	});

	it("R6 no fd leaks on any failure path", () => {
		const { home, file } = layout(), target = outside();
		const before = fds();
		// symlinked file, hard link, FIFO with reader, swapped dir, short write, foreign owner
		symlinkSync(target.file, file); bind(file).append(RECORD); rmSync(file);
		linkSync(target.file, file); bind(file).append(RECORD); rmSync(file);
		spawnSync("/usr/bin/mkfifo", [file]); const reader = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
		bind(file).append(RECORD); closeSync(reader); rmSync(file);
		hooks.afterOpen = () => { hooks.afterOpen = undefined; renameSync(file, file + ".old"); writeFileSync(file, ""); }; bind(file).append(RECORD);
		hooks.shortWrite = true; bind(file).append(RECORD); hooks.shortWrite = false;
		hooks.uidFor = (key) => typeof key === "number" ? 4242 : undefined; bind(file).append(RECORD); hooks.uidFor = undefined;
		void home;
		expect(fds()).toBe(before);
	});

	// Only macOS refuses a link in any path component at open (O_NOFOLLOW_ANY). Elsewhere this swap is the documented residue in src/usage-log.ts.
	it.skipIf(process.platform !== "darwin")("R8 triple swap: link for the open, real for the second directory check, link again for the re-stat", () => {
		const { home, file } = layout(), target = outside(), log = bind(file);
		log.append(RECORD);
		const logs = join(home, "logs"), real = join(home, "logs.real");
		const toLink = () => { renameSync(logs, real); symlinkSync(join(target.dir, "logs"), logs); };
		const toReal = () => { rmSync(logs); renameSync(real, logs); };
		hooks.beforeOpen = () => { hooks.beforeOpen = undefined; toLink(); };
		hooks.afterOpen = () => { hooks.afterOpen = undefined; toReal(); };
		let checkDirs = 0;
		hooks.beforeLstat = (path) => {
			if (path === logs) checkDirs++;
			if (path === file && checkDirs >= 2) { hooks.beforeLstat = undefined; toLink(); }
		};
		log.append(RECORD);
		expect(target.bytes()).toBe("outside bytes\n");
		expect(notices).toEqual([USAGE_UNAVAILABLE]);
	});

});

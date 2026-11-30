import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, realpath, writeFile, rm, access } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { checkOwnedBrowser, inspectWebRenderer, launchOwnedBrowser, WebRuntime } from "../src/web-runtime.js";
import { PublicConnectProxy } from "../src/public-web.js";

vi.mock("node:child_process", async original => ({ ...await original<typeof import("node:child_process")>(), spawn: vi.fn((await original<typeof import("node:child_process")>()).spawn) }));
vi.mock("node:fs/promises", async original => {
 const fs = await original<typeof import("node:fs/promises")>();
 return { ...fs, mkdtemp: vi.fn(fs.mkdtemp) };
});
const browser = process.env.PI_GRASP_TEST_BROWSER ?? inspectWebRenderer().chromiumExecutable;
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
function rows() {
 return execFileSync("/bin/ps", ["-axo", "pid=,pgid=,lstart=,command="], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } }).split("\n").flatMap(line => {
  const m = /^\s*(\d+)\s+(\d+)\s+(.{24})\s+(.*)$/.exec(line);
  return m ? [{ pid: Number(m[1]), group: Number(m[2]), birth: m[3], command: m[4]! }] : [];
 });
}
const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
async function fixture(mode: "reject" | "handshake") {
 const root = await realpath(await mkdtemp(join(tmpdir(), "pi-browser-startup-test-")));
 const executable = join(root, "chrome");
 // Both fixtures exec the actual pinned Chrome. The handshake fixture removes
 // its pipe argument, so Chrome is live but the supported Playwright handshake
 // is genuinely pending. No upstream internals or simulated terminal events.
 const script = mode === "reject" ? `exec ${quote(browser)} "$@" --version\n` :
  `n=$#\nwhile [ "$n" -gt 0 ]; do\n arg=$1; shift; n=$((n-1))\n if [ "$arg" != "--remote-debugging-pipe" ]; then set -- "$@" "$arg"; fi\ndone\nexec ${quote(browser)} "$@" --remote-debugging-port=0\n`;
 await writeFile(executable, "#!/bin/sh\n" + script, { mode: 0o700 });
 return { root, executable };
}
function startupChild() {
 const index = vi.mocked(spawn).mock.calls.findLastIndex(call => call[0] === process.execPath);
 if (index < 0) throw new Error("startup child not spawned");
 const child = vi.mocked(spawn).mock.results[index]!.value as ReturnType<typeof spawn>;
 const config = JSON.parse(child.spawnargs[3]!);
 const directory = config.args.find((arg: string) => arg.startsWith("--breakpad-dump-location=")).slice("--breakpad-dump-location=".length) as string;
 return { child, directory };
}
async function absent(directory: string) {
 expect(rows().filter(row => row.command.includes(directory))).toEqual([]);
 await expect(access(directory)).rejects.toThrow();
}

test.skipIf(process.platform !== "darwin")("actual pinned Chrome rejection rejects after startup child pipes, groups and private scratch settle", async () => {
 vi.mocked(spawn).mockClear();
 const f = await fixture("reject");
 try {
  await expect(launchOwnedBrowser(f.executable, undefined, 5000)).rejects.toThrow(/browser owner closed during startup.*Protocol error/s);
  const { child, directory } = startupChild();
  expect(child.exitCode).not.toBeNull();
  expect(child.stdout!.destroyed).toBe(true); expect(child.stderr!.destroyed).toBe(true);
  await absent(directory);
 } finally { await rm(f.root, { recursive: true, force: true }); }
}, 10000);

test.skipIf(process.platform !== "darwin").each(["deadline", "setup cancel"] as const)("actual pinned Chrome pending startup: %s joins exact escaped handlers and pipes, never time-as-quiescence", async mode => {
 vi.mocked(spawn).mockClear();
 const f = await fixture("handshake"), controller = new AbortController();
 const reason = new Error("operator cancelled startup");
 const startupDeadlineMs = 4_500;
 let settled = false, retain = true;
 const operation = mode === "deadline" ? launchOwnedBrowser(f.executable, undefined, startupDeadlineMs) : checkOwnedBrowser(f.executable, controller.signal);
 const outcome = operation.then(() => { settled = true; return undefined; }, error => { settled = true; return error as Error; });
 let guard: ReturnType<typeof vi.spyOn> | undefined;
 try {
  await vi.waitFor(() => expect(vi.mocked(spawn).mock.calls.some(call => call[0] === process.execPath)).toBe(true), { timeout: 3000 });
  const { child, directory } = startupChild();
  const nativeKill = process.kill.bind(process);
  guard = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
   if (pid === -child.pid! && signal === 0 && retain) throw Object.assign(new Error("unknown startup group custody"), { code: "EPERM" });
   return nativeKill(pid, signal);
  });
  let escaped: ReturnType<typeof rows> = [];
  await vi.waitFor(() => {
   const current = rows();
   expect(current.some(row => row.command.startsWith(browser + " ") && row.command.includes(" --breakpad-dump-location=" + directory + " "))).toBe(true);
   escaped = current.filter(row => row.command.includes("/chrome_crashpad_handler --") && row.command.includes(" --database=" + directory + " "));
   expect(escaped).toHaveLength(2);
  }, { timeout: 3_500, interval: 10 });
  let closed = false; child.once("close", () => { closed = true; });
  if (mode === "setup cancel") controller.abort(reason);
  await wait(mode === "deadline" ? startupDeadlineMs + 200 : 100);
  expect(settled).toBe(false); await expect(access(directory)).resolves.toBeUndefined();
  retain = false;
  const error = await outcome;
  if (mode === "setup cancel") expect(error).toBe(reason);
  else expect(error?.message).toBe("browser owned startup deadline exceeded");
  expect(closed).toBe(true);
  expect(child.stdout!.destroyed).toBe(true); expect(child.stderr!.destroyed).toBe(true);
  for (const row of escaped) expect(() => nativeKill(row.pid, 0)).toThrowError(expect.objectContaining({ code: "ESRCH" }));
  await absent(directory);
 } finally {
  retain = false; guard?.mockRestore(); controller.abort(reason);
  await outcome; await rm(f.root, { recursive: true, force: true });
 }
}, 15000);

test.skipIf(process.platform !== "darwin")("startup owner's cleanup failure remains visible after actual Chrome and pipes settle", async () => {
 vi.mocked(spawn).mockClear();
 const actual = vi.mocked(spawn).getMockImplementation()!;
 vi.mocked(spawn).mockImplementationOnce((executable, args, options) => {
  const modified = [...args!];
  // Inject only our helper's terminal error status. Real supported Chrome
  // launch/close and all process/pipe observations remain in effect.
  modified[1] = "process.on('beforeExit',()=>{process.stderr.write('fixture close failure');process.exitCode=1;});\n" + modified[1];
  return actual(executable, modified, options);
 });
 const owner = await launchOwnedBrowser(browser);
 try {
  await expect(owner.close()).rejects.toThrow("fixture close failure");
  expect(owner.isExited()).toBe(true); await absent(startupChild().directory);
 } finally { await owner.kill(); }
}, 10000);

test.skipIf(process.platform === "win32")("a browser that never finishes closing is retired after the close deadline", async () => {
 vi.mocked(spawn).mockClear();
 const actual = vi.mocked(spawn).getMockImplementation()!;
 vi.mocked(spawn).mockImplementationOnce((executable, args, options) => {
  const modified = [...args!];
  // Playwright's graceful close never resolves; real Chrome, groups and pipes stay in effect.
  modified[1] = modified[1]!.replace("server=s;", "server=s;s.close=()=>new Promise(()=>{});");
  return actual(executable, modified, options);
 });
 const owner = await launchOwnedBrowser(browser);
 const started = Date.now();
 try {
  await owner.close();
  expect(Date.now() - started).toBeLessThan(10000);
  expect(owner.isExited()).toBe(true); await absent(startupChild().directory);
 } finally { await owner.kill(); }
}, 20000);

test.skipIf(process.platform !== "darwin")("setup success renders readiness and joins the startup owner; failed runtime startup can Stop", async () => {
 vi.mocked(spawn).mockClear();
 await checkOwnedBrowser(browser, new AbortController().signal);
 await absent(startupChild().directory);
 const f = await fixture("reject");
 const runtime = new WebRuntime({ startupTimeoutMs: 5000 }, undefined, f.executable);
 try {
  await expect(runtime.render("https://example.invalid/")).rejects.toThrow("browser owner closed during startup");
  await absent(startupChild().directory);
  await runtime.stop(); expect(runtime.hasLiveProcess()).toBe(false);
 } finally { await runtime.stop(); await rm(f.root, { recursive: true, force: true }); }
}, 30000);

test.skipIf(process.platform === "win32")("ordinary executable rejection and pre-aborted setup leave no busy startup or scratch", async () => {
 vi.mocked(spawn).mockClear();
 await expect(launchOwnedBrowser("/usr/bin/false", undefined, 3000)).rejects.toThrow("browser owner closed during startup");
 await absent(startupChild().directory);
 const before = vi.mocked(spawn).mock.calls.length, controller = new AbortController(), reason = new Error("cancelled before startup");
 controller.abort(reason);
 await expect(checkOwnedBrowser(browser, controller.signal)).rejects.toBe(reason);
 expect(vi.mocked(spawn).mock.calls).toHaveLength(before);
});

test.skipIf(process.platform === "win32").each(["recovery", "proxy", "scratch"] as const)("Stop joins pending %s without starting a browser", async phase => {
 const entered = Promise.withResolvers<void>();
 const release = Promise.withResolvers<void>();
 const runtime = new WebRuntime({}, undefined, process.execPath);
 const caller = new AbortController();
 const reason = new Error("fixture caller cancelled");
 const spawnMock = vi.mocked(spawn);
 const spawnImpl = spawnMock.getMockImplementation()!;
 spawnMock.mockClear().mockImplementation(() => { throw new Error("unexpected browser spawn"); });
 const start = PublicConnectProxy.prototype.start;
 const proxyStart = vi.spyOn(PublicConnectProxy.prototype, "start");
 let directory: string | undefined;
 if (phase === "recovery") {
  (runtime as unknown as { failureCleanup: Promise<void> }).failureCleanup = release.promise;
  entered.resolve();
 } else if (phase === "proxy") {
  proxyStart.mockImplementation(async function(this: PublicConnectProxy) {
   const url = await start.call(this);
   entered.resolve();
   await release.promise;
   return url;
  });
 } else {
  const makeScratch = vi.mocked(mkdtemp).getMockImplementation()!;
  vi.mocked(mkdtemp).mockImplementationOnce(async prefix => {
   directory = await makeScratch(prefix);
   entered.resolve();
   await release.promise;
   return directory;
  });
 }
 const read = runtime.render("https://example.invalid/", caller.signal);
 void read.catch(() => undefined);
 try {
  await entered.promise;
  caller.abort(reason);
  const stopping = runtime.stop();
  const settled = vi.fn();
  void stopping.then(settled, settled);
  await expect(read).rejects.toBe(reason);
  await setImmediate();
  expect(settled).not.toHaveBeenCalled();
  release.resolve();
  await expect(stopping).resolves.toBeUndefined();
  expect(spawnMock).not.toHaveBeenCalled();
  expect(proxyStart).toHaveBeenCalledTimes(phase === "recovery" ? 0 : 1);
  if (directory) await expect(access(directory)).rejects.toMatchObject({ code: "ENOENT" });
  expect(runtime.hasLiveProcess()).toBe(false);
 } finally {
  release.resolve();
  await Promise.allSettled([read, runtime.stop()]);
  spawnMock.mockImplementation(spawnImpl);
  proxyStart.mockRestore();
  vi.mocked(mkdtemp).mockReset();
 }
});

test("Stop reports recovery failure even when a waiting read clears its promise", async () => {
 const runtime = new WebRuntime({}, undefined, process.execPath);
 const recovery = Promise.withResolvers<void>();
 (runtime as unknown as { failureCleanup: Promise<void> }).failureCleanup = recovery.promise;
 const failure = new Error("fixture recovery failed");
 const read = runtime.render("https://example.invalid/");
 const stopping = runtime.stop();
 const results = Promise.allSettled([read, stopping]);
 recovery.reject(failure);
 const rejected = { status: "rejected", reason: failure };
 expect(await results).toEqual([rejected, rejected]);
 expect(runtime.hasLiveProcess()).toBe(false);
 await expect(runtime.stop()).resolves.toBeUndefined();
});

import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { checkOwnedBrowser, launchOwnedBrowser, WebRuntime, type OwnedBrowserServer } from "../src/web-runtime.js";

vi.mock("node:child_process", async original => ({ ...await original<typeof import("node:child_process")>(), spawn: vi.fn() }));
vi.mock("node:fs", async original => ({ ...await original<typeof import("node:fs")>(), existsSync: () => true }));
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const hostPlatform = process.platform;
const calls: { args: readonly string[]; child: Helper; options: unknown }[] = [];
const owners: OwnedBrowserServer[] = [];
const roots: string[] = [];
const oldLocalAppData = process.env.LOCALAPPDATA;
let parent: string;
const receipt = '{"op":"settled","activeProcesses":0,"exitCode":null}\n';
const diagnostic = (code: "RUN_START" | "RUN_SETTLEMENT") => JSON.stringify({ version: 1, ok: false, error: { code, message: "Owned native operation diagnostic." } }) + "\n";
class Helper extends EventEmitter {
 pid = 1234;
 stdout = new PassThrough(); stderr = new PassThrough(); control = ""; closed = false;
 stdin = new Writable({ write: (chunk, _encoding, done) => { this.control += chunk.toString(); done(); } });
 kill = vi.fn(() => { this.close(); return true; });
 close(code = 0) { if (this.closed) return; this.closed = true; this.stdout.end(); this.stderr.end(); this.stdin.destroy(); this.emit("close", code, null); }
 settle() { this.stderr.write(receipt); this.close(); }
 request() { return JSON.parse(this.control.split("\n")[0]!); }
}
beforeEach(async () => {
 Object.defineProperty(process, "platform", { value: "win32", configurable: true }); calls.length = 0;
 parent = await realpath(await mkdtemp(join(tmpdir(), "pi-browser-native-test-"))); roots.push(parent); process.env.LOCALAPPDATA = parent;
 vi.mocked(spawn).mockImplementation((_exe, args, options) => {
  const child = new Helper();
  if (args?.[0] === "--private-scratch") void (async () => { const path = join(parent, "pi-grasp-scratch-" + randomUUID()); await mkdir(path, { mode: 0o700 }); child.stdout.write(JSON.stringify({ version: 1, ok: true, path }) + "\n"); child.close(); })();
  else calls.push({ args: args as string[], child, options });
  return child as unknown as ReturnType<typeof spawn>;
 });
});
afterEach(async () => {
 vi.mocked(spawn).mockImplementation((_exe, args, options) => { const child = new Helper(); calls.push({ args: args as string[], child, options }); queueMicrotask(() => child.settle()); return child as unknown as ReturnType<typeof spawn>; });
 for (const { child } of calls) if (!child.closed) child.settle();
 await Promise.all(owners.splice(0).map(owner => owner.kill()));
 Object.defineProperty(process, "platform", platform);
 if (oldLocalAppData === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = oldLocalAppData;
 await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); vi.restoreAllMocks();
});
test("Stop joins native scratch creation and skips the browser Job", async () => {
 const scratch = join(parent, "pi-grasp-scratch-" + randomUUID());
 await mkdir(scratch, { mode: 0o700 });
 const entered = Promise.withResolvers<void>();
 const child = new Helper();
 vi.mocked(spawn).mockClear().mockImplementation((_exe, args) => {
  expect(args).toEqual(["--private-scratch"]);
  entered.resolve();
  return child as unknown as ReturnType<typeof spawn>;
 });
 const finishScratch = () => {
  if (child.closed) return;
  child.stdout.write(JSON.stringify({ version: 1, ok: true, path: scratch }) + "\n");
  child.close();
 };
 const runtime = new WebRuntime({}, undefined, "/fixture/browser", "/fixture/helper");
 const read = runtime.render("https://example.invalid/");
 void read.catch(() => undefined);
 try {
  await entered.promise;
  const stopping = runtime.stop();
  finishScratch();
  await Promise.all([
   expect(read).rejects.toThrow("web renderer stopped during launch"),
   expect(stopping).resolves.toBeUndefined(),
  ]);
  expect(vi.mocked(spawn).mock.calls.map(([, args]) => args)).toEqual([["--private-scratch"]]);
  await expect(access(scratch)).rejects.toMatchObject({ code: "ENOENT" });
  expect(runtime.hasLiveProcess()).toBe(false);
 } finally {
  finishScratch();
  await Promise.allSettled([read, runtime.stop()]);
 }
});

async function launch() {
 const pending = launchOwnedBrowser("/fixture/browser", "/fixture/helper");
 await vi.waitFor(() => expect(calls).toHaveLength(1));
 calls[0]!.child.stdout.write('{"wsEndpoint":"ws://localhost:4321/private-id"}\n');
 const owner = await pending; owners.push(owner); return owner;
}
test("Windows browser runs supported launchServer in one privately native-owned Node, not taskkill", async () => {
 const owner = await launch(), run = calls[0]!;
 expect(run.args).toEqual(["--run"]); expect(run.options).toMatchObject({ env: { SYSTEMROOT: process.env.SYSTEMROOT ?? "" } });
 const request = run.child.request();
 expect(request.executable).toBe(process.execPath); expect(request.args[0]).toBe("-e");
 expect(request.args[1]).toContain("chromium.launchServer(config)");
 expect(request.jobId).toMatch(/^[a-f0-9-]{36}$/);
 expect(JSON.parse(Buffer.from(request.input, "base64").toString())).toMatchObject({ executablePath: "/fixture/browser", headless: true, host: "127.0.0.1" });
 expect(owner.wsEndpoint()).toBe("ws://localhost:4321/private-id");
 let stopped = false; const stop = owner.close().then(() => { stopped = true; });
 expect(run.child.control).toContain('{"op":"cancel"}\n');
 run.child.stderr.write(receipt); await new Promise(resolve => setTimeout(resolve, 30));
 expect(stopped).toBe(false); expect(owner.isExited()).toBe(false);
 const scratch = request.cwd;
 expect(request.env.TEMP).toBe(scratch); expect(request.env.TMP).toBe(scratch);
 await expect(access(scratch)).resolves.toBeUndefined();
 run.child.close(); await stop; expect(owner.isExited()).toBe(true); await expect(access(scratch)).rejects.toThrow();
});
test("owner close without authority retains custody through exact-job retries", async () => {
 const owner = await launch(), run = calls[0]!; run.child.close();
 await vi.waitFor(() => expect(calls).toHaveLength(2));
 expect(calls[1]!.args).toEqual(["--join-job"]); expect(calls[1]!.child.request()).toEqual({ jobId: run.child.request().jobId });
 calls[1]!.child.close(); expect(owner.isExited()).toBe(false);
 await vi.waitFor(() => expect(calls).toHaveLength(3));
 expect(owner.isExited()).toBe(false); calls[2]!.child.settle();
 await owner.waitForExit(); expect(owner.isExited()).toBe(true);
});
test("Windows setup cancellation during startup retains exact Job and pipe custody", async () => {
 const controller = new AbortController(), reason = new Error("cancel native startup");
 let settled = false;
 const pending = launchOwnedBrowser("/fixture/browser", "/fixture/helper", 15000, controller.signal);
 const result = pending.catch(error => { settled = true; return error; });
 await vi.waitFor(() => expect(calls).toHaveLength(1));
 const run = calls[0]!, scratch = run.child.request().cwd;
 controller.abort(reason);
 expect(run.child.control).toContain('"cancel"');
 run.child.stderr.write(receipt);
 await new Promise(resolve => setTimeout(resolve, 30));
 expect(settled).toBe(false); await expect(access(scratch)).resolves.toBeUndefined();
 run.child.close();
 expect(await result).toBe(reason); await expect(access(scratch)).rejects.toThrow();
});
test("Windows launch rejection joins the startup helper pipes and native empty Job receipt", async () => {
 let settled = false;
 const pending = launchOwnedBrowser("/fixture/browser", "/fixture/helper");
 const result = pending.catch(error => { settled = true; return error; });
 await vi.waitFor(() => expect(calls).toHaveLength(1));
 const run = calls[0]!, scratch = run.child.request().cwd;
 run.child.stderr.write(receipt);
 await new Promise(resolve => setTimeout(resolve, 30)); expect(settled).toBe(false);
 run.child.close(); expect(String(await result)).toContain("closed during startup");
 await expect(access(scratch)).rejects.toThrow();
});
test.each(["before-and-after", "after-only", "terminal-settlement"] as const)("strict %s diagnostics preserve genuine zero until browser startup pipes join", async sequence => {
 let finished = false;
 const result = launchOwnedBrowser("/fixture/browser", "/fixture/helper").then(() => { finished = true; throw new Error("unexpected browser startup"); }, error => { finished = true; return error; });
 await vi.waitFor(() => expect(calls).toHaveLength(1));
 const run = calls[0]!, scratch = run.child.request().cwd, code = sequence === "terminal-settlement" ? "RUN_SETTLEMENT" : "RUN_START";
 if (sequence !== "after-only") run.child.stderr.write(diagnostic(code));
 run.child.stderr.write(receipt + diagnostic(code));
 await new Promise(resolve => setTimeout(resolve, 30));
 expect(finished).toBe(false); expect(calls).toHaveLength(1); await expect(access(scratch)).resolves.toBeUndefined();
 run.child.close(1);
 expect(String(await result)).toContain(code); expect(calls).toHaveLength(1); await expect(access(scratch)).rejects.toThrow();
});
test.each(["stdin", "stdout", "endpoint"] as const)("browser %s failure retains zero authority but rejects only after pipes and scratch cleanup", async kind => {
 let finished = false;
 const result = launchOwnedBrowser("/fixture/browser", "/fixture/helper").then(() => { finished = true; throw new Error("unexpected browser startup"); }, error => { finished = true; return error; });
 await vi.waitFor(() => expect(calls).toHaveLength(1));
 const run = calls[0]!, scratch = run.child.request().cwd;
 if (kind === "endpoint") run.child.stdout.write('{"wsEndpoint":"https://localhost:4321/private-id"}\n');
 else run.child[kind].emit("error", new Error("fixture " + kind + " error"));
 run.child.stderr.write(receipt);
 await new Promise(resolve => setTimeout(resolve, 30));
 expect(finished).toBe(false); await expect(access(scratch)).resolves.toBeUndefined();
 run.child.close(); expect(String(await result)).toContain(kind); expect(calls).toHaveLength(1); await expect(access(scratch)).rejects.toThrow();
});
test.each([receipt, "invalid\n", JSON.stringify({ op: "stderr", data: Buffer.from("late child data").toString("base64") }) + "\n"])("malformed protocol after zero still requires exact browser Job cleanup: %s", async trailer => {
 const result = launchOwnedBrowser("/fixture/browser", "/fixture/helper").catch(error => error);
 await vi.waitFor(() => expect(calls).toHaveLength(1));
 const run = calls[0]!, scratch = run.child.request().cwd;
 run.child.stderr.write(receipt + trailer); run.child.close();
 await vi.waitFor(() => expect(calls).toHaveLength(2));
 expect(calls[1]!.args).toEqual(["--join-job"]); expect(calls[1]!.child.request()).toEqual({ jobId: run.child.request().jobId });
 await expect(access(scratch)).resolves.toBeUndefined(); calls[1]!.child.settle();
 expect(String(await result)).toContain("frame"); await expect(access(scratch)).rejects.toThrow();
});
test.each([0, 1])("prezero browser settlement diagnostic remains pending and target exit %s is observed after cleanup", async code => {
 const pending = launchOwnedBrowser("/fixture/browser", "/fixture/helper");
 await vi.waitFor(() => expect(calls).toHaveLength(1));
 const run = calls[0]!, scratch = run.child.request().cwd;
 run.child.stderr.write(diagnostic("RUN_SETTLEMENT")); expect(run.child.control).not.toContain('"cancel"');
 run.child.stdout.write('{"wsEndpoint":"ws://localhost:4321/private-id"}\n');
 const owner = await pending; owners.push(owner);
 const closing = owner.close(); void closing.catch(() => {});
 run.child.stderr.write(JSON.stringify({ op: "settled", activeProcesses: 0, exitCode: code }) + "\n");
 await expect(access(scratch)).resolves.toBeUndefined(); run.child.close(code);
 if (code === 0) await expect(closing).resolves.toBeUndefined();
 else await expect(closing).rejects.toThrow("RUN_SETTLEMENT");
 expect(calls).toHaveLength(1); expect(owner.isExited()).toBe(true); await expect(access(scratch)).rejects.toThrow();
});
test("an active browser operation error stays visible on close without discarding its zero receipt", async () => {
 const owner = await launch(), run = calls[0]!, scratch = run.child.request().cwd;
 run.child.stderr.write(receipt + diagnostic("RUN_START"));
 let finished = false;
 const closing = owner.close().finally(() => { finished = true; }); void closing.catch(() => {});
 await new Promise(resolve => setTimeout(resolve, 30)); expect(finished).toBe(false); await expect(access(scratch)).resolves.toBeUndefined();
 run.child.close(1); await expect(closing).rejects.toThrow("RUN_START");
 expect(calls).toHaveLength(1); expect(owner.isExited()).toBe(true); await expect(access(scratch)).rejects.toThrow();
});
test.skipIf(hostPlatform !== "win32")("actual supplied Windows browser readiness joins native owner pipes and removes private scratch", async () => {
 const browser = process.env.PI_GRASP_TEST_BROWSER, helper = process.env.PI_GRASP_NATIVE_OWNER_HELPER_PATH;
 if (!browser || !helper || !oldLocalAppData) throw new Error("Native browser contact requires PI_GRASP_TEST_BROWSER, PI_GRASP_NATIVE_OWNER_HELPER_PATH and the actual LOCALAPPDATA.");
 await access(browser); await access(helper); process.env.LOCALAPPDATA = oldLocalAppData;
 const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
 const children: ReturnType<typeof spawn>[] = [], creations: string[] = [], frames: string[] = [], startup: Buffer[] = [];
 vi.mocked(spawn).mockImplementation((executable, args, options) => {
  const child = actual.spawn(executable, args, options); children.push(child);
  if (args?.[0] === "--private-scratch") child.stdout?.on("data", (chunk: Buffer) => creations.push(chunk.toString()));
  if (args?.[0] === "--run") {
   child.stderr?.on("data", (chunk: Buffer) => frames.push(chunk.toString()));
   child.stdout?.on("data", (chunk: Buffer) => startup.push(chunk));
  }
  return child;
 });
 try { await checkOwnedBrowser(browser, AbortSignal.timeout(30000), helper); }
 catch (error) {
  const bytes = Buffer.concat(startup), text = bytes.toString("utf8"); let endpoint: Record<string, unknown> = {};
  try { const row = JSON.parse(text), url = new URL(row.wsEndpoint); endpoint = { keys: Object.keys(row), canonical: text === JSON.stringify({ wsEndpoint: row.wsEndpoint }) + "\n", scheme: url.protocol, hostname: url.hostname, port: url.port, credentials: !!(url.username || url.password), query: !!url.search, hash: !!url.hash }; } catch {}
  throw new Error(`Native browser readiness failed: ${error instanceof Error ? error.message : "unknown error"}; startup metadata ${JSON.stringify({ bytes: bytes.length, tailHex: bytes.subarray(-2).toString("hex"), ...endpoint })}`, { cause: error });
 }
 expect(children.length).toBeGreaterThanOrEqual(2);
 expect(children.every(child => child.exitCode !== null && child.stdout?.destroyed && child.stderr?.destroyed)).toBe(true);
 expect(frames.join("")).toContain('"op":"settled","activeProcesses":0');
 const scratch = JSON.parse(creations.join("")).path as string; await expect(access(scratch)).rejects.toThrow();
}, 45000);
test.each(["https://localhost:12/a", "ws://public.example:12/a", "ws://localhost:12/a?secret=x"])("rejects non-private or invalid startup endpoint %s without releasing the Job", async endpoint => {
 const pending = launchOwnedBrowser("/fixture/browser", "/fixture/helper"); const rejected = expect(pending).rejects.toThrow("endpoint");
 await vi.waitFor(() => expect(calls).toHaveLength(1)); calls[0]!.child.stdout.write(JSON.stringify({ wsEndpoint: endpoint }) + "\n");
 expect(calls[0]!.child.control).toContain('"cancel"'); calls[0]!.child.close();
 await vi.waitFor(() => expect(calls).toHaveLength(2)); calls[1]!.child.settle(); await rejected;
});

import { execFileSync } from "node:child_process";
import { chromium } from "playwright";
import { expect, test, vi } from "vitest";
import { inspectWebRenderer, launchOwnedBrowser, stopBrowserOwner } from "../src/web-runtime.js";
const browser = process.env.PI_GRASP_TEST_BROWSER ?? inspectWebRenderer().chromiumExecutable;
function rows() {
 return execFileSync("/bin/ps", ["-axo", "pid=,pgid=,lstart=,command="], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } }).split("\n").flatMap(line => {
  const m = /^\s*(\d+)\s+(\d+)\s+(.{24})\s+(.*)$/.exec(line);
  return m ? [{ pid: Number(m[1]), group: Number(m[2]), birth: m[3], command: m[4]! }] : [];
 });
}
test.skipIf(process.platform !== "darwin")("actual current Chromium includes escaped crashpad owners; startup launcher loss retains custody until exact handlers, groups and pipes settle", async () => {
 const owner = await launchOwnedBrowser(browser), child = owner.process()!;
 const client = await chromium.connect(owner.wsEndpoint());
 const page = await client.newPage(); await page.setContent("<script>document.title='owner rendered'</script>"); expect(await page.title()).toBe("owner rendered");
 const argument = (JSON.parse(child.spawnargs[3]!).args as string[]).find(arg => arg.startsWith("--breakpad-dump-location="))!;
 expect(argument).toBeDefined(); const directory = argument.slice("--breakpad-dump-location=".length);
 const nativeKill = process.kill.bind(process);
 let unknown = true;
 const probe = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
  if (pid === -child.pid! && signal === 0 && unknown) throw Object.assign(new Error("unknown group custody"), { code: "EPERM" });
  return nativeKill(pid, signal);
 });
 const witnessed = rows().filter(row => row.command.includes(" --database=" + directory + " "));
 try {
  expect(witnessed).toHaveLength(2); expect(witnessed.every(row => row.group !== child.pid)).toBe(true);
  // Crashpad processes outside the PGID are real, not inferred from the group.
  console.log(JSON.stringify({ browserOwnershipContact: { browser, leader: child.pid, escaped: witnessed.map(({ pid, group, birth }) => ({ pid, group, birth })) } }));
  child.kill("SIGKILL"); await new Promise<void>(resolve => child.once("exit", () => resolve()));
  await new Promise(resolve => setTimeout(resolve, 100)); expect(owner.isExited()).toBe(false);
  unknown = false; await owner.kill(); expect(owner.isExited()).toBe(true);
  expect(() => nativeKill(-child.pid!, 0)).toThrowError(expect.objectContaining({ code: "ESRCH" }));
  expect(rows().filter(row => row.command.includes(" --database=" + directory + " "))).toEqual([]);
  for (const row of witnessed) expect(() => nativeKill(row.pid, 0)).toThrowError(expect.objectContaining({ code: "ESRCH" }));
 } finally { unknown = false; probe.mockRestore(); await stopBrowserOwner(owner, 3000, 5000); }
}, 15000);

test.skipIf(process.platform === "win32")("actual Chromium graceful owner closure joins group and all supported child stdio", async () => {
 const owner = await launchOwnedBrowser(browser), child = owner.process()!;
 let closed = false; child.once("close", () => { closed = true; });
 try { await stopBrowserOwner(owner, 3000, 5000); expect(closed).toBe(true); expect(owner.isExited()).toBe(true);
  expect(() => process.kill(-child.pid!, 0)).toThrowError(expect.objectContaining({ code: "ESRCH" }));
 } finally { await owner.kill(); }
}, 15000);

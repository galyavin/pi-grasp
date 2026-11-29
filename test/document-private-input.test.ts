import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile, stat, truncate, symlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import ts from "typescript";
import { afterEach, expect, test } from "vitest";
import { DocumentWorker, MAX_RETAINED_PDF_BYTES } from "../src/document-worker.js";
import { runtimePaths } from "../src/runtime-paths.js";
const python = process.env.PI_GRASP_TEST_PYTHON ?? (existsSync(runtimePaths().python) ? runtimePaths().python : "/usr/bin/python3");
const roots: string[] = [], workers: DocumentWorker[] = [];
afterEach(async () => { await Promise.all(workers.splice(0).map(worker => worker.stop())); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function waitFile(path: string) { const deadline = Date.now() + 5000; while (!existsSync(path)) { if (Date.now() > deadline) throw new Error("fixture did not publish " + path); await delay(10); } return JSON.parse(await readFile(path, "utf8")); }
async function absent(group: number) { for (let n = 0; n < 500; n++) { try { process.kill(-group, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return; throw error; } await delay(10); } throw new Error("fixture group remained live"); }
async function fixture() {
 const root = await mkdtemp(join(tmpdir(), "pi-private-input-test-")); roots.push(root);
 await mkdir(join(root, "python")); await mkdir(join(root, "core"));
 await writeFile(join(root, "python/requirements.txt"), "fixture-only");
 await writeFile(join(root, "package.json"), JSON.stringify({ type: "module", dependencies: { playwright: "1.62.1" } }));
 for (const name of ["document-worker", "document-layout", "runtime-paths", "windows-owner", "native-locks"]) {
  const source = await readFile(resolve("src", name + ".ts"), "utf8");
  await writeFile(join(root, "core", name + ".js"), ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText);
 }
 const source = join(root, "store.pdf"), ready = join(root, "ready.json"), gate = join(root, "gate"), outcome = join(root, "outcome.json");
 await writeFile(source, "%PDF-intended-original-bytes");
 const code = `import os,sys,time,json,pathlib
p=sys.argv[sys.argv.index('--file')+1]
def publish(path, value):
    temporary = path + '.tmp'
    pathlib.Path(temporary).write_text(json.dumps(value))
    os.replace(temporary, path)
publish(${JSON.stringify(ready)}, {'pid':os.getpid(),'group':os.getpgrp(),'input':p})
while not pathlib.Path(${JSON.stringify(gate)}).exists():time.sleep(.01)
text=pathlib.Path(p).read_text()
publish(${JSON.stringify(outcome)}, {'text':text})
`;
 await writeFile(join(root, "python/document_worker.py"), code);
 await writeFile(join(root, "python/document_layout.py"), code);
 return { root, source, ready, gate, outcome };
}
test.skipIf(process.platform === "win32").each(["file", "layout"] as const)("Node SIGKILL then store reclamation cannot break an already launched delayed-open %s worker", async operation => {
 const f = await fixture();
 const script = join(f.root, "parent.mjs");
 await writeFile(script, `import{DocumentWorker}from'./core/document-worker.js';const w=new DocumentWorker({pythonExecutable:${JSON.stringify(python)},workerPath:${JSON.stringify(join(f.root, "python/document_worker.py"))},layout:{pythonExecutable:${JSON.stringify(python)},artifactsPath:${JSON.stringify(f.root)},profile:'fixed'}});await w.${operation}(${JSON.stringify(f.source)},${operation === "file" ? "{operation:'inventory'}" : "1"});`);
 let parent: ChildProcess | undefined, owned: { pid: number; group: number; input: string } | undefined;
 try {
  parent = spawn(process.execPath, [script], { stdio: ["ignore", "ignore", "pipe"] }); parent.stderr?.resume();
  owned = await waitFile(f.ready);
  expect(owned.input).not.toBe(f.source); expect((await stat(dirname(owned.input))).mode & 0o777).toBe(0o700); expect((await stat(owned.input)).mode & 0o777).toBe(0o600);
  const exit = once(parent, "exit"); parent.kill("SIGKILL"); await exit;
  // Actual detached Python remains alive; kernel parent custody is now gone.
  expect(() => process.kill(owned!.pid, 0)).not.toThrow();
  await rm(f.source); await writeFile(f.source, "%PDF-different-replacement");
  await writeFile(f.gate, "read now");
  expect(await waitFile(f.outcome)).toEqual({ text: "%PDF-intended-original-bytes" });
  await absent(owned.group);
  expect(await readFile(owned.input, "utf8")).toBe("%PDF-intended-original-bytes"); // Parent-death residue retained, not silently recovered.
 } finally {
  if (parent && parent.exitCode === null && parent.signalCode === null) { const exit = once(parent, "exit"); parent.kill("SIGKILL"); await exit; }
  if (owned) { try { process.kill(-owned.group, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; } await absent(owned.group); await rm(dirname(owned.input), { recursive: true, force: true }); }
 }
}, 10000);

test.skipIf(process.platform === "win32").each(["success", "decode", "cancel", "stop"] as const)("private FILE copy retires only after descendant/pipe settlement on %s", async mode => {
 const f = await fixture();
 const path = join(f.root, "python/document_worker.py");
 const code = await readFile(path, "utf8");
 await writeFile(path, code + "\nimport subprocess\nsubprocess.Popen([sys.executable,'-c','import time;time.sleep(30)'],stdin=subprocess.DEVNULL)\nprint(" + JSON.stringify(mode === "decode" ? "invalid output" : JSON.stringify({ total_pages: 1, warnings: [] })) + ")\n");
 const owner = new DocumentWorker({ pythonExecutable: python, workerPath: path, timeoutMs: 4000 }); workers.push(owner);
 const controller = new AbortController(), operation = owner.file(f.source, { operation: "inventory" }, controller.signal);
 void operation.catch(() => {});
 const owned = await waitFile(f.ready);
 expect(existsSync(owned.input)).toBe(true);
 if (mode === "cancel") controller.abort(new Error("cancelled fixture"));
 if (mode === "stop") await owner.stop();
 if (mode === "success" || mode === "decode") await writeFile(f.gate, "read now");
 if (mode === "success") await expect(operation).resolves.toMatchObject({ total_pages: 1 });
 else await expect(operation).rejects.toThrow(mode === "decode" ? "invalid document worker output" : mode === "stop" ? "stopped" : "cancelled fixture");
 await absent(owned.group); expect(existsSync(owned.input)).toBe(false); expect(existsSync(dirname(owned.input))).toBe(false);
 expect(await readFile(f.source, "utf8")).toBe("%PDF-intended-original-bytes"); expect(owner.hasActiveEffect()).toBe(false);
}, 10000);

test.skipIf(process.platform === "win32")("retained copies preserve 128MB admission and reject links before executing", async () => {
 const f = await fixture(), owner = new DocumentWorker({ pythonExecutable: python, workerPath: join(f.root, "python/document_worker.py") }); workers.push(owner);
 await truncate(f.source, MAX_RETAINED_PDF_BYTES + 1);
 await expect(owner.file(f.source, { operation: "inventory" })).rejects.toThrow("admission");
 const link = join(f.root, "link.pdf"); await symlink(f.source, link);
 await expect(owner.file(link, { operation: "inventory" })).rejects.toThrow();
 expect(existsSync(f.ready)).toBe(false); expect(owner.hasActiveEffect()).toBe(false);
});

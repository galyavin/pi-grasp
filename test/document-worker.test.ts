import { testNativeOwner } from "./runtime-fixture.js";
import { runtimePaths } from "../src/runtime-paths.js";
import { mkdtemp, readFile, rm, writeFile, access } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DocumentWorker, MAX_PDF_BYTES } from "../src/document-worker.js";

const runtimePython = process.env.PI_GRASP_TEST_PYTHON ?? runtimePaths().python;
const fallbackPython = process.platform === "win32" ? "python.exe" : "/usr/bin/python3";
const python = process.env.PI_GRASP_TEST_PYTHON ?? (existsSync(runtimePython) ? runtimePython : fallbackPython);
const tempDirectories = new Set<string>();

async function fakeWorker(source: string): Promise<string> {
	const directory = await mkdtemp(resolve(tmpdir(), "document-worker-test-"));
	tempDirectories.add(directory);
	const path = resolve(directory, "worker.py");
	await writeFile(path, "# -*- coding: utf-8 -*-\n" + source);
	return path;
}

function configured(workerPath: string, extra: Record<string, number> = {}): DocumentWorker {
	return new DocumentWorker({ ...testNativeOwner, pythonExecutable: python, workerPath, ...extra });
}

function minimalResult(text = "ok"): string {
	return `import json,sys\nsys.stdin.buffer.read()\nprint(json.dumps({"pages":[{"page":1,"text":${JSON.stringify(text)},"method":"text"}],"total_pages":1,"warnings":[]}))\n`;
}

afterEach(async () => {
	await Promise.all([...tempDirectories].map((path) => rm(path, { recursive: true, force: true })));
	tempDirectories.clear();
});

describe("DocumentWorker process boundaries", () => {
	it("enforces input and requested-page limits before spawning", async () => {
		const worker = configured("does-not-exist.py");
		await expect(worker.extract(new Uint8Array(MAX_PDF_BYTES + 1))).rejects.toThrow("byte limit");
		await expect(worker.extract(new Uint8Array(), { pages: Array.from({ length: 21 }, (_, index) => index + 1) })).rejects.toThrow("at most 20");
		await expect(worker.extract(new Uint8Array(), { pages: [1, 1] })).rejects.toThrow("duplicate");
		await worker.stop();
	});

	it("uses UTF-16 offsets and caps final output characters", async () => {
		const path = await fakeWorker(minimalResult("😀".repeat(600_000)));
		const worker = configured(path, { maxStdoutBytes: 10_000_000 });
		const result = await worker.extract(new Uint8Array([1]));
		expect(result.text.length).toBe(1_000_000);
		expect(result.pages).toEqual([{ page: 1, start: 0, end: 1_000_000, method: "text" }]);
		expect(result.warnings.join(" ")).toContain("truncated");
		await worker.stop();
	});

	it("kills the process group at deadline and waits for process close", async () => {
		const directory = await mkdtemp(resolve(tmpdir(), "document-worker-witness-"));
		tempDirectories.add(directory);
		const marker = resolve(directory, "descendant-survived");
		const path = await fakeWorker(`import subprocess,sys,time\nsubprocess.Popen([sys.executable,"-c",${JSON.stringify(`import time,pathlib;time.sleep(0.4);pathlib.Path(${JSON.stringify(marker)}).write_text('leaked')`)}])\nsys.stdin.buffer.read()\ntime.sleep(10)\n`);
		const worker = configured(path, { timeoutMs: 50 });
		await expect(worker.extract(new Uint8Array([1]))).rejects.toThrow("deadline");
		await new Promise((resolvePromise) => setTimeout(resolvePromise, 550));
		await expect(access(marker)).rejects.toThrow();
		await worker.stop();
	});

	it.skipIf(process.platform === "win32")("settles exact groups after successful leader/pipes close, including unknown permission", async () => {
		const path = await fakeWorker(`import subprocess,sys,os,json\nsubprocess.Popen([sys.executable,'-c','import time;time.sleep(10)'],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)\nsys.stdin.buffer.read()\nprint(json.dumps({'pages':[{'page':1,'text':str(os.getpgrp()),'method':'text'}],'total_pages':1,'warnings':[]}))\n`);
		const worker = configured(path);
		const nativeKill = process.kill.bind(process);
		let group: number | undefined, unknown = true, settled = false;
		const probe = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
			if (pid < 0 && signal === 0) { group = pid; if (unknown) throw Object.assign(new Error("unknown permission"), { code: "EPERM" }); }
			return nativeKill(pid, signal);
		});
		const operation = worker.extract(new Uint8Array()).finally(() => { settled = true; });
		try {
			await vi.waitFor(() => expect(group).toBeDefined());
			await new Promise(resolve => setTimeout(resolve, 75));
			expect(settled).toBe(false); expect(worker.hasActiveEffect()).toBe(true);
			unknown = false;
			const result = await operation;
			expect(Number(result.text)).toBe(-group!);
			expect(() => nativeKill(group!, 0)).toThrowError(expect.objectContaining({ code: "ESRCH" }));
		} finally { unknown = false; probe.mockRestore(); await worker.stop(); await Promise.allSettled([operation]); }
	});

	it.skipIf(process.platform === "win32")("successful parent exit retires inherited descendant pipes promptly, then validates drained output", async () => {
		const path = await fakeWorker(`import subprocess,sys,json,os\nsys.stdin.buffer.read()\np=subprocess.Popen([sys.executable,'-c','import time;time.sleep(30)'],stdin=subprocess.DEVNULL)\nprint(json.dumps({'pages':[{'page':1,'text':str(os.getpgrp())+':'+str(p.pid),'method':'text'}],'total_pages':1,'warnings':[]}))\n`);
		const worker = configured(path, { timeoutMs: 4000 });
		const started = Date.now();
		try {
			const result = await worker.extract(new Uint8Array());
			expect(Date.now() - started).toBeLessThan(2000);
			const [group, descendant] = result.text.split(":").map(Number);
			expect(() => process.kill(-group!, 0)).toThrowError(expect.objectContaining({ code: "ESRCH" }));
			expect(() => process.kill(descendant!, 0)).toThrowError(expect.objectContaining({ code: "ESRCH" }));
			expect(worker.hasActiveEffect()).toBe(false);
		} finally { await worker.stop(); }
	});

	it("kills on caller cancellation and stop", async () => {
		const path = await fakeWorker("import sys,time\nsys.stdin.buffer.read()\ntime.sleep(10)\n");
		const worker = configured(path);
		const owner = new AbortController();
		const cancelled = worker.extract(new Uint8Array([1]), { signal: owner.signal });
		owner.abort(new Error("caller cancelled"));
		await expect(cancelled).rejects.toThrow("caller cancelled");

		const stopping = worker.extract(new Uint8Array([1]));
		await worker.stop();
		await expect(stopping).rejects.toThrow("stopped");
		await expect(worker.extract(new Uint8Array([1]))).rejects.toThrow("stopped");
	});

	it("rejects bounded stdout and stderr", async () => {
		const stdoutPath = await fakeWorker("import sys\nsys.stdin.buffer.read()\nsys.stdout.write('x'*10000)\n");
		const stdoutWorker = configured(stdoutPath, { maxStdoutBytes: 100 });
		await expect(stdoutWorker.extract(new Uint8Array([1]))).rejects.toThrow("stdout exceeded");
		await stdoutWorker.stop();

		const stderrPath = await fakeWorker("import sys\nsys.stdin.buffer.read()\nsys.stderr.write('x'*10000)\n");
		const stderrWorker = configured(stderrPath, { maxStderrBytes: 100 });
		await expect(stderrWorker.extract(new Uint8Array([1]))).rejects.toThrow("stderr exceeded");
		await stderrWorker.stop();
	});

	it("bounds global concurrency and rejects excess admission", async () => {
		const path = await fakeWorker("import sys,time\nsys.stdin.buffer.read()\ntime.sleep(10)\n");
		const workers = Array.from({ length: 11 }, () => configured(path));
		const operations = workers.map((worker) => worker.extract(new Uint8Array([1])));
		await expect(operations[10]).rejects.toThrow("queue is full");
		await Promise.all(workers.map((worker) => worker.stop()));
		await Promise.allSettled(operations);
	});

	it("cancels queued work independently and admits the next job when a running worker exits", async () => {
		const slowPath = await fakeWorker("import sys,time\nsys.stdin.buffer.read()\ntime.sleep(10)\n");
		const slow = configured(slowPath);
		const ready = configured(await fakeWorker(minimalResult("queued result")));
		const runningAbort = new AbortController();
		const queuedAbort = new AbortController();
		const running = Promise.allSettled([
			slow.extract(new Uint8Array([1]), { signal: runningAbort.signal }),
			slow.extract(new Uint8Array([2])),
		]);
		try {
			const cancelled = ready.extract(new Uint8Array([3]), { signal: queuedAbort.signal });
			const next = ready.extract(new Uint8Array([4]));
			queuedAbort.abort(new Error("cancel queued"));
			await expect(cancelled).rejects.toThrow("cancel queued");
			runningAbort.abort(new Error("release running slot"));
			await expect(next).resolves.toMatchObject({ text: "queued result" });
		} finally {
			await Promise.all([slow.stop(), ready.stop()]);
			await running;
		}
	});
});

describe.skipIf(!existsSync(runtimePython))("DocumentWorker real optional runtime", () => {
	it("extracts a native text PDF with page offsets", async () => {
		const worker = new DocumentWorker({ ...testNativeOwner, pythonExecutable: runtimePython });
		const body = await readFile(resolve("test/fixtures/documents/native.pdf"));
		const result = await worker.extract(body);
		expect(result.text).toContain("Native PDF signal 31415");
		expect(result.pages[0]?.method).toBe("text");
		expect(result.text.slice(result.pages[0]?.start, result.pages[0]?.end)).toContain("31415");
		expect(result.total_pages).toBe(1);
		await worker.stop();
	});

	it("OCRs an image-only PDF using only bundled local models", async () => {
		const worker = new DocumentWorker({ ...testNativeOwner, pythonExecutable: runtimePython, timeoutMs: 60_000 });
		try {
			const body = await readFile(resolve("test/fixtures/documents/scanned.pdf"));
			const result = await worker.extract(body);
			expect(result.pages[0]?.method).toBe("ocr");
			expect(result.text).toMatch(/SCANNED OCR SIGNAL 4827/i);
		} finally { await worker.stop(); }
	}, 65_000);

	it("reports invalid PDFs explicitly", async () => {
		const worker = new DocumentWorker({ ...testNativeOwner, pythonExecutable: runtimePython });
		await expect(worker.extract(new TextEncoder().encode("not a pdf"))).rejects.toThrow("invalid PDF");
		await worker.stop();
	});
});

describe.skipIf(!existsSync(runtimePython))("Retained file operations on the real runtime", () => {
	it("renders an image-only page without OCR and keeps OCR a separate captured revision", async () => {
		const worker = new DocumentWorker({ ...testNativeOwner, pythonExecutable: runtimePython });
		try {
			const path = resolve("test/fixtures/documents/scanned.pdf");
			const native = await worker.file(path, { operation: "text", page: 1 });
			expect(native.text).toBe(""); expect(native.method).toBe("text");
			const rendered = await worker.file(path, { operation: "render", page: 1 });
			expect(rendered.image?.data).toBeTruthy(); expect(rendered.text).toBeUndefined();
			const ocr = await worker.file(path, { operation: "ocr", page: 1 });
			expect(ocr.text).toMatch(/SCANNED OCR SIGNAL 4827/i); expect(ocr.method).toBe("ocr"); expect(ocr.revision).not.toBe(native.revision);
		} finally { await worker.stop(); }
	}, 65000);
});
describe.skipIf(!existsSync(runtimePython))("Large native-page delivery", () => {
	it("reaches the tail beyond the old million-character cap with the same revision", async () => {
		const directory = await mkdtemp(resolve(tmpdir(), "pi-large-page-")); tempDirectories.add(directory);
		const line = "A".repeat(200);
		const body = `BT /F1 8 Tf 10 99000 Td (${line}) Tj\n` + `0 -12 Td (${line}) Tj\n`.repeat(5200) + "0 -12 Td (END_RETAINED_PAGE) Tj ET";
		const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 1500 100000] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", `<< /Length ${Buffer.byteLength(body)} >>\nstream\n${body}\nendstream`];
		let pdf = "%PDF-1.7\n"; const offsets: number[] = [];
		for (const [i, object] of objects.entries()) { offsets.push(Buffer.byteLength(pdf)); pdf += `${i + 1} 0 obj\n${object}\nendobj\n`; }
		const xref = Buffer.byteLength(pdf);
		pdf += `xref\n0 6\n0000000000 65535 f \n` + offsets.map(n => String(n).padStart(10, "0") + " 00000 n \n").join("") + `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
		const path = resolve(directory, "large.pdf"); await writeFile(path, pdf);
		const worker = new DocumentWorker({ ...testNativeOwner, pythonExecutable: runtimePython });
		try {
			const first = await worker.file(path, { operation: "text", page: 1 });
			expect(first.next_offset).toBe(100000); expect(first.total_chars).toBeGreaterThan(1000000);
			const tail = await worker.file(path, { operation: "text", page: 1, offset: 1000000 });
			expect(tail.text).toContain("END_RETAINED_PAGE"); expect(tail.revision).toBe(first.revision); expect(tail.next_offset).toBeUndefined();
		} finally { await worker.stop(); }
	}, 15000);
});

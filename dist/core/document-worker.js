import { spawn } from "node:child_process";
import { existsSync, constants } from "node:fs";
import { lstat, mkdtemp, open, realpath, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, isAbsolute, relative, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { textPrefix, validateLayout } from "./document-layout.js";
import { prepareBundledJobs } from "./windows-owner.js";
import { packageRoot, runtimePaths } from "./runtime-paths.js";
export const MAX_PDF_BYTES = 20_000_000;
export const MAX_RETAINED_PDF_BYTES = 128_000_000;
const MAX_REQUESTED_PAGES = 20;
const MAX_OUTPUT_CHARS = 1_000_000;
const MAX_STDOUT_BYTES = 12_000_000; // Text plus bounded PNGs encoded as base64.
export const MAX_PDF_IMAGE_PAGES = 3;
export const MAX_PDF_IMAGE_BYTES = 3_000_000;
const MAX_STDERR_BYTES = 65_536;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_CONCURRENCY = 2;
const MAX_QUEUED = 8;
let activeJobs = 0;
const queuedJobs = [];
function dispatch() {
    while (activeJobs < MAX_CONCURRENCY && queuedJobs.length > 0) {
        const job = queuedJobs.shift();
        job.signal.removeEventListener("abort", job.aborted);
        if (job.signal.aborted) {
            job.reject(abortError(job.signal.reason));
            continue;
        }
        activeJobs += 1;
        void job.run().then(job.resolve, job.reject).finally(() => {
            activeJobs -= 1;
            dispatch();
        });
    }
}
function admitted(run, signal) {
    if (signal.aborted)
        return Promise.reject(abortError(signal.reason));
    if (queuedJobs.length >= MAX_QUEUED)
        return Promise.reject(new Error("document worker is busy; admission queue is full"));
    return new Promise((resolvePromise, rejectPromise) => {
        const job = {
            run,
            resolve: resolvePromise,
            reject: rejectPromise,
            signal,
            aborted: () => {
                const index = queuedJobs.indexOf(job);
                if (index >= 0)
                    queuedJobs.splice(index, 1);
                rejectPromise(abortError(signal.reason));
            },
        };
        queuedJobs.push(job);
        signal.addEventListener("abort", job.aborted, { once: true });
        dispatch();
    });
}
function abortError(reason) {
    if (reason instanceof Error)
        return reason;
    return new Error(reason === undefined ? "document extraction was cancelled" : String(reason));
}
function checkedPages(pages) {
    if (pages === undefined)
        return undefined;
    if (pages.length === 0)
        throw new Error("at least one PDF page must be requested");
    if (pages.length > MAX_REQUESTED_PAGES) {
        throw new Error(`at most ${MAX_REQUESTED_PAGES} PDF pages may be requested`);
    }
    const unique = new Set();
    for (const page of pages) {
        if (!Number.isSafeInteger(page) || page < 1 || page > 1_000) {
            throw new Error("PDF page numbers must be integers from 1 to 1000");
        }
        if (unique.has(page))
            throw new Error(`duplicate PDF page requested: ${page}`);
        unique.add(page);
    }
    return [...unique].sort((left, right) => left - right);
}
export class DocumentWorker {
    config;
    layoutConfig;
    layoutProfile;
    operations = new Set();
    lifetime = new AbortController();
    constructor(config = {}) {
        if (config.nativeOwnerHelperPath !== undefined && !isAbsolute(config.nativeOwnerHelperPath))
            throw new Error("nativeOwnerHelperPath must be absolute");
        if (process.platform === "win32" && !config.nativeOwnerHelperPath)
            throw new Error("Windows document workers require an explicit absolute nativeOwnerHelperPath");
        this.layoutConfig = config.layout && { ...config.layout };
        if (this.layoutConfig) {
            const l = this.layoutConfig;
            if (!isAbsolute(l.pythonExecutable) || !isAbsolute(l.artifactsPath) || !l.profile || l.profile.length > 500)
                throw new Error("layout requires absolute interpreter/models paths and a declared model/runtime profile");
            this.layoutProfile = createHash("sha256").update(JSON.stringify({ profile: l.profile, format: "docling-2.126.0-native-accurate-cpu2-local-context-v2" })).digest("hex");
        }
        this.config = {
            nativeOwnerHelperPath: config.nativeOwnerHelperPath,
            pythonExecutable: config.pythonExecutable ?? runtimePaths().python,
            workerPath: config.workerPath ?? join(packageRoot(), "python", "document_worker.py"),
            timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
            maxStdoutBytes: config.maxStdoutBytes ?? MAX_STDOUT_BYTES,
            maxStderrBytes: config.maxStderrBytes ?? MAX_STDERR_BYTES,
        };
        if (![this.config.timeoutMs, this.config.maxStdoutBytes, this.config.maxStderrBytes].every(n => Number.isSafeInteger(n) && n > 0) || this.config.timeoutMs > 120_000 || this.config.maxStdoutBytes > MAX_STDOUT_BYTES || this.config.maxStderrBytes > MAX_STDERR_BYTES)
            throw new Error("invalid document worker stream/deadline bounds");
    }
    extract(body, options = {}) {
        if (this.lifetime.signal.aborted)
            return Promise.reject(new Error("document worker is stopped"));
        if (body.byteLength > MAX_PDF_BYTES) {
            return Promise.reject(new Error(`PDF exceeds ${MAX_PDF_BYTES} byte limit`));
        }
        let pages;
        try {
            pages = checkedPages(options.pages);
            if (options.forceOcr && !pages?.length)
                throw new Error("Forced OCR requires explicit PDF pages");
            if (options.includeImages && (!pages || pages.length > MAX_PDF_IMAGE_PAGES))
                throw new Error("PDF images require 1–3 explicit pages");
        }
        catch (error) {
            return Promise.reject(error);
        }
        return this.admit(options.signal, async (signal) => {
            const result = await this.runProcess(body, pages, signal, options.includeImages, options.forceOcr);
            if (options.forceOcr && (result.pages.length !== pages.length || result.pages.some((page) => !pages.includes(page.page) || page.method !== "ocr")))
                throw new Error("Forced OCR returned missing pages or non-OCR text");
            if (result.images?.some((image) => !options.includeImages || !pages?.includes(image.page)))
                throw new Error("unexpected PDF image page");
            if (options.includeImages) {
                const covered = [...(result.images ?? []).map((image) => image.page), ...(result.image_omissions ?? []).map((image) => image.page)];
                if (covered.length !== pages.length || new Set(covered).size !== covered.length || covered.some((page) => !pages.includes(page)))
                    throw new Error("missing or duplicate PDF image outcome");
            }
            return result;
        });
    }
    hasActiveEffect() { return this.operations.size > 0; }
    layout(path, page, signal) {
        if (this.lifetime.signal.aborted)
            return Promise.reject(new Error("document worker is stopped"));
        if (!this.layoutConfig || !this.layoutProfile)
            return Promise.reject(new Error("offline layout runtime is not configured"));
        if (!Number.isSafeInteger(page) || page < 1 || page > 10000)
            return Promise.reject(new Error("invalid structure PDF page"));
        const l = this.layoutConfig, profile = this.layoutProfile;
        if (!existsSync(l.pythonExecutable) || !existsSync(l.artifactsPath))
            return Promise.reject(new Error("offline layout interpreter/prefetched models are unavailable; setup is explicit"));
        return this.admit(signal, async (combined) => {
            const workerPath = join(packageRoot(), "python", "document_layout.py");
            const input = await privateRetainedInput(path, workerPath, l.pythonExecutable, this.config.nativeOwnerHelperPath, this.config.timeoutMs, combined);
            try {
                if (combined.aborted)
                    throw abortError(combined.reason);
                return await this.launch(l.pythonExecutable, ["-E", "-s", "-B", workerPath, "--file", input.path, "--page", String(page), "--models", l.artifactsPath, "--profile", profile], {
                    PATH: dirname(l.pythonExecutable), HOME: input.directory, USERPROFILE: input.directory, TMP: input.directory, TEMP: input.directory, TMPDIR: input.directory, PYTHONNOUSERSITE: "1", PYTHONDONTWRITEBYTECODE: "1", PYTHONUNBUFFERED: "1", HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", HF_HOME: l.artifactsPath, OMP_NUM_THREADS: "2", LANG: "C.UTF-8", LC_ALL: "C.UTF-8", SYSTEMROOT: process.env.SYSTEMROOT ?? "",
                }, new Uint8Array(), combined, value => { const result = value; validateLayout(result, page, profile); return result; }, input.directory);
            }
            finally {
                await rm(input.directory, { recursive: true, force: true });
            }
        });
    }
    /** Only the retained-source owner supplies this file; no agent-supplied paths. */
    file(path, request, signal) {
        if (this.lifetime.signal.aborted)
            return Promise.reject(new Error("document worker is stopped"));
        if (request.page !== undefined && (!Number.isSafeInteger(request.page) || request.page < 1 || request.page > 10_000))
            throw new Error("invalid retained PDF page");
        if (request.offset !== undefined && (!Number.isSafeInteger(request.offset) || request.offset < 0))
            throw new Error("invalid retained PDF offset");
        if (request.region && (request.operation !== "render" || request.region.page !== request.page || request.region.unit !== "pdf_canvas_top_left" || request.region.bbox.length !== 4 || !request.region.bbox.every(Number.isFinite) || request.region.bbox[0] < 0 || request.region.bbox[1] < 0 || request.region.bbox[0] >= request.region.bbox[2] || request.region.bbox[1] >= request.region.bbox[3]))
            throw new Error("invalid PDF region");
        return this.admit(signal, async (combined) => {
            if (!existsSync(this.config.pythonExecutable))
                throw new Error("PDF runtime is unavailable at the configured interpreter; run npm run install:documents in the installed package");
            const input = await privateRetainedInput(path, this.config.workerPath, this.config.pythonExecutable, this.config.nativeOwnerHelperPath, this.config.timeoutMs, combined);
            try {
                if (combined.aborted)
                    throw abortError(combined.reason);
                const args = ["-E", "-s", "-B", this.config.workerPath, "--file", input.path, "--operation", request.operation];
                if (request.page !== undefined)
                    args.push("--page", String(request.page));
                if (request.offset !== undefined)
                    args.push("--offset", String(request.offset));
                if (request.region)
                    args.push("--region", JSON.stringify(request.region));
                return await this.launch(this.config.pythonExecutable, args, { PATH: dirname(this.config.pythonExecutable), PYTHONNOUSERSITE: "1", PYTHONDONTWRITEBYTECODE: "1", PYTHONUNBUFFERED: "1", LANG: "C.UTF-8", LC_ALL: "C.UTF-8", SYSTEMROOT: process.env.SYSTEMROOT ?? "" }, new Uint8Array(), combined, value => { const result = retainedResult(value); if (JSON.stringify(result.image?.region) !== JSON.stringify(request.region))
                    throw new Error("render returned mismatched region"); return result; });
            }
            finally {
                await rm(input.directory, { recursive: true, force: true });
            }
        });
    }
    admit(signal, run) {
        const combined = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
        const operation = admitted(() => run(combined), combined);
        this.operations.add(operation);
        void operation.finally(() => this.operations.delete(operation)).catch(() => undefined);
        return operation;
    }
    async stop() {
        this.lifetime.abort(new Error("document worker stopped"));
        await Promise.allSettled([...this.operations]);
    }
    async runProcess(body, pages, signal, includeImages = false, forceOcr = false) {
        if (!existsSync(this.config.pythonExecutable))
            throw new Error("PDF runtime is unavailable at the configured interpreter; run npm run install:documents in the installed package");
        const args = ["-E", "-s", "-B", this.config.workerPath];
        if (pages)
            args.push("--pages", pages.join(","));
        if (includeImages)
            args.push("--include-images");
        if (forceOcr)
            args.push("--force-ocr");
        // Finite PDFs above the native decoded-input bound use source-only private
        // storage, never a selected/user path or an environment snapshot.
        const input = process.platform === "win32" && body.byteLength > 1048576
            ? await privatePdfInput(body, this.config.workerPath, this.config.pythonExecutable, this.config.nativeOwnerHelperPath, this.config.timeoutMs, signal) : undefined;
        if (input)
            args.push("--private-input", input.path, "--private-input-size", String(input.size), "--private-input-sha256", input.sha256);
        try {
            if (signal.aborted)
                throw abortError(signal.reason); // Known prelaunch absence.
            return await this.launch(this.config.pythonExecutable, args, {
                PATH: dirname(this.config.pythonExecutable),
                PYTHONNOUSERSITE: "1",
                PYTHONDONTWRITEBYTECODE: "1",
                PYTHONUNBUFFERED: "1",
                LANG: "C.UTF-8",
                LC_ALL: "C.UTF-8",
                SYSTEMROOT: process.env.SYSTEMROOT ?? "",
            }, input ? new Uint8Array() : body, signal, undefined, input?.directory);
        }
        finally {
            if (input)
                await rm(input.directory, { recursive: true, force: true });
        }
    }
    async launch(executable, args, env, body, signal, decode = toPdfDocument, cwd) {
        if (process.platform === "win32") {
            if (!this.config.nativeOwnerHelperPath || !existsSync(this.config.nativeOwnerHelperPath))
                throw new Error("native owner helper is unavailable at the explicit nativeOwnerHelperPath");
            const output = await runNativeOwnedWorker(this.config.nativeOwnerHelperPath, { executable, args, cwd: cwd ?? dirname(this.config.workerPath), env, input: body }, this.config, signal);
            try {
                return decode(JSON.parse(output.toString("utf8")));
            }
            catch (error) {
                throw new Error(`invalid document worker output: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        const child = spawn(executable, args, { stdio: ["pipe", "pipe", "pipe"], detached: true, env, cwd });
        return this.collect(child, body, signal, decode);
    }
    collect(child, body, signal, decode = toPdfDocument) {
        return new Promise((resolvePromise, rejectPromise) => {
            const stdout = [];
            const stderr = [];
            let stdoutBytes = 0;
            let stderrBytes = 0;
            let failure;
            let killing = false;
            let killWitness = Promise.resolve();
            const killTree = () => {
                if (killing || child.pid === undefined)
                    return;
                killing = true;
                {
                    // Capture the owned detached group once. Leader/pipes closing is
                    // not settlement, and EPERM is not evidence of absence.
                    const group = -child.pid;
                    killWitness = new Promise((resolveWitness) => {
                        const observe = () => {
                            try {
                                process.kill(group, 0);
                            }
                            catch (error) {
                                if (error.code === "ESRCH") {
                                    resolveWitness();
                                    return;
                                }
                                setTimeout(observe, 25);
                                return;
                            }
                            try {
                                process.kill(group, "SIGKILL");
                            }
                            catch { /* Only an absence probe can settle ownership. */ }
                            setTimeout(observe, 25);
                        };
                        observe();
                    });
                }
            };
            const aborted = () => {
                failure = abortError(signal.reason);
                killTree();
            };
            const timeout = setTimeout(() => {
                failure = new Error(`document extraction exceeded ${this.config.timeoutMs}ms deadline`);
                killTree();
            }, this.config.timeoutMs);
            signal.addEventListener("abort", aborted, { once: true });
            child.stdout.on("data", (chunk) => {
                stdoutBytes += chunk.length;
                if (stdoutBytes > this.config.maxStdoutBytes) {
                    failure = new Error("document worker stdout exceeded its byte limit");
                    killTree();
                }
                else
                    stdout.push(chunk);
            });
            child.stderr.on("data", (chunk) => {
                stderrBytes += chunk.length;
                if (stderrBytes > this.config.maxStderrBytes) {
                    failure = new Error("document worker stderr exceeded its byte limit");
                    killTree();
                }
                else
                    stderr.push(chunk);
            });
            child.stdin.on("error", (error) => {
                // A parser may reject and close stdin before all bytes are written; its
                // explicit stderr/exit status is more useful than the resulting EPIPE.
                if (error.code !== "EPIPE")
                    failure = error;
            });
            child.once("error", (error) => { failure = error; });
            // Exit, unlike close, is not held hostage by inherited descendant pipes.
            // Start retirement immediately, but decode only after close drains them.
            child.once("exit", killTree);
            child.once("close", (code, closeSignal) => {
                killTree();
                void killWitness.then(() => {
                    clearTimeout(timeout);
                    signal.removeEventListener("abort", aborted);
                    if (failure) {
                        rejectPromise(failure);
                        return;
                    }
                    if (code !== 0) {
                        const detail = Buffer.concat(stderr).toString("utf8").trim();
                        rejectPromise(new Error(detail || `document worker exited ${code ?? closeSignal}`));
                        return;
                    }
                    try {
                        resolvePromise(decode(JSON.parse(Buffer.concat(stdout).toString("utf8"))));
                    }
                    catch (error) {
                        rejectPromise(new Error(`invalid document worker output: ${error instanceof Error ? error.message : String(error)}`));
                    }
                });
            });
            if (signal.aborted)
                aborted();
            else
                child.stdin.end(body);
        });
    }
}
function retainedResult(value) {
    const v = value;
    if (!v || !Number.isSafeInteger(v.total_pages) || v.total_pages < 1 || v.total_pages > 10_000 || !Array.isArray(v.warnings) || v.warnings.length > 100 || v.warnings.some(w => typeof w !== "string" || w.length > 1000))
        throw new Error("invalid retained PDF result");
    if (v.text !== undefined && (typeof v.text !== "string" || v.text.length > 1_000_000 || !Number.isSafeInteger(v.start) || !Number.isSafeInteger(v.end) || !Number.isSafeInteger(v.total_chars) || v.start < 0 || v.end !== v.start + v.text.length || v.end > v.total_chars || !/^[a-f0-9]{64}$/.test(v.revision ?? "") || !["text", "ocr"].includes(v.method ?? "")))
        throw new Error("invalid retained text fragment");
    if (v.next_offset !== undefined && (v.next_offset !== v.end || v.end === v.start || v.next_offset >= v.total_chars))
        throw new Error("invalid retained text continuation");
    if (v.image)
        validatePng(v.image, MAX_PDF_IMAGE_BYTES);
    if (v.outline && (!Array.isArray(v.outline) || v.outline.length > 1000 || v.outline.some(e => typeof e.title !== "string" || e.title.length > 500 || !Number.isSafeInteger(e.page) || e.page < 1 || e.page > v.total_pages || !Number.isSafeInteger(e.level))))
        throw new Error("invalid retained outline");
    return v;
}
function validatePng(image, remaining) {
    if (image.mimeType !== "image/png" || typeof image.data !== "string" || image.data.length > 4_000_000 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(image.data))
        throw new Error("invalid PNG data");
    const bytes = Buffer.from(image.data, "base64");
    if (bytes.length > remaining || bytes.length < 33 || bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" || bytes.toString("ascii", 12, 16) !== "IHDR")
        throw new Error("invalid or oversized PNG");
    if (bytes.readUInt32BE(16) !== image.width || bytes.readUInt32BE(20) !== image.height || image.width < 1 || image.height < 1 || image.width > 20_000 || image.height > 20_000 || image.width * image.height > 8_000_000)
        throw new Error("invalid PNG dimensions");
    return bytes.length;
}
function toPdfDocument(value) {
    if (!value || typeof value !== "object")
        throw new Error("expected an object");
    const candidate = value;
    if (!Number.isSafeInteger(candidate.total_pages) || (candidate.total_pages ?? 0) < 0 || (candidate.total_pages ?? 0) > 1_000) {
        throw new Error("invalid total_pages");
    }
    if (!Array.isArray(candidate.pages) || candidate.pages.length > MAX_REQUESTED_PAGES || !Array.isArray(candidate.warnings) || !candidate.warnings.every((item) => typeof item === "string")) {
        throw new Error("invalid page or warning list");
    }
    let text = "";
    let truncated = false;
    const pages = [];
    const seen = new Set();
    for (const item of candidate.pages) {
        if (!item || !Number.isSafeInteger(item.page) || item.page < 1 || item.page > candidate.total_pages || seen.has(item.page) || typeof item.text !== "string" || (item.method !== "text" && item.method !== "ocr")) {
            throw new Error("invalid page result");
        }
        seen.add(item.page);
        if (text && text.length < MAX_OUTPUT_CHARS)
            text += "\n\n".slice(0, MAX_OUTPUT_CHARS - text.length);
        const start = text.length;
        const content = textPrefix(item.text, MAX_OUTPUT_CHARS - text.length);
        text += content;
        if (content.length !== item.text.length)
            truncated = true;
        pages.push({ page: item.page, start, end: text.length, method: item.method });
    }
    const warnings = [...candidate.warnings];
    let imageBytes = 0;
    if (candidate.images !== undefined) {
        if (!Array.isArray(candidate.images) || candidate.images.length > MAX_PDF_IMAGE_PAGES)
            throw new Error("invalid PDF images");
        for (const image of candidate.images) {
            if (!image || !seen.has(image.page))
                throw new Error("invalid PNG data");
            imageBytes += validatePng(image, MAX_PDF_IMAGE_BYTES - imageBytes);
        }
    }
    if (candidate.image_omissions !== undefined && (!Array.isArray(candidate.image_omissions) || candidate.image_omissions.length > MAX_PDF_IMAGE_PAGES || candidate.image_omissions.some((item) => !item || !seen.has(item.page) || !["image_byte_limit", "page_render_failed"].includes(item.reason))))
        throw new Error("invalid image omissions");
    if (truncated && !warnings.some((item) => item.includes("truncated"))) {
        warnings.push(`output truncated at ${MAX_OUTPUT_CHARS} UTF-16 characters`);
    }
    return {
        text,
        pages,
        total_pages: candidate.total_pages,
        omitted_pages: Math.max(0, candidate.total_pages - pages.length),
        warnings,
        ...(candidate.images ? { images: candidate.images } : {}),
        ...(candidate.image_omissions ? { image_omissions: candidate.image_omissions } : {}),
    };
}
/** Retained FILE/LAYOUT launches cannot depend on store path lifetime after
 * parent death. Capture while the caller still owns store custody, streaming
 * into a private non-executable copy (not a mutable hardlink). At most the two
 * admitted operations copy concurrently. The source copy is bounded <=128MB;
 * layout also places disposable home/temp state under this joined lifetime.
 * Parent-death residue has no janitor and supplies no software authority.
 */
async function privateRetainedInput(source, workerPath, executable, helper, timeoutMs, signal) {
    if (signal.aborted)
        throw abortError(signal.reason);
    const input = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let directory;
    try {
        const before = await input.stat({ bigint: true });
        const named = await lstat(source, { bigint: true });
        if (!before.isFile() || named.isSymbolicLink() || named.dev !== before.dev || named.ino !== before.ino || before.size > BigInt(MAX_RETAINED_PDF_BYTES))
            throw new Error("invalid retained PDF admission");
        if (process.platform === "win32") {
            if (!helper)
                throw new Error("Windows retained input requires nativeOwnerHelperPath");
            directory = await protectedNativeScratch(helper, workerPath, executable, timeoutMs, signal);
        }
        else {
            const parent = await realpath(tmpdir());
            const immutable = [await realpath(packageRoot())];
            for (const path of [workerPath, executable, process.execPath])
                immutable.push(dirname(await realpath(path)));
            for (const root of immutable) {
                const rel = relative(root, parent);
                if (!rel || rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel))
                    throw new Error("private retained input must be outside package/source/executable paths");
            }
            directory = await mkdtemp(join(parent, "pi-document-input-"));
            const info = await lstat(directory);
            if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o777) !== 0o700 || info.uid !== process.getuid?.())
                throw new Error("unsafe private retained input directory");
        }
        const path = join(directory, "input.pdf");
        const output = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
        try {
            const buffer = Buffer.alloc(65536);
            let copied = 0;
            for (;;) {
                if (signal.aborted)
                    throw abortError(signal.reason);
                const { bytesRead } = await input.read(buffer);
                if (!bytesRead)
                    break;
                copied += bytesRead;
                if (copied > MAX_RETAINED_PDF_BYTES)
                    throw new Error("retained PDF exceeds byte admission");
                for (let offset = 0; offset < bytesRead;) {
                    const { bytesWritten } = await output.write(buffer, offset, bytesRead - offset);
                    if (!bytesWritten)
                        throw new Error("private retained input copy did not advance");
                    offset += bytesWritten;
                }
            }
            const after = await input.stat({ bigint: true }), current = await lstat(source, { bigint: true });
            if (BigInt(copied) !== before.size || after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs || current.isSymbolicLink() || current.dev !== before.dev || current.ino !== before.ino)
                throw new Error("retained PDF changed during private capture");
            const privateInfo = await output.stat();
            if (!privateInfo.isFile() || privateInfo.nlink !== 1 || privateInfo.size !== copied)
                throw new Error("invalid private retained input copy");
        }
        finally {
            await output.close();
        }
        return { directory, path };
    }
    catch (error) {
        if (directory)
            await rm(directory, { recursive: true, force: true });
        throw error;
    }
    finally {
        await input.close();
    }
}
/** Resolve physical temp placement before creating anything. Only source bytes
 * enter this directory; its lifetime is the actual launch/empty-Job boundary. */
async function privatePdfInput(body, workerPath, executable, helper, timeoutMs, signal) {
    const bytes = Buffer.from(body);
    const directory = await protectedNativeScratch(helper, workerPath, executable, timeoutMs, signal);
    try {
        if (signal.aborted)
            throw abortError(signal.reason);
        const dirInfo = await lstat(directory);
        const path = join(directory, "input.pdf");
        const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
        try {
            await file.writeFile(bytes);
            const opened = await file.stat(), named = await lstat(path), currentDir = await lstat(directory);
            if (!opened.isFile() || named.isSymbolicLink() || named.dev !== opened.dev || named.ino !== opened.ino || opened.size !== bytes.length || opened.nlink !== 1 || currentDir.dev !== dirInfo.dev || currentDir.ino !== dirInfo.ino || (process.platform !== "win32" && ((opened.mode & 0o777) !== 0o600 || opened.uid !== dirInfo.uid)))
                throw new Error("unsafe private PDF input file");
        }
        finally {
            await file.close();
        }
        return { directory, path, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    }
    catch (error) {
        await rm(directory, { recursive: true, force: true });
        throw error;
    }
}
/** One finite native creation call, not a worker Job. Only an exact successful
 * receipt and joined pipes confer directory custody. Unknown creation leaves
 * native scratch retained; never derive a deletion target from a bad frame. */
export async function protectedNativeScratch(helper, workerPath, executable, timeoutMs, signal) {
    if (signal.aborted)
        throw abortError(signal.reason);
    if (!isAbsolute(helper) || !existsSync(helper))
        throw new Error("native owner helper is unavailable at the explicit nativeOwnerHelperPath");
    const local = process.env.LOCALAPPDATA;
    if (!local || !isAbsolute(local))
        throw new Error("canonical per-user LOCALAPPDATA is required for native scratch");
    const parent = await realpath(local);
    const parentInfo = await lstat(local);
    if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink() || dirname(parent) === parent)
        throw new Error("unsafe native scratch parent");
    const immutable = [await realpath(packageRoot())];
    for (const path of [workerPath, executable, helper, process.execPath]) {
        try {
            immutable.push(dirname(await realpath(path)));
        }
        catch (error) {
            if (error.code !== "ENOENT")
                throw error;
            else
                immutable.push(dirname(path));
        }
    }
    for (const root of immutable) {
        const rel = relative(root, parent);
        if (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel))
            throw new Error("native scratch must be outside package/source/executable paths");
    }
    if (signal.aborted)
        throw abortError(signal.reason);
    const outcome = await new Promise((resolve, reject) => {
        let child;
        try {
            child = spawn(helper, ["--private-scratch"], { shell: false, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: { SYSTEMROOT: process.env.SYSTEMROOT ?? "" } });
        }
        catch (error) {
            reject(error);
            return;
        } // No process: known absent.
        const chunks = [];
        let bytes = 0, stderrBytes = 0, invalidOutput = false, failure;
        const fail = (error) => { failure ??= error; child.kill(); };
        const aborted = () => fail(abortError(signal.reason));
        const timeout = setTimeout(() => fail(new Error("native scratch creator exceeded deadline")), timeoutMs);
        signal.addEventListener("abort", aborted, { once: true });
        child.stdout.on("data", (chunk) => { bytes += chunk.length; if (bytes > MAX_NATIVE_FRAME_BYTES) {
            invalidOutput = true;
            fail(new Error("native scratch frame exceeded byte limit"));
        }
        else
            chunks.push(chunk); });
        child.stderr.on("data", (chunk) => { stderrBytes += chunk.length; if (stderrBytes > MAX_STDERR_BYTES)
            fail(new Error("native scratch stderr exceeded byte limit")); });
        const pipeFailure = (error) => { invalidOutput = true; fail(error); };
        child.stdout.on("error", pipeFailure);
        child.stderr.on("error", pipeFailure);
        child.stdin.on("error", pipeFailure);
        child.once("error", error => { failure ??= error; });
        child.once("close", (code, closeSignal) => { clearTimeout(timeout); signal.removeEventListener("abort", aborted); resolve({ output: Buffer.concat(chunks), code, closeSignal, invalidOutput, failure }); });
        child.stdin.end(); // API has no input, no source or environment snapshot.
        if (signal.aborted)
            aborted();
    });
    let directory;
    try {
        const text = outcome.output.toString("utf8");
        if (outcome.code !== 0 || outcome.closeSignal || outcome.invalidOutput || !Buffer.from(text).equals(outcome.output) || text.includes("\r") || !/^\{[^\n]*\}\n?$/.test(text))
            throw new Error();
        const frame = uniqueJsonObject(text);
        if (!frame || Object.keys(frame).sort().join(",") !== "ok,path,version" || frame.version !== 1 || frame.ok !== true || typeof frame.path !== "string")
            throw new Error();
        directory = frame.path;
        if (!isAbsolute(directory) || dirname(directory) !== parent || !/^pi-grasp-scratch-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(directory.slice(parent.length + 1)))
            throw new Error();
        const info = await lstat(directory);
        if (!info.isDirectory() || info.isSymbolicLink() || await realpath(directory) !== directory || (await readdir(directory)).length !== 0)
            throw new Error();
    }
    catch {
        throw new Error("native scratch creation unconfirmed; possible empty native scratch retained (no unowned path removed)");
    }
    if (outcome.failure || signal.aborted) {
        await rm(directory, { recursive: true, force: true });
        throw outcome.failure ?? abortError(signal.reason);
    }
    return directory;
}
// Reject duplicate JSON keys, including nested error fields. Native framing is
// intentionally narrower than JSON.parse's last-key-wins interpretation.
function uniqueJsonObject(text) {
    const value = JSON.parse(text);
    const tokens = text.match(/"(?:\\.|[^"\\])*"|[{}:\[\],]/g) ?? [];
    const objects = [];
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token === "{")
            objects.push(new Set());
        else if (token === "}")
            objects.pop();
        else if (token?.startsWith('"') && tokens[i + 1] === ":") {
            const key = JSON.parse(token), keys = objects.at(-1);
            if (keys.has(key))
                throw new Error("duplicate native frame key");
            keys.add(key);
        }
    }
    return value;
}
function safeNativeError(frame) {
    if (Object.keys(frame).sort().join(",") !== "error,ok,version" || frame.version !== 1 || frame.ok !== false || !frame.error || typeof frame.error !== "object" || Array.isArray(frame.error))
        return false;
    const error = frame.error;
    return Object.keys(error).sort().join(",") === "code,message" && ["INVALID_REQUEST", "RUN_START", "RUN_SETTLEMENT"].includes(error.code) && typeof error.message === "string" && error.message.length > 0 && error.message.length <= 1024;
}
const MAX_NATIVE_FRAME_BYTES = 65_536;
const NATIVE_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
/** Only helper stderr is authority. Child stdout (even receipt-shaped output) is data.
 * Missing/invalid receipts keep custody and admission until an exact-job join succeeds.
 * This is a protocol implementation, not native Windows qualification.
 */
export function runNativeOwnedWorker(helper, launch, bounds, signal) {
    if (!isAbsolute(helper))
        throw new Error("nativeOwnerHelperPath must be absolute");
    if (!isAbsolute(launch.executable) || !isAbsolute(launch.cwd))
        throw new Error("native-owned worker executable and cwd must be absolute");
    if (launch.input.byteLength > 1048576)
        throw new Error("native owner decoded input exceeds its byte bound");
    const jobId = randomUUID();
    // Finite child input needs EOF at launch; control EOF is cancellation.
    // Bound the private frame independently of child output and helper receipts.
    const request = JSON.stringify({ executable: launch.executable, args: launch.args, cwd: launch.cwd, env: launch.env, jobId, input: Buffer.from(launch.input).toString("base64") }) + "\n";
    if (Buffer.byteLength(request) > 2 * 1048576)
        throw new Error("native owner launch exceeds its byte bound");
    const jobs = prepareBundledJobs(helper, jobId);
    return new Promise((resolve, reject) => {
        let failure;
        let pendingObservation;
        let cancelled = false, closed = false;
        let forceClose;
        const fail = (error) => { failure ??= error; };
        const stdout = [], stderr = [];
        let stdoutBytes = 0, stderrBytes = 0;
        let child;
        try {
            // Credentials belong in the private launch pipe, never helper argv or ambient env.
            child = spawn(helper, ["--run"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
                env: { SYSTEMROOT: process.env.SYSTEMROOT ?? "" } });
        }
        catch (error) {
            void (async () => { await jobs?.settle(); reject(error); })().catch(reject);
            return;
        }
        const cancel = () => {
            if (cancelled || closed)
                return;
            cancelled = true;
            if (!child.stdin.destroyed)
                child.stdin.end('{"op":"cancel"}\n');
            // A wedged helper is not a settlement witness either. Closing its owned
            // handle triggers kill-on-close; exact-job join still supplies proof.
            forceClose = setTimeout(() => child.kill(), 1000);
        };
        const aborted = () => { fail(signal.reason instanceof Error ? signal.reason : new Error("document extraction was cancelled")); cancel(); };
        const timeout = setTimeout(() => { fail(new Error(`document extraction exceeded ${bounds.timeoutMs}ms deadline`)); cancel(); }, bounds.timeoutMs);
        signal.addEventListener("abort", aborted, { once: true });
        child.stdout.on("data", (chunk) => {
            stdoutBytes += chunk.length;
            if (stdoutBytes > bounds.maxStdoutBytes) {
                fail(new Error("document worker stdout exceeded its byte limit"));
                cancel();
            }
            else
                stdout.push(chunk);
        });
        child.stdout.on("error", error => { fail(error); cancel(); });
        const receipt = observeNativeFrames(child.stderr, data => {
            stderrBytes += data.length;
            if (stderrBytes > bounds.maxStderrBytes) {
                fail(new Error("document worker stderr exceeded its byte limit"));
                cancel();
            }
            else
                stderr.push(data);
        }, error => { fail(error); cancel(); child.kill(); }, (error, code, settled) => {
            if (code === "RUN_SETTLEMENT" && !settled)
                pendingObservation ??= error;
            else {
                fail(error);
                cancel();
            }
        });
        child.stdin.on("error", error => { fail(error); child.kill(); });
        child.once("error", error => fail(error));
        child.once("close", (code) => {
            closed = true;
            clearTimeout(forceClose);
            void (async () => {
                const settled = receipt();
                await jobs?.settle();
                if (!settled) {
                    fail(new Error("native owner helper closed without a valid empty-job receipt"));
                    // Never settle on helper/leader close. Hold caller scratch, library lock
                    // and worker admission across failed joins; retry only this private UUID.
                    if (!jobs && child.pid !== undefined)
                        await joinExactNativeJob(helper, jobId, Math.max(1000, bounds.timeoutMs));
                }
                else if (settled.exitCode !== null && code !== settled.exitCode)
                    fail(new Error("native owner helper exit differs from the settled target status"));
                if (pendingObservation && settled?.exitCode === 1)
                    fail(pendingObservation);
                clearTimeout(timeout);
                signal.removeEventListener("abort", aborted);
                if (!failure && settled?.exitCode !== 0)
                    fail(new Error(Buffer.concat(stderr).toString("utf8").trim() || `document worker exited ${settled?.exitCode}`));
                if (failure)
                    reject(failure);
                else
                    resolve(Buffer.concat(stdout));
            })();
        });
        // Finite input is part of launch. Leave control open: EOF means cancel,
        // not end-of-child-input. No credentials or launch data enter arguments.
        child.stdin.write(request);
        if (signal.aborted)
            aborted();
    });
}
/** Strict diagnostics may accompany one zero; malformed protocol invalidates its receipt. */
export function observeNativeFrames(stream, stderr, invalid, diagnostic = invalid) {
    let pending = Buffer.alloc(0), receipt, broken = false;
    const bad = () => { if (!broken) {
        broken = true;
        receipt = undefined;
        pending = Buffer.alloc(0);
        invalid(new Error("invalid native owner helper frame"));
    } };
    stream.on("data", (chunk) => {
        if (broken)
            return;
        // Scan chunks before concatenating; even an enormous unterminated line
        // cannot allocate an unbounded protocol buffer.
        let start = 0;
        while (start < chunk.length) {
            const lf = chunk.indexOf(10, start), end = lf < 0 ? chunk.length : lf;
            if (pending.length + end - start > MAX_NATIVE_FRAME_BYTES) {
                bad();
                return;
            }
            pending = Buffer.concat([pending, chunk.subarray(start, end)]);
            if (lf < 0)
                break;
            try {
                const text = pending.toString("utf8");
                if (!Buffer.from(text).equals(pending) || text.includes("\r"))
                    throw new Error();
                const frame = uniqueJsonObject(text);
                if (!frame || typeof frame !== "object" || Array.isArray(frame))
                    throw new Error();
                const keys = Object.keys(frame).sort().join(",");
                if (safeNativeError(frame)) {
                    const code = frame.error.code;
                    diagnostic(new Error(`native owner helper failed: ${code}`), code, receipt !== undefined);
                }
                else if (receipt)
                    throw new Error();
                else if (keys === "data,op" && frame.op === "stderr" && typeof frame.data === "string" && NATIVE_BASE64.test(frame.data)) {
                    const data = Buffer.from(frame.data, "base64");
                    if (data.length > 32768 || data.toString("base64") !== frame.data)
                        throw new Error();
                    stderr(data);
                }
                else if (keys === "activeProcesses,exitCode,op" && frame.op === "settled" && frame.activeProcesses === 0 && (frame.exitCode === null || typeof frame.exitCode === "number" && Number.isSafeInteger(frame.exitCode) && frame.exitCode >= 0 && frame.exitCode <= 4294967295))
                    receipt = frame;
                else
                    throw new Error();
            }
            catch {
                bad();
                return;
            }
            pending = Buffer.alloc(0);
            start = end + 1;
        }
    });
    stream.on("error", bad);
    return () => { if (pending.length)
        bad(); return broken ? undefined : receipt; };
}
export async function joinExactNativeJob(helper, jobId, timeoutMs) {
    for (;;) {
        const empty = await new Promise(resolve => {
            const child = spawn(helper, ["--join-job"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: { SYSTEMROOT: process.env.SYSTEMROOT ?? "" } });
            let invalid = false;
            const kill = () => { invalid = true; child.kill(); };
            const timeout = setTimeout(kill, timeoutMs);
            const receipt = observeNativeFrames(child.stderr, kill, kill, (_error, code, settled) => { if (code !== "RUN_SETTLEMENT" || settled)
                kill(); });
            // Join has no raw child output. Drain without retaining it.
            child.stdout.on("data", kill);
            child.stdout.on("error", kill);
            child.stdin.on("error", kill);
            child.once("error", () => { invalid = true; });
            child.once("close", (code, signal) => { clearTimeout(timeout); resolve(!invalid && code === 0 && !signal && !!receipt()); });
            child.stdin.end(JSON.stringify({ jobId }) + "\n");
        }).catch(() => false); // A launch failure cannot establish job absence.
        if (empty)
            return;
        await new Promise(resolve => setTimeout(resolve, 250));
    }
}

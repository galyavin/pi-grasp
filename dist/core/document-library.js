import { constants } from "node:fs";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, rename, rm, lstat, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { openDocumentFile } from "./document-input.js";
import { prepareHtml } from "./documents.js";
import { reduceDocument } from "./web.js";
import { disposePublicResponse, assertPublicUrlShape } from "./public-web.js";
import { rankFocusPassagesBounded, assertFocusQueryBounds, supportsFocusQuery, focusPreview } from "./document-focus.js";
import { normalizedVector, documentViewAuthority } from "./document-embedding.js";
import { passageRanges, validateLayout, structureUnits, structureIdentity, blockText, blockHeaders, relatedBlocks, sectionBlocks, documentEmbeddingInput, textPrefix } from "./document-layout.js";
import { nativeLocks } from "./native-locks.js";
const hash = (value) => createHash("sha256").update(value).digest("hex");
const contention = (error) => ["EAGAIN", "EWOULDBLOCK"].includes(error.code ?? "");
const ADMISSION_MS = 60_000;
function admissionPause(signal) {
    return new Promise((resolve, reject) => {
        const finish = () => { signal.removeEventListener("abort", abort); resolve(); };
        const timer = setTimeout(finish, 20);
        const abort = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); reject(signal.reason); };
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted)
            abort();
    });
}
const SOURCE = /^src_[a-f0-9]{64}$/;
const REVISION = /^[a-f0-9]{64}$/;
const OWNED_DATA = /^(?:[a-f0-9]{64}\.source|[a-f0-9]{64}-[a-f0-9]{64}(?:-[0-9]+)?\.text|[a-f0-9]{64}\.(?:vector|layout))$/;
function* literalPassages(body, query, limit) {
    let count = 0;
    for (const match of body.matchAll(query)) {
        const start = Math.max(0, match.index - 200);
        const end = Math.min(body.length, match.index + match[0].length + 400);
        yield { start, end, text: body.slice(start, end) };
        if (++count >= limit)
            return;
    }
}
function pageRanges(pages) {
    const ranges = [];
    for (const page of [...new Set(pages)].sort((a, b) => a - b)) {
        const last = ranges.at(-1);
        if (last && last[1] === page - 1)
            last[1] = page;
        else
            ranges.push([page, page]);
    }
    return { count: pages.length, ranges: ranges.slice(0, 64), ranges_omitted: Math.max(0, ranges.length - 64) };
}
function pageAvailability(source, number, view, profile, method = "text") {
    if (view === "visual")
        return profile && source.visual[profile]?.[number] ? "complete" : "missing";
    const page = source.pages[`${view === "ocr" ? "ocr" : method}-${number}`];
    if (!page)
        return "missing";
    if (view !== "semantic")
        return page.complete ? page.total_chars ? "complete" : "empty" : "partial";
    if (page.complete && !page.total_chars)
        return "empty";
    const blocks = profile ? (page.vectors[profile] ?? []).filter(b => b.input_sha256) : [];
    const indexed = page.fragments.reduce((total, f) => total + Math.min(f.end - f.start, blocks.filter(b => b.fragment === f.file && b.start >= f.start && b.end <= f.end).reduce((n, b) => n + b.end - b.start, 0)), 0);
    return page.complete && indexed === page.total_chars ? "complete" : indexed ? "partial" : "missing";
}
function viewCoverage(source, view, profile, method) {
    const states = { complete: [], partial: [], missing: [], empty: [] };
    for (let page = 1; page <= source.total_pages; page++)
        states[pageAvailability(source, page, view, profile, method)].push(page);
    return { complete: pageRanges(states.complete), partial: pageRanges(states.partial), missing: pageRanges(states.missing), empty: pageRanges(states.empty), document_complete: states.complete.length + states.empty.length === source.total_pages && source.total_pages > 0 };
}
/** Serialized preparation; operation-local committed readers pin immutable evidence. */
export class DocumentLibrary {
    fetchSource;
    worker;
    embedding;
    embeddingError;
    catalog;
    root;
    maxBytes;
    maxSourceBytes;
    localRoots;
    assertViews;
    lifetime = new AbortController();
    active = new Set();
    queued = 0;
    cleanup = new Set();
    directorySync = () => this.syncDirectory();
    accountedBytes;
    constructor(config, fetchSource, worker, embedding, embeddingError) {
        this.fetchSource = fetchSource;
        this.worker = worker;
        this.embedding = embedding;
        this.embeddingError = embeddingError;
        this.assertViews = documentViewAuthority(config.allowedViews);
        if (!isAbsolute(config.directory))
            throw new Error("document store directory must be absolute");
        this.root = resolve(config.directory);
        this.maxBytes = config.maxBytes ?? 512_000_000;
        this.maxSourceBytes = config.maxSourceBytes ?? 128_000_000;
        this.localRoots = [...config.localRoots ?? []];
        if (this.localRoots.some(root => !isAbsolute(root)))
            throw new Error("local document roots must be absolute");
        if (![this.maxBytes, this.maxSourceBytes].every(n => Number.isSafeInteger(n) && n > 0) || this.maxSourceBytes > 128_000_000 || this.maxSourceBytes > this.maxBytes)
            throw new Error("invalid document storage bounds");
    }
    hasActiveEffect() { return this.active.size > 0 || this.cleanup.size > 0; }
    async stop() {
        this.lifetime.abort(new Error("document library stopped"));
        await Promise.allSettled([...this.active]);
        for (const release of [...this.cleanup])
            await this.releaseCustody(release);
    }
    async maintenance(work) {
        try {
            await work();
            this.cleanup.delete(work);
        }
        catch (error) {
            this.cleanup.add(work);
            throw error;
        }
    }
    releaseCustody(release) { return this.maintenance(release); }
    async custody(name, mode, signal, deadline, opportunistic = false) {
        const file = await open(join(this.root, name), constants.O_CREAT | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0), 0o600);
        let held = false, unlocked = false, closed = false;
        try {
            const actual = await file.stat(), named = await lstat(join(this.root, name));
            if (!actual.isFile() || named.isSymbolicLink() || actual.dev !== named.dev || actual.ino !== named.ino || actual.nlink !== 1)
                throw new Error("invalid document custody file");
            for (;;) {
                signal.throwIfAborted();
                try {
                    nativeLocks().flockSync(file.fd, mode);
                    held = true;
                    break;
                }
                catch (error) {
                    if (!contention(error))
                        throw error;
                }
                if (opportunistic) {
                    await file.close();
                    return undefined;
                }
                if (Date.now() >= deadline)
                    throw new Error("document_store_admission_timeout: store custody did not become available within 60000ms; retry or cancel the holder");
                await admissionPause(signal);
            }
            // Persistent objects are never unlinked/renamed. No PID recovery or
            // claim of descendant retirement follows from automatic kernel unlock.
            return async () => {
                if (!unlocked) {
                    nativeLocks().flockSync(file.fd, "un");
                    unlocked = true;
                }
                if (!closed) {
                    await file.close();
                    closed = true;
                }
            };
        }
        catch (error) {
            if (!held)
                await file.close();
            throw error;
        }
    }
    async committed() {
        let catalog;
        try {
            catalog = this.decode(await this.readOwned("catalog.json"));
        }
        catch (error) {
            if (error.code !== "ENOENT")
                throw error;
            catalog = { version: 1, sources: Object.create(null), preparations: Object.create(null) };
        }
        if (catalog.version !== 1)
            throw new Error("unsupported document store format");
        this.references(catalog);
        return catalog;
    }
    references(catalog) {
        const referenced = new Set();
        for (const source of Object.values(catalog.sources)) {
            if (source.id !== `src_${source.sha256}` || source.file !== `${source.sha256}.source`)
                throw new Error("invalid retained source manifest");
            referenced.add(source.file);
            for (const page of Object.values(source.pages)) {
                page.fragments.forEach(f => referenced.add(f.file));
                Object.values(page.vectors).flat().forEach(b => referenced.add(b.file));
            }
            Object.values(source.visual).forEach(v => Object.values(v).forEach(f => referenced.add(f)));
            Object.values(source.layouts).forEach(p => { referenced.add(p.file); Object.values(p.vectors).flat().forEach(b => referenced.add(b.file)); });
        }
        for (const name of referenced)
            if (!OWNED_DATA.test(name))
                throw new Error("invalid owned document manifest file");
        return referenced;
    }
    owned(work, signal, mode = "write") {
        if (this.cleanup.size)
            return Promise.reject(new Error("document store custody cleanup failed; Stop must retry cleanup before further work"));
        if (this.queued >= 8)
            return Promise.reject(new Error("document store admission queue is full"));
        this.queued++;
        const combined = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
        const deadline = Date.now() + ADMISSION_MS;
        const operation = (async () => {
            combined.throwIfAborted();
            await mkdir(this.root, { recursive: true, mode: 0o700 });
            const directory = await lstat(this.root);
            if (directory.isSymbolicLink())
                throw new Error("document store must not be a symlink");
            if (!directory.isDirectory() || process.getuid && (directory.uid !== process.getuid() || (directory.mode & 0o077)))
                throw new Error("document store must be a private directory owned by the current user (mode 0700)");
            this.root = await realpath(this.root);
            for (const name of [".owner", ".recovery"]) {
                try {
                    await lstat(join(this.root, name));
                }
                catch (error) {
                    if (error.code === "ENOENT")
                        continue;
                    throw error;
                }
                throw new Error("obsolete document custody marker: Stop all old consumers and verify retirement before removing .owner/.recovery and restarting");
            }
            let writer, evidence;
            try {
                if (mode !== "read")
                    writer = await this.custody(".writer.lock", "exnb", combined, deadline);
                if (mode !== "write")
                    evidence = await this.custody(".evidence.lock", mode === "read" ? "shnb" : "exnb", combined, deadline);
                combined.throwIfAborted();
                const catalog = await this.committed();
                if (mode !== "read") {
                    this.catalog = catalog;
                    this.accountedBytes = undefined;
                    const pending = (await readdir(this.root)).filter(name => name.startsWith(".pending-"));
                    await this.maintenance(async () => { for (const name of pending)
                        await rm(join(this.root, name), { force: true }); });
                    // GC may skip pinned orphans, but never treats them as reclaimed quota.
                    const gc = evidence ?? await this.custody(".evidence.lock", "exnb", combined, deadline, true);
                    if (gc)
                        try {
                            const referenced = this.references(catalog);
                            const garbage = (await readdir(this.root)).filter(name => OWNED_DATA.test(name) && !referenced.has(name));
                            await this.maintenance(async () => {
                                for (const name of garbage)
                                    await rm(join(this.root, name), { force: true });
                                if (garbage.length)
                                    await this.syncDirectory();
                            });
                        }
                        finally {
                            if (!evidence) {
                                if (this.cleanup.size)
                                    this.cleanup.add(gc);
                                else
                                    await this.releaseCustody(gc);
                            }
                        }
                }
                return await work(combined, catalog);
            }
            finally {
                if (mode !== "read" && this.cleanup.size) {
                    // Retry failed deletion/sync BEFORE releasing its reclamation/writer
                    // custody. Stop owns this finite retriable cleanup; no janitor.
                    if (evidence)
                        this.cleanup.add(evidence);
                    if (writer)
                        this.cleanup.add(writer);
                }
                else {
                    try {
                        if (evidence)
                            await this.releaseCustody(evidence);
                    }
                    finally {
                        if (writer)
                            await this.releaseCustody(writer);
                    }
                }
            }
        })();
        this.active.add(operation);
        void operation.finally(() => { this.active.delete(operation); this.queued--; }).catch(() => { });
        return operation;
    }
    decode(raw) {
        const value = JSON.parse(raw);
        Object.setPrototypeOf(value.preparations, null);
        Object.setPrototypeOf(value.sources, null);
        // Existing byte IDs, extraction revisions and index files remain unchanged.
        for (const source of Object.values(value.sources)) {
            source.origins ??= [...new Set([source.url, ...source.aliases].filter((v) => !!v))].map(location => ({ kind: "url", location, captured_at: source.acquired_at }));
            source.layouts ??= {};
        }
        return value;
    }
    async ownedPath(name) {
        if (!/^[a-zA-Z0-9_.-]+$/.test(name) || name.startsWith("."))
            throw new Error("invalid owned document file");
        const path = join(this.root, name), value = await lstat(path);
        if (value.isSymbolicLink())
            throw new Error("document file is a symlink");
        if (!value.isFile())
            throw new Error("document file is not regular");
        return path;
    }
    async readOwned(name) {
        if (!/^[a-zA-Z0-9_.-]+$/.test(name) || name.startsWith("."))
            throw new Error("invalid owned document file");
        let file;
        try {
            file = await open(join(this.root, name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        }
        catch (error) {
            if (error.code === "ELOOP")
                throw new Error("document file is a symlink");
            throw error;
        }
        try {
            const stat = await file.stat();
            if (!stat.isFile())
                throw new Error("document file is not regular");
            if (name === "catalog.json") {
                if (stat.size > 16_000_000)
                    throw new Error("document catalogue exceeds authority-check byte bound");
                const buffer = Buffer.alloc(stat.size + 1);
                let bytes = 0;
                while (bytes < buffer.length) {
                    const next = await file.read(buffer, bytes, buffer.length - bytes, bytes);
                    if (!next.bytesRead)
                        break;
                    bytes += next.bytesRead;
                }
                if (bytes !== stat.size)
                    throw new Error("document catalogue changed while reading authority");
                return buffer.subarray(0, bytes).toString("utf8");
            }
            return await file.readFile("utf8");
        }
        finally {
            await file.close();
        }
    }
    async syncDirectory() {
        if (process.platform === "win32")
            return; // Windows directory fsync is not a qualified durability surface.
        const directory = await open(this.root, constants.O_RDONLY);
        try {
            await directory.sync();
        }
        finally {
            await directory.close();
        }
    }
    async used(cache = true) {
        if (cache && this.accountedBytes !== undefined)
            return this.accountedBytes;
        let total = 0;
        for (const name of await readdir(this.root)) {
            let s;
            try {
                s = await lstat(join(this.root, name));
            }
            catch (error) {
                if (!cache && error.code === "ENOENT")
                    continue;
                throw error;
            }
            if (s.isSymbolicLink() || !s.isFile())
                throw new Error("unexpected object in document store");
            total += s.size;
        }
        if (cache)
            this.accountedBytes = total;
        return total;
    }
    async retainedIdentical(name, digest) {
        let file;
        try {
            file = await open(join(this.root, name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        }
        catch (error) {
            if (error.code === "ENOENT")
                return false;
            throw error;
        }
        try {
            const stat = await file.stat();
            if (!stat.isFile() || stat.size > 128_000_000 || hash(await file.readFile()) !== digest)
                throw new Error("immutable document evidence collision; retained bytes were not replaced");
            return true;
        }
        finally {
            await file.close();
        }
    }
    async capacity(bytes) { if (await this.used() + bytes > this.maxBytes)
        throw new Error("document_storage_limit: release sources or evict indexes; committed evidence is preserved"); }
    async publish(name, content, maintenance = false) {
        const bytes = typeof content === "string" ? Buffer.byteLength(content) : content.byteLength;
        if (name !== "catalog.json" && await this.retainedIdentical(name, hash(content)))
            return;
        if (maintenance) {
            const previous = await this.readOwned("catalog.json");
            if (name !== "catalog.json" || bytes > Buffer.byteLength(previous) + 65_536)
                throw new Error("maintenance commit exceeds bounded manifest reserve");
        }
        else
            await this.capacity(bytes + (name === "catalog.json" ? 0 : Buffer.byteLength(JSON.stringify(this.catalog)) + 65_536));
        const path = join(this.root, name);
        let previousBytes = 0;
        try {
            const previous = await lstat(path);
            previousBytes = previous.size;
            if (previous.isSymbolicLink())
                throw new Error("refusing document symlink replacement");
        }
        catch (e) {
            if (e.code !== "ENOENT")
                throw e;
        }
        const temporary = join(this.root, `.pending-${randomUUID()}`);
        try {
            const f = await open(temporary, "wx", 0o600);
            try {
                await f.writeFile(content);
                await f.sync();
            }
            finally {
                await f.close();
            }
            await rename(temporary, path);
            if (this.accountedBytes !== undefined)
                this.accountedBytes += bytes - previousBytes;
            await this.maintenance(this.directorySync);
        }
        finally {
            await this.maintenance(() => rm(temporary, { force: true }));
        }
    }
    save(maintenance = false) { return this.publish("catalog.json", JSON.stringify(this.catalog), maintenance); }
    source(id, catalog = this.catalog) { if (!SOURCE.test(id) || !catalog.sources[id])
        throw new Error("document_source_unavailable: unknown or released source"); return catalog.sources[id]; }
    async acquire(preparation, signal) {
        this.assertViews(preparation.views);
        const parsed = preparation.url ? new URL(preparation.url) : undefined;
        if (parsed)
            assertPublicUrlShape(parsed);
        const local = preparation.file ? await openDocumentFile(preparation.file, this.localRoots, this.maxSourceBytes) : undefined;
        let response, reader;
        const temporary = join(this.root, `.pending-${randomUUID()}`);
        let out;
        try {
            if (parsed) {
                response = await this.fetchSource(parsed.href, { signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]), headers: { accept: "application/pdf,text/html,text/plain,*/*" } });
                if (!response.ok)
                    throw new Error(`document acquisition failed: HTTP ${response.status}`);
                reader = response.body?.getReader();
                if (!reader)
                    throw new Error("document acquisition returned no body");
            }
            const declared = local?.size ?? Number(response?.headers.get("content-length"));
            if (declared > this.maxSourceBytes)
                throw new Error("document source exceeds byte limit");
            await this.capacity((declared > 0 ? declared : this.maxSourceBytes) + 65_536);
            out = await open(temporary, "wx", 0o600);
            let bytes = 0;
            const digest = createHash("sha256");
            async function* remoteBytes() { for (;;) {
                const next = await reader.read();
                if (next.done)
                    break;
                yield next.value;
            } }
            for await (const chunk of local ? local.bytes(signal) : remoteBytes()) {
                signal.throwIfAborted();
                bytes += chunk.byteLength;
                if (bytes > this.maxSourceBytes)
                    throw new Error("document source exceeds byte limit");
                await this.capacity(chunk.byteLength + 65_536);
                digest.update(chunk);
                await out.writeFile(chunk);
                if (this.accountedBytes !== undefined)
                    this.accountedBytes += chunk.byteLength;
            }
            await out.sync();
            await out.close();
            out = undefined;
            const sha256 = digest.digest("hex"), id = `src_${sha256}`;
            const header = await open(temporary, "r"), prefix = Buffer.alloc(5);
            try {
                await header.read(prefix, 0, 5, 0);
            }
            finally {
                await header.close();
            }
            const extension = local ? extname(local.canonical).toLowerCase() : "";
            const content_type = response?.headers.get("content-type") ?? (extension === ".pdf" ? "application/pdf" : [".html", ".htm"].includes(extension) ? "text/html" : [".txt", ".md", ".csv", ".json", ".xml"].includes(extension) ? "text/plain" : "application/octet-stream");
            const kind = prefix.toString() === "%PDF-" ? "pdf" : /html/i.test(content_type) ? "html" : /text|json|xml/i.test(content_type) ? "text" : undefined;
            if (!kind)
                throw new Error("unsupported retained source media type (PDF, HTML or text required)");
            if (kind !== "pdf" && bytes > 4_000_000)
                throw new Error("retained HTML/text exceeds 4000000 byte extraction limit");
            const captured_at = new Date().toISOString();
            const origin = { kind: local ? "file" : "url", location: preparation.file ?? response?.url ?? parsed.href, captured_at };
            let source = this.catalog.sources[id];
            if (source) {
                if (source.kind !== kind)
                    throw new Error("same bytes retained with a different format; use the retained source_id explicitly");
                if (!source.origins.some(o => o.kind === origin.kind && o.location === origin.location))
                    source.origins.push(origin);
                if (parsed && !source.aliases.includes(parsed.href))
                    source.aliases.push(parsed.href);
            }
            else {
                const file = `${sha256}.source`;
                if (!await this.retainedIdentical(file, sha256))
                    await rename(temporary, join(this.root, file));
                await this.maintenance(this.directorySync);
                source = { id, sha256, file, kind, ...(parsed ? { url: response?.url || parsed.href } : {}), aliases: parsed ? [parsed.href] : [], origins: [origin], acquired_at: captured_at, content_type, title: local ? basename(preparation.file) : parsed.pathname.split("/").at(-1) ?? "none", total_pages: 0, outline: [], metadata: {}, pages: {}, visual: {}, layouts: {} };
                this.catalog.sources[id] = source;
            }
            preparation.source_id = id;
            await this.save();
            return source;
        }
        finally {
            await out?.close().catch(() => { });
            await local?.file.close();
            await reader?.cancel().catch(() => { });
            if (response)
                disposePublicResponse(response);
            await this.maintenance(() => rm(temporary, { force: true }));
            this.accountedBytes = undefined;
        }
    }
    layoutRecords(source, profile = this.worker?.layoutProfile) {
        const selected = new Map();
        for (const entry of Object.entries(source.layouts))
            if (!profile || entry[1].profile === profile)
                selected.set(entry[1].page, entry);
        return [...selected.values()].sort((a, b) => a[1].page - b[1].page);
    }
    structureCoverage(source, semantic = false) {
        const records = new Map(this.layoutRecords(source).map(([, p]) => [p.page, p]));
        const states = { complete: [], partial: [], missing: [], empty: [] };
        for (let n = 1; n <= source.total_pages; n++) {
            const p = records.get(n), indexed = this.embedding && p?.vectors[this.embedding.profile]?.filter(v => v.input_sha256).length || 0;
            const state = !p ? "missing" : !p.units ? "empty" : !semantic || indexed === p.units ? "complete" : indexed ? "partial" : "missing";
            states[state].push(n);
        }
        return { ...Object.fromEntries(Object.entries(states).map(([k, v]) => [k, pageRanges(v)])), document_complete: states.complete.length + states.empty.length === source.total_pages && source.total_pages > 0 };
    }
    summary(source, preparation) {
        const native = Object.values(source.pages).filter(p => p.method === "text");
        const ocr = Object.values(source.pages).filter(p => p.method === "ocr");
        const profile = this.embedding?.profile;
        return { source_id: source.id, source_sha256: source.sha256, ...(source.url ? { url: source.url } : {}), origins: source.origins.slice(0, 20), origins_omitted: Math.max(0, source.origins.length - 20), representation_origin: source.origins[0], acquired_at: source.acquired_at, title: source.title, total_pages: source.total_pages, page_numbering: "one_based_pdf_position", ...(this.embeddingError ? { embedding_unavailable: this.embeddingError } : {}),
            coverage: { native_complete_pages: native.filter(p => p.complete).length, native_empty_pages: native.filter(p => p.complete && !p.total_chars).length, ocr_complete_pages: ocr.filter(p => p.complete).length, text_fragments: native.reduce((n, p) => n + p.fragments.length, 0), semantic_blocks: profile ? Object.values(source.pages).reduce((n, p) => n + (p.vectors[profile]?.filter(b => b.input_sha256).length ?? 0), 0) : 0, visual_pages: profile ? Object.keys(source.visual[profile] ?? {}).length : 0 },
            available_coverage: { text: viewCoverage(source, "text"), ocr: viewCoverage(source, "ocr"), structure: { profile: this.worker?.layoutProfile ?? null, ...this.structureCoverage(source) }, semantic: { profile: profile ?? null, text: viewCoverage(source, "semantic", profile, "text"), ocr: viewCoverage(source, "semantic", profile, "ocr"), structure: this.structureCoverage(source, true) }, visual: { profile: profile ?? null, ...viewCoverage(source, "visual", profile) } },
            ...(preparation ? { errors: Object.entries(preparation.errors).slice(0, 20).map(([unit, reason]) => ({ unit, reason })), errors_omitted: Math.max(0, Object.keys(preparation.errors).length - 20) } : {}), notice: "Coverage describes retained extraction/indexing, not faithful transcription, exhaustive semantic recall or evidence read by the agent." };
    }
    prepare(input, signal) {
        return this.owned(async (current, snapshot) => {
            const action = input.action ?? "prepare";
            const allowed = action === "inspect" ? ["action", "filter", "after_source_id", "limit"] : action === "release" || action === "evict_index" ? ["action", "source_id"] : ["action", "request_key", "url", "file", "source_id", "pages", "views", "max_units", "retry_failed"];
            if (Object.keys(input).some(k => !allowed.includes(k)))
                throw new Error("parameters do not apply to document preparation action");
            if (action === "inspect") {
                const limit = input.limit ?? 20, needle = input.filter?.toLocaleLowerCase() ?? "";
                if (!Number.isInteger(limit) || limit < 1 || limit > 100 || needle.length > 500 || input.after_source_id && !SOURCE.test(input.after_source_id))
                    throw new Error("invalid document inventory selection");
                const all = Object.values(snapshot.sources).filter(s => !needle || [s.title, ...s.origins.map(o => o.location), ...s.aliases].some(v => v.toLocaleLowerCase().includes(needle))).sort((a, b) => a.id.localeCompare(b.id));
                const remaining = all.filter(s => !input.after_source_id || s.id > input.after_source_id), selected = remaining.slice(0, limit);
                const keys = Object.entries(snapshot.preparations).filter(([, p]) => selected.some(s => s.id === p.source_id));
                return { sources: selected.map(s => this.summary(s)), sources_omitted: Math.max(0, remaining.length - selected.length), matched_sources: all.length,
                    ...(remaining.length > selected.length ? { next: { action: "inspect", ...(input.filter ? { filter: input.filter } : {}), after_source_id: selected.at(-1).id, limit } } : {}),
                    preparations: keys.slice(0, 100).map(([key]) => key), preparations_omitted: Math.max(0, keys.length - 100), source_preparations: keys.slice(0, 100).map(([request_key, p]) => ({ request_key, source_id: p.source_id, requested_views: p.views, requested_scope: p.pages ? { pages: p.pages } : { whole_document: true }, errors: p.errors })),
                    bytes: await this.used(false), byte_observation: "physical_file_bytes_observed_during_inventory_including_pending_and_pinned_orphans_not_an_atomic_total", max_bytes: this.maxBytes, notice: "Retained origins do not certify current file/URL contents. Pagination is ordered by source_id; newly added earlier IDs require restarting the listing." };
            }
            if (action === "release" || action === "evict_index") {
                if (!input.source_id)
                    throw new Error("source_id required for release/evict_index");
                const source = this.source(input.source_id);
                const names = new Set();
                for (const page of Object.values(source.pages)) {
                    for (const blocks of Object.values(page.vectors))
                        blocks.forEach(b => names.add(b.file));
                    page.vectors = {};
                }
                for (const page of Object.values(source.layouts)) {
                    Object.values(page.vectors).flat().forEach(b => names.add(b.file));
                    page.vectors = {};
                    if (action === "release")
                        names.add(page.file);
                }
                Object.values(source.visual).forEach(v => Object.values(v).forEach(n => names.add(n)));
                source.visual = {};
                if (action === "release") {
                    names.add(source.file);
                    Object.values(source.pages).forEach(p => p.fragments.forEach(f => names.add(f.file)));
                    delete this.catalog.sources[source.id];
                    Object.values(this.catalog.preparations).forEach(p => { if (p.source_id === source.id)
                        p.released = true; });
                }
                await this.save(true);
                await this.maintenance(async () => {
                    for (const name of names)
                        await rm(join(this.root, name), { force: true });
                    await this.syncDirectory();
                    this.accountedBytes = undefined;
                });
                return { source_id: source.id, status: action === "release" ? "released" : "index_evicted", retained_evidence: action !== "release" };
            }
            if (!input.request_key || input.request_key.length > 128 || !/^[\w.-]+$/.test(input.request_key))
                throw new Error("request_key must be 1–128 letters, digits, underscores, dots or hyphens");
            const views = [...new Set(input.views ?? ["text"])].sort();
            const pages = input.pages && [...input.pages].sort((a, b) => a - b);
            if (pages && (!pages.length || pages.length > 256 || new Set(pages).size !== pages.length || pages.some(n => !Number.isSafeInteger(n) || n < 1 || n > 10000)))
                throw new Error("preparation pages must be 1–256 distinct PDF positions from 1 to 10000");
            if (!views.length || views.some(v => !["text", "semantic", "visual", "ocr", "structure"].includes(v)))
                throw new Error("invalid document preparation views");
            let p = this.catalog.preparations[input.request_key];
            // Deny both caller views and saved-key reuse before profile resolution,
            // cached coverage, acquisition, rendering, or any index work.
            if (!p || input.views !== undefined)
                this.assertViews(views);
            if (p)
                this.assertViews(p.views);
            const profile = this.embedding?.profile ?? "unavailable";
            const layoutProfile = this.worker?.layoutProfile ?? "unavailable";
            const signature = hash(JSON.stringify({ url: input.url, ...(input.file !== undefined ? { file: input.file } : {}), source_id: input.source_id, ...(pages ? { pages } : {}), views, profile: views.some(v => v === "semantic" || v === "visual") ? profile : "none", ...(views.includes("structure") ? { layout_profile: layoutProfile } : {}) }));
            if (action === "resume" && !p)
                throw new Error("document_preparation_unavailable: unknown request key; no replacement acquisition attempted");
            if (!p) {
                if ([input.url, input.file, input.source_id].filter(v => v !== undefined).length !== 1)
                    throw new Error("initial preparation requires exactly one url, file or source_id");
                if (input.file !== undefined && (!isAbsolute(input.file) || input.file.length > 4096))
                    throw new Error("local document file must be an absolute path on the Pi host");
                if (Object.keys(this.catalog.preparations).length >= 1000)
                    throw new Error("preparation record limit reached");
                p = { signature, ...(input.url ? { url: new URL(input.url).href } : {}), ...(input.file ? { file: input.file } : {}), ...(pages ? { pages } : {}), source_id: input.source_id, views, profile, ...(views.includes("structure") ? { layout_profile: layoutProfile } : {}), errors: {} };
                this.catalog.preparations[input.request_key] = p;
                await this.save();
            }
            else if ([input.url, input.file, input.source_id, input.views, input.pages].some(value => value !== undefined)) {
                if (signature !== p.signature)
                    throw new Error("request_key is already bound to a different preparation");
            }
            if (p.released)
                throw new Error("document_preparation_released: no replacement acquisition attempted");
            const requested_scope = p.pages ? { pages: p.pages } : { whole_document: true };
            if (input.retry_failed)
                p.errors = {};
            if (p.errors.preparation || p.errors.storage)
                return { request_key: input.request_key, status: "blocked", ...(p.source_id ? this.summary(this.source(p.source_id), p) : { errors: p.errors }), requested_views: p.views, requested_scope };
            const maxUnits = input.max_units ?? 32;
            if (!Number.isInteger(maxUnits) || maxUnits < 1 || maxUnits > 256)
                throw new Error("max_units must be between 1 and 256");
            const workSignal = AbortSignal.any([current, AbortSignal.timeout(60_000)]);
            let source;
            let units = 0, completedUnits = 0, pending = false;
            let parsedStructure = false;
            try {
                source = p.source_id ? this.source(p.source_id) : await this.acquire(p, workSignal);
                if (!source.total_pages) {
                    if (source.kind === "pdf") {
                        if (!this.worker)
                            throw new Error("PDF runtime unavailable; configure documents or run install:documents");
                        const inventory = await this.worker.file(await this.ownedPath(source.file), { operation: "inventory" }, workSignal);
                        source.total_pages = inventory.total_pages;
                        source.outline = inventory.outline ?? [];
                        source.metadata = { extraction_inventory: { warnings: inventory.warnings } };
                    }
                    else {
                        const raw = await this.readOwned(source.file);
                        const prepared = source.kind === "html" ? prepareHtml(raw, source.url ?? pathToFileURL(source.origins[0].location).href, undefined, true) : undefined;
                        const text = prepared ? reduceDocument(prepared.html) : raw;
                        source.metadata = prepared?.pageMetadata ? { page: prepared.pageMetadata, media: prepared.media } : {};
                        source.title = prepared?.pageMetadata?.title ?? source.title;
                        source.total_pages = 1;
                        const revision = hash(text), file = `${source.sha256}-${revision}.text`;
                        await this.publish(file, text);
                        source.pages["text-1"] = { page: 1, method: "text", revision, total_chars: text.length, retained_chars: text.length, complete: true, fragments: [{ file, start: 0, end: text.length }], warnings: [], vectors: {} };
                    }
                    await this.save();
                }
                if (p.pages?.some(n => n > source.total_pages))
                    throw new Error("preparation page outside retained source");
                for await (const unit of this.workUnits(source, p, workSignal)) {
                    const structureUnit = unit.key.startsWith("structure-") && !unit.key.startsWith("structure-vector-");
                    // A cold layout invocation receives its own call budget, not another unit's tail.
                    if (workSignal.aborted || units >= maxUnits || parsedStructure || structureUnit && units > 0) {
                        pending = true;
                        break;
                    }
                    let succeeded = true;
                    try {
                        await unit.run();
                    }
                    catch (error) {
                        current.throwIfAborted();
                        if (workSignal.aborted) {
                            if (structureUnit)
                                p.errors[unit.key] = "structure unit exceeded preparation deadline; configure a faster supported runtime or scope; explicit retry required";
                            else
                                pending = true;
                            break;
                        }
                        succeeded = false;
                        const reason = (error instanceof Error ? error.message : String(error)).slice(0, 500);
                        p.errors[unit.key] = reason;
                        if (reason.startsWith("document_storage_limit"))
                            p.errors.storage = reason;
                    }
                    await this.save();
                    units++;
                    if (succeeded)
                        completedUnits++;
                    parsedStructure = structureUnit;
                }
            }
            catch (error) {
                current.throwIfAborted();
                // Never publish in-memory coverage from a failed durable commit.
                this.catalog = this.decode(await this.readOwned("catalog.json"));
                p = this.catalog.preparations[input.request_key];
                source = p.source_id ? this.source(p.source_id) : undefined;
                p.errors.preparation = (error instanceof Error ? error.message : String(error)).slice(0, 500);
                pending = false;
            }
            await this.save();
            const errors = Object.keys(p.errors).length;
            return { request_key: input.request_key, status: pending ? "more" : errors ? "blocked" : "complete", units_attempted: units, units_completed: completedUnits, ...(source ? this.summary(source, p) : { errors: p.errors }), requested_views: p.views, requested_scope, ...(pending ? { resume: { action: "resume", request_key: input.request_key, max_units: maxUnits } } : {}) };
        }, signal, input.action === "inspect" ? "read" : input.action === "release" || input.action === "evict_index" ? "reclaim" : "write");
    }
    /** One lazy eligibility path drives work and determines more/blocked, avoiding a second progress approximation. */
    async *workUnits(source, p, signal) {
        this.assertViews(p.views);
        const expired = { key: "deadline", run: async () => { } };
        const methods = p.views.includes("ocr") ? ["text", "ocr"] : ["text"];
        const targetPages = p.pages ?? Array.from({ length: source.total_pages }, (_, i) => i + 1);
        if (source.kind === "pdf")
            for (const method of methods)
                for (const number of targetPages) {
                    const key = `${method}-${number}`;
                    while (!source.pages[key]?.complete && !p.errors[key]) {
                        if (p.errors.storage)
                            return;
                        if (signal.aborted) {
                            yield expired;
                            return;
                        }
                        const existing = source.pages[key];
                        yield { key, run: async () => {
                                const result = await this.worker.file(await this.ownedPath(source.file), { operation: method, page: number, offset: existing?.retained_chars ?? 0 }, signal);
                                if (result.text === undefined || result.page !== number || result.start !== (existing?.retained_chars ?? 0) || existing && result.revision !== existing.revision)
                                    throw new Error("extraction attempt changed or returned invalid progress");
                                const file = `${source.sha256}-${result.revision}-${result.start}.text`;
                                await this.publish(file, result.text);
                                const value = existing ?? { page: number, method, revision: result.revision, total_chars: result.total_chars, retained_chars: 0, complete: false, fragments: [], warnings: [], vectors: {} };
                                value.fragments.push({ file, start: result.start, end: result.end });
                                value.retained_chars = result.end;
                                value.complete = result.next_offset === undefined;
                                value.warnings = result.warnings;
                                source.pages[key] = value;
                            } };
                    }
                }
        if (p.errors.storage)
            return;
        if (p.views.includes("structure")) {
            if (source.kind !== "pdf")
                p.errors.structure_dependency = "structured extraction currently requires a retained PDF";
            else if (!this.worker?.layout || !this.worker.layoutProfile || this.worker.layoutProfile !== p.layout_profile)
                p.errors.structure_dependency = "offline structure runtime/profile unavailable or changed; configure local interpreter and prefetched models, then use a new preparation key";
            else
                for (const number of targetPages) {
                    const key = `structure-${number}`;
                    if (p.errors.storage || p.errors.structure_dependency)
                        break;
                    if (p.errors[key] || this.layoutRecords(source, p.layout_profile).some(([, r]) => r.page === number))
                        continue;
                    if (signal.aborted) {
                        yield expired;
                        return;
                    }
                    yield { key, run: async () => {
                            const result = await this.worker.layout(await this.ownedPath(source.file), number, signal);
                            validateLayout(result, number, p.layout_profile);
                            const content = JSON.stringify(result), revision = hash(`${source.id}\n${content}`), file = `${revision}.layout`;
                            await this.publish(file, content);
                            source.layouts[revision] = { page: number, profile: result.profile, file, units: result.blocks.reduce((n, b) => n + structureUnits(b, result).length, 0), vectors: {} };
                        } };
                }
        }
        if (p.views.includes("semantic")) {
            if (!this.embedding || p.profile !== this.embedding.profile)
                p.errors.embedding = this.embeddingError ?? "admitted embedding profile unavailable or changed; create a new preparation key after configuring it";
            else
                semantic: for (const page of Object.values(source.pages).filter(page => !p.pages || p.pages.includes(page.page)))
                    for (const fragment of page.fragments) {
                        if (p.errors.semantic_dependency || p.errors.storage)
                            break semantic;
                        if (signal.aborted) {
                            yield expired;
                            return;
                        }
                        const text = await this.readOwned(fragment.file);
                        for (const { start, end } of passageRanges(text)) {
                            if (p.errors.semantic_dependency || p.errors.storage)
                                break semantic;
                            if (signal.aborted) {
                                yield expired;
                                return;
                            }
                            const absoluteStart = fragment.start + start, absoluteEnd = fragment.start + end, key = `semantic-${page.method}-${page.page}-${absoluteStart}`;
                            const body = text.slice(start, end);
                            // Outline entries locate pages, not individual passages; keep them out of embeddings.
                            const input = documentEmbeddingInput(source.title, body), input_sha256 = hash(input);
                            if (p.errors[key] || (page.vectors[p.profile] ?? []).some(b => b.start === absoluteStart && b.end === absoluteEnd && b.input_sha256 === input_sha256))
                                continue;
                            yield { key, run: async () => {
                                    let vector;
                                    try {
                                        vector = (await this.embedding.embedText([input], "document", signal))[0];
                                    }
                                    catch (error) {
                                        if (!signal.aborted)
                                            p.errors.semantic_dependency = `Embedding call failed; explicit retry required: ${String(error).slice(0, 350)}`;
                                        throw error;
                                    }
                                    const file = `${hash(`${source.id}-${page.revision}-${absoluteStart}-${absoluteEnd}-${p.profile}-${input_sha256}`)}.vector`;
                                    await this.publish(file, JSON.stringify(normalizedVector(vector, this.embedding.dimensions)));
                                    page.vectors[p.profile] = (page.vectors[p.profile] ?? []).filter(b => b.start !== absoluteStart || b.end !== absoluteEnd);
                                    page.vectors[p.profile].push({ file, start: absoluteStart, end: absoluteEnd, fragment: fragment.file, input_sha256 });
                                } };
                        }
                    }
        }
        if (p.views.includes("semantic") && this.embedding && p.profile === this.embedding.profile && !p.errors.semantic_dependency) {
            for (const [revision, record] of this.layoutRecords(source).filter(([, r]) => !p.pages || p.pages.includes(r.page))) {
                const layout = JSON.parse(await this.readOwned(record.file));
                for (const block of layout.blocks)
                    for (const unit of structureUnits(block, layout)) {
                        if (p.errors.storage || p.errors.semantic_dependency)
                            return;
                        if (signal.aborted) {
                            yield expired;
                            return;
                        }
                        const key = `structure-vector-${revision}-${block.id}-${unit.start}`;
                        const input = documentEmbeddingInput(source.title, unit.text), input_sha256 = hash(input);
                        if (p.errors[key] || record.vectors[p.profile]?.some(v => v.object_id === block.id && v.start === unit.start && v.end === unit.end && v.input_sha256 === input_sha256))
                            continue;
                        yield { key, run: async () => {
                                let vector;
                                try {
                                    vector = (await this.embedding.embedText([input], "document", signal))[0];
                                }
                                catch (e) {
                                    if (!signal.aborted)
                                        p.errors.semantic_dependency = "Structure embedding failed; explicit retry required";
                                    throw e;
                                }
                                const file = `${hash(`${source.id}-${revision}-${block.id}-${unit.start}-${unit.end}-${p.profile}-${input_sha256}`)}.vector`;
                                await this.publish(file, JSON.stringify(normalizedVector(vector, this.embedding.dimensions)));
                                record.vectors[p.profile] = (record.vectors[p.profile] ?? []).filter(v => v.object_id !== block.id || v.start !== unit.start || v.end !== unit.end);
                                record.vectors[p.profile].push({ object_id: block.id, start: unit.start, end: unit.end, file, input_sha256 });
                            } };
                    }
            }
        }
        if (p.errors.storage)
            return;
        if (p.views.includes("visual")) {
            if (!this.embedding || p.profile !== this.embedding.profile)
                p.errors.embedding = this.embeddingError ?? "admitted embedding profile unavailable or changed";
            else if (source.kind !== "pdf")
                p.errors.visual = "visual indexing currently requires a retained PDF";
            else
                for (const page of targetPages) {
                    if (p.errors.visual_dependency || p.errors.storage)
                        return;
                    const key = `visual-${page}`;
                    if (source.visual[p.profile]?.[page] || p.errors[key])
                        continue;
                    if (signal.aborted) {
                        yield expired;
                        return;
                    }
                    yield { key, run: async () => {
                            const rendered = await this.worker.file(await this.ownedPath(source.file), { operation: "render", page }, signal);
                            if (!rendered.image)
                                throw new Error("page render returned no image");
                            let vector;
                            try {
                                vector = await this.embedding.embedImage(rendered.image.data, signal);
                            }
                            catch (error) {
                                if (!signal.aborted)
                                    p.errors.visual_dependency = `Image embedding call failed; explicit retry required: ${String(error).slice(0, 350)}`;
                                throw error;
                            }
                            const file = `${hash(`${source.id}-visual-${page}-${p.profile}`)}.vector`;
                            await this.publish(file, JSON.stringify(normalizedVector(vector, this.embedding.dimensions)));
                            (source.visual[p.profile] ??= {})[page] = file;
                        } };
                }
        }
    }
    async renderImages(source, pages, current, region) {
        if (source.kind !== "pdf" || !this.worker)
            throw new Error("retained page images require the PDF runtime");
        if (!pages.length || pages.length > 3 || new Set(pages).size !== pages.length)
            throw new Error("request 1–3 distinct retained image pages");
        if (region && (region.unit !== "pdf_canvas_top_left" || pages.length !== 1 || pages[0] !== region.page))
            throw new Error("region must select exactly its own PDF page");
        const images = [];
        let bytes = 0;
        for (const page of pages) {
            const result = await this.worker.file(await this.ownedPath(source.file), { operation: "render", page, ...(region ? { region } : {}) }, current);
            if (!result.image)
                throw new Error("retained page image unavailable");
            bytes += Buffer.byteLength(result.image.data, "base64");
            if (bytes > 3_000_000)
                throw new Error("retained images exceed aggregate byte bound");
            images.push(result.image);
        }
        return images;
    }
    async readStructure(source, input, current) {
        const anchor = input.structure_anchor;
        if (input.anchor || input.pages || input.text_method || input.offset !== undefined || input.end_offset !== undefined || input.metadata || input.context === "page")
            throw new Error("structured anchors cannot combine with native anchors, pages, text_method, offsets, metadata or page context");
        if (anchor.source_id !== source.id || !REVISION.test(anchor.revision) || anchor.view !== "structure" || anchor.unit !== "utf16" || typeof anchor.object_id !== "string" || anchor.object_id.length > 250 || anchor.part !== undefined && anchor.part !== "headers")
            throw new Error("invalid structure anchor");
        const record = source.layouts[anchor.revision];
        if (!record || record.page !== anchor.page)
            throw new Error("structure_anchor_unavailable: extraction revision is not retained");
        const layout = JSON.parse(await this.readOwned(record.file));
        const block = layout.blocks.find(b => b.id === anchor.object_id);
        if (!block)
            throw new Error("structure_anchor_unavailable: object is not retained");
        const headers = blockHeaders(block);
        const body = anchor.part === "headers" ? headers : blockText(block), budget = input.max_chars ?? 40000;
        if (!Number.isSafeInteger(budget) || budget < 500 || budget > 200000 || !Number.isSafeInteger(anchor.start) || anchor.start < 0 || anchor.start > body.length || anchor.end !== undefined && (!Number.isSafeInteger(anchor.end) || anchor.end < anchor.start || anchor.end > body.length))
            throw new Error("invalid structure read bounds");
        let start = anchor.start;
        if (input.context === "passage")
            start = Math.max(0, start - 300);
        const dependencies = anchor.part ? [] : [
            ...(headers ? [{ id: block.id, kind: "headers", text: headers, provenance: block.provenance, part: "headers" }] : []),
            ...sectionBlocks(block, layout).reverse().map(b => ({ id: b.id, kind: b.kind, text: blockText(b), provenance: b.provenance, relation: "section" })),
            ...relatedBlocks(block, layout).filter(b => !block.section_ids?.includes(b.id)).map(b => ({ id: b.id, kind: b.kind, text: blockText(b), provenance: b.provenance, relation: "associated" })),
        ];
        let text = body.slice(start, Math.min(body.length, start + (dependencies.length ? Math.min(budget, Math.max(500, (anchor.end ?? start + 1800) - start)) : budget)));
        if (/[\uD800-\uDBFF]/.test(text.at(-1) ?? ""))
            text = text.slice(0, -1);
        let remaining = budget - text.length;
        const related = dependencies.map(part => {
            const value = textPrefix(part.text, remaining);
            remaining -= value.length;
            const location = { ...anchor, object_id: part.id, start: 0, end: value.length, ...("part" in part ? { part: part.part } : {}) };
            return { id: part.id, kind: part.kind, provenance: part.provenance, ...("relation" in part ? { relation: part.relation } : {}), text: value, anchor: location, total_chars: part.text.length, ...(value.length < part.text.length ? { next_structure_anchor: { ...location, start: value.length, end: undefined } } : {}) };
        });
        const end = start + text.length;
        const images = input.include_images ? await this.renderImages(source, [anchor.page], current, input.region) : [];
        return { details: { ...this.summary(source), text, structure_anchor: { ...anchor, start, end }, kind: block.kind, provenance: block.provenance, related_parts: related,
                section_context: { scope: "page_local", membership: block.section_ids === undefined ? "unresolved" : block.section_ids.length ? "inferred" : "none", navigation_only: true },
                ...(block.heading_level !== undefined ? { heading_level: block.heading_level } : {}),
                ...(end < body.length ? { next_structure_anchor: { ...anchor, start: end, end: undefined } } : {}),
                ...(block.bbox ? { region: { page: anchor.page, bbox: block.bbox, unit: "pdf_canvas_top_left" } } : {}),
                warnings: layout.warnings, unresolved_related_ids: block.related_ids.filter(id => !layout.blocks.some(b => b.id === id)),
                known_parts_delivered: start === 0 && end === body.length && related.every(r => !r.next_structure_anchor), semantic_completeness: "unverified", representation: "structured_extraction",
                visual: { attached_pages: images.map(({ page, width, height, ...extra }) => ({ page, width, height, ...("region" in extra ? { region: extra.region } : {}) })), model_visibility: "not_verified" },
                notice: "Relationships are recovered declarations/inferences, not exhaustive or verified facts. Inferred table cells can merge distinct source rows. Read linked continuations and inspect original evidence for consequential values and associations; coordinates do not establish fidelity." }, images };
    }
    read(input, signal) {
        return this.owned(async (current, snapshot) => {
            const source = this.source(input.source_id, snapshot);
            if (input.region && !input.include_images)
                throw new Error("region requires original image rendering");
            if (input.structure_anchor)
                return this.readStructure(source, input, current);
            if (input.text_method && !["text", "ocr"].includes(input.text_method))
                throw new Error("invalid retained text method");
            if (input.anchor && input.text_method)
                throw new Error("anchors select an exact revision; text_method applies only to page reads");
            if (input.pages && (!input.pages.length || input.pages.length > 20 || new Set(input.pages).size !== input.pages.length || input.pages.some(n => !Number.isInteger(n) || n < 1 || n > source.total_pages)))
                throw new Error("invalid retained pages");
            if (input.metadata) {
                const inventory = Object.values(source.pages).filter(p => !input.pages || input.pages.includes(p.page));
                const records = this.layoutRecords(source).filter(([, r]) => !input.pages || input.pages.includes(r.page));
                const structures = [];
                for (const [revision, r] of records.slice(0, 20)) {
                    const layout = JSON.parse(await this.readOwned(r.file));
                    structures.push({ revision, page: r.page, profile: r.profile, objects_omitted: Math.max(0, layout.blocks.length - 100), objects: layout.blocks.slice(0, 100).map(b => ({ id: b.id, kind: b.kind, provenance: b.provenance, anchor: { source_id: source.id, revision, page: r.page, object_id: b.id, start: 0, unit: "utf16", view: "structure" } })) });
                }
                return { details: { ...this.summary(source), outline: source.outline, metadata: source.metadata, structures, structure_pages_omitted: Math.max(0, records.length - 20), pages_omitted: Math.max(0, inventory.length - 1000), pages: inventory.slice(0, 1000).map(({ fragments, vectors, ...p }) => ({ ...p, semantic_availability: pageAvailability(source, p.page, "semantic", this.embedding?.profile, p.method) })) }, images: [] };
            }
            if (input.anchor && input.pages)
                throw new Error("use a retained anchor or pages, not both");
            const selectPage = (number) => {
                if (input.text_method)
                    return source.pages[`${input.text_method}-${number}`];
                const native = source.pages[`text-${number}`], ocr = source.pages[`ocr-${number}`];
                return native?.retained_chars ? native : ocr?.retained_chars ? ocr : native ?? ocr;
            };
            const number = input.anchor?.page ?? input.pages?.[0] ?? input.region?.page ?? 1;
            const page = input.anchor ? Object.values(source.pages).find(p => p.page === number && p.revision === input.anchor.revision) : selectPage(number);
            if (input.anchor && (input.anchor.source_id !== source.id || input.anchor.unit !== "utf16" || !REVISION.test(input.anchor.revision)))
                throw new Error("invalid retained source anchor");
            if (input.anchor && !page)
                throw new Error("document_anchor_unavailable: extraction revision is not retained");
            if (!page && !input.include_images)
                throw new Error("source page text is unextracted; prepare the source or inspect its image");
            const budget = input.max_chars ?? 40_000;
            if (!Number.isInteger(budget) || budget < 500 || budget > 200_000)
                throw new Error("max_chars must be between 500 and 200000");
            let start = input.anchor?.start ?? input.offset ?? 0;
            if (input.context === "page")
                start = 0;
            else if (input.anchor && input.context === "passage") {
                const core = Math.min(budget, Math.max(0, (input.anchor.end ?? start + 1800) - start));
                start = Math.max(0, start - Math.min(1000, Math.floor((budget - core) / 2)));
            }
            if (!Number.isInteger(start) || start < 0 || page && start > page.retained_chars)
                throw new Error("source offset outside retained page text");
            if (input.end_offset !== undefined && (!Number.isInteger(input.end_offset) || input.end_offset < start) || input.anchor?.end !== undefined && (!Number.isInteger(input.anchor.end) || input.anchor.end < input.anchor.start))
                throw new Error("invalid retained source end offset");
            const limit = Math.min(page?.retained_chars ?? 0, input.end_offset ?? (input.context === "passage" ? Math.max(input.anchor?.end ?? start, start + 3000) : Infinity), start + budget);
            let text = "";
            for (const f of page?.fragments ?? [])
                if (f.end > start && f.start < limit)
                    text += (await this.readOwned(f.file)).slice(Math.max(0, start - f.start), Math.min(f.end, limit) - f.start);
            if (text && /[\uD800-\uDBFF]/.test(text.at(-1)))
                text = text.slice(0, -1);
            const end = start + text.length;
            const anchor = page ? { source_id: source.id, revision: page.revision, page: number, start, end, unit: "utf16" } : undefined;
            const additionalPages = [];
            let remaining = budget - text.length;
            for (const n of input.pages?.slice(1) ?? []) {
                const extra = selectPage(n);
                if (!extra) {
                    additionalPages.push({ page: n, status: "unextracted", text: "" });
                    continue;
                }
                let body = "";
                for (const fragment of extra.fragments) {
                    if (body.length >= remaining)
                        break;
                    body += (await this.readOwned(fragment.file)).slice(0, remaining - body.length);
                }
                if (/[\uD800-\uDBFF]/.test(body.at(-1) ?? ""))
                    body = body.slice(0, -1);
                remaining -= body.length;
                const location = { source_id: source.id, revision: extra.revision, page: n, start: 0, end: body.length, unit: "utf16" };
                additionalPages.push({ page: n, text: body, anchor: location, method: extra.method, warnings: extra.warnings, page_text_complete: extra.complete, ...(body.length < extra.retained_chars ? { next_anchor: { ...location, start: body.length, end: undefined } } : {}) });
            }
            const images = input.include_images ? await this.renderImages(source, input.pages ?? [number], current, input.region) : [];
            return { details: { ...this.summary(source), text, anchor, ...(additionalPages.length ? { additional_pages: additionalPages } : {}), method: page?.method, page_text_complete: page?.complete ?? false, warnings: page?.warnings ?? [], ...(page && end < page.retained_chars ? { next_anchor: { ...anchor, start: end, end: undefined } } : {}), fragment: true, visual: { attached_pages: images.map(({ page, width, height }) => ({ page, width, height })), model_visibility: "not_verified" } }, images };
        }, signal, "read");
    }
    search(input, signal) {
        return this.owned(async (current, snapshot) => {
            if (!input.query || input.query.length > 1000 || !input.source_ids.length || input.source_ids.length > 20)
                throw new Error("search requires a query up to 1000 characters and 1–20 sources");
            const limit = input.limit ?? 8;
            if (!Number.isInteger(limit) || limit < 1 || limit > 25)
                throw new Error("invalid document search limit");
            const mode = input.mode ?? "hybrid";
            if (!["literal", "lexical", "semantic", "hybrid", "visual"].includes(mode))
                throw new Error("invalid document search mode");
            // No cached-vector or lexical-fallback escape from frozen authority.
            this.assertViews([mode === "visual" ? "visual" : mode === "semantic" || mode === "hybrid" ? "semantic" : "text"]);
            if (mode === "lexical" || mode === "hybrid")
                assertFocusQueryBounds(input.query);
            const sources = [...new Set(input.source_ids)].map(id => this.source(id, snapshot));
            const scanSignal = AbortSignal.any([current, AbortSignal.timeout(20_000)]);
            let scanStop;
            const candidates = [];
            const visited = new Map(sources.map(s => [s.id, { text: new Set(), semantic: new Set(), structure: new Set(), visual: new Set() }]));
            let query, embeddingError;
            const embedQuery = async () => {
                try {
                    if (!this.embedding)
                        throw new Error(this.embeddingError ?? "local embedding client unavailable");
                    query = normalizedVector((await this.embedding.embedText([input.query], "query", scanSignal))[0], this.embedding.dimensions);
                }
                catch (error) {
                    current.throwIfAborted();
                    if (mode !== "hybrid" && !input.lexical_fallback)
                        throw error;
                    embeddingError = error instanceof Error ? error.message : String(error);
                }
            };
            const explicitFallback = (mode === "semantic" || mode === "visual") && input.lexical_fallback === true;
            const visualCovers = (source, page) => Boolean(query && this.embedding && source.visual[this.embedding.profile]?.[page]);
            const visuals = [];
            if (mode === "visual") {
                await embedQuery();
                if (query && this.embedding)
                    visualScan: for (const source of sources)
                        for (const [page, file] of Object.entries(source.visual[this.embedding.profile] ?? {})) {
                            current.throwIfAborted();
                            if (scanSignal.aborted || visuals.length >= 20000) {
                                scanStop = scanSignal.aborted ? "deadline" : "20000_block_limit";
                                break visualScan;
                            }
                            const vector = normalizedVector(JSON.parse(await this.readOwned(file)), query.length);
                            visited.get(source.id).visual.add(Number(page));
                            visuals.push({ source_id: source.id, url: source.url, page: Number(page), rank_score: vector.reduce((n, x, i) => n + x * query[i], 0), read: { source_id: source.id, pages: [Number(page)], include_images: true } });
                        }
                visuals.sort((a, b) => b.rank_score - a.rank_score);
            }
            const textBlockLimit = 20_000 - visuals.length;
            const vectorProfile = mode === "semantic" || mode === "hybrid" ? this.embedding?.profile : undefined;
            const textSources = mode === "visual" && !explicitFallback ? [] : sources;
            const literal = mode === "literal" ? new RegExp(input.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu") : undefined;
            textScan: for (const source of textSources)
                for (const page of Object.values(source.pages)) {
                    if (mode === "visual" && visualCovers(source, page.page))
                        continue;
                    current.throwIfAborted();
                    if (scanSignal.aborted) {
                        scanStop = "deadline";
                        break textScan;
                    }
                    visited.get(source.id).text.add(page.page);
                    if (literal) {
                        const text = (await Promise.all(page.fragments.map(f => this.readOwned(f.file)))).join("");
                        for (const unit of literalPassages(text, literal, limit)) {
                            candidates.push({ source, page, ...unit });
                            if (candidates.length >= limit) {
                                scanStop = "result_limit";
                                break textScan;
                            }
                        }
                        continue;
                    }
                    for (const fragment of page.fragments) {
                        current.throwIfAborted();
                        if (scanSignal.aborted || candidates.length >= textBlockLimit) {
                            scanStop = scanSignal.aborted ? "deadline" : "20000_block_limit";
                            break textScan;
                        }
                        const text = await this.readOwned(fragment.file);
                        for (const { start, end } of passageRanges(text)) {
                            if (candidates.length >= textBlockLimit) {
                                scanStop = "20000_block_limit";
                                break textScan;
                            }
                            const passage = text.slice(start, end);
                            const inputHash = vectorProfile ? hash(documentEmbeddingInput(source.title, passage)) : undefined;
                            const vector = vectorProfile ? page.vectors[vectorProfile]?.find(b => b.start === fragment.start + start && b.end === fragment.start + end && b.input_sha256 === inputHash) : undefined;
                            candidates.push({ source, page, start: fragment.start + start, end: fragment.start + end, text: passage, file: vector?.file });
                        }
                    }
                }
            structureScan: for (const source of textSources)
                for (const [revision, record] of this.layoutRecords(source)) {
                    if (mode === "visual" && visualCovers(source, record.page))
                        continue;
                    if (mode === "literal" && candidates.length >= limit) {
                        scanStop = "result_limit";
                        break structureScan;
                    }
                    current.throwIfAborted();
                    if (scanSignal.aborted || candidates.length >= textBlockLimit) {
                        scanStop = scanSignal.aborted ? "deadline" : "20000_block_limit";
                        break structureScan;
                    }
                    const layout = JSON.parse(await this.readOwned(record.file));
                    visited.get(source.id).structure.add(record.page);
                    const page = source.pages[`text-${record.page}`] ?? { page: record.page, method: "text", revision, total_chars: 0, retained_chars: 0, complete: false, fragments: [], warnings: [], vectors: {} };
                    for (const block of layout.blocks) {
                        const body = blockText(block);
                        const units = literal ? literalPassages(body, literal, limit) : structureUnits(block, layout);
                        for (const unit of units) {
                            if (mode === "literal" && candidates.length >= limit) {
                                scanStop = "result_limit";
                                break structureScan;
                            }
                            if (scanSignal.aborted || candidates.length >= textBlockLimit) {
                                scanStop = scanSignal.aborted ? "deadline" : "20000_block_limit";
                                break structureScan;
                            }
                            const file = vectorProfile ? record.vectors[vectorProfile]?.find(b => b.object_id === block.id && b.start === unit.start && b.end === unit.end && b.input_sha256 === hash(documentEmbeddingInput(source.title, unit.text)))?.file : undefined;
                            candidates.push({ source, page, start: unit.start, end: unit.end, text: unit.text, file, structure: { source_id: source.id, revision, page: record.page, object_id: block.id, start: unit.start, end: unit.end, unit: "utf16", view: "structure" }, ...(block.bbox ? { region: { page: record.page, bbox: block.bbox, unit: "pdf_canvas_top_left" } } : {}), identity: structureIdentity(block, layout) ?? `${block.id}:${body.slice(unit.start, unit.end)}` });
                        }
                    }
                }
            if (mode === "semantic" || mode === "hybrid")
                await embedQuery();
            const dense = [];
            // Visual retrieval uses image vectors; its lexical fallback must not
            // consume semantic caches (which may be outside current authority).
            if (query && mode !== "visual")
                for (let index = 0; index < candidates.length; index++) {
                    current.throwIfAborted();
                    if (scanSignal.aborted) {
                        scanStop = "deadline";
                        break;
                    }
                    const candidate = candidates[index], file = candidate.file;
                    if (!file)
                        continue;
                    const vector = normalizedVector(JSON.parse(await this.readOwned(file)), query.length);
                    visited.get(candidate.source.id).semantic.add(candidate.page.page);
                    dense.push({ index, score: vector.reduce((n, x, i) => n + x * query[i], 0) });
                }
            dense.sort((a, b) => b.score - a.score || a.index - b.index);
            const lexicalCandidates = candidates.flatMap((c, index) => (mode === "lexical" || mode === "hybrid" || explicitFallback && (!query || !c.file)
                ? [{ index, text: c.text, heading: c.source.title }] : []));
            let lexical = mode === "literal" ? candidates.map((_, index) => ({ index, score: 1 })) : [];
            if (lexicalCandidates.length) {
                if (explicitFallback && !supportsFocusQuery(input.query)) {
                    scanStop ??= "lexical_query_limit";
                }
                else {
                    const ranked = await rankFocusPassagesBounded(lexicalCandidates, input.query, scanSignal);
                    if (ranked.complete || !explicitFallback)
                        lexical = ranked.results.map(hit => ({ ...hit, index: lexicalCandidates[hit.index].index }));
                    if (!ranked.complete) {
                        scanStop ??= "ranking_deadline";
                    }
                }
            }
            current.throwIfAborted();
            const scores = new Map();
            const lexicalStream = { method: "lexical", ranks: lexical }, semanticStream = { method: "semantic", ranks: dense };
            const rankingStreams = mode === "literal" ? [{ method: "literal", ranks: lexical }]
                : mode === "semantic" ? [semanticStream, lexicalStream] : [lexicalStream, semanticStream];
            for (const { ranks } of rankingStreams)
                ranks.forEach((h, rank) => scores.set(h.index, (scores.get(h.index) ?? 0) + 1 / (60 + rank + 1)));
            const seen = new Set();
            const selected = [...scores].sort((a, b) => b[1] - a[1]).filter(([index]) => { const c = candidates[index], key = `${c.source.id}-${c.page.page}-${(c.identity ?? c.text).replace(/\s+/gu, "")}`; if (seen.has(key))
                return false; seen.add(key); return true; }).slice(0, limit);
            const lexicalHits = new Set(mode === "literal" ? [] : lexical.map(hit => hit.index));
            const hasFallbackHits = explicitFallback && selected.some(([index]) => lexicalHits.has(index));
            const hits = selected.map(([index, rank]) => { const c = candidates[index]; return { source_id: c.source.id, url: c.source.url, title: c.source.title, page: c.page.page, method: c.structure ? "structure" : c.page.method, preview: lexicalHits.has(index) ? focusPreview(c.text, input.query, 600) : c.text.slice(0, 600), ...(hasFallbackHits ? { retrieval: lexicalHits.has(index) ? "lexical" : "semantic" } : {}), ...(c.structure ? { structure_anchor: c.structure, read: { source_id: c.source.id, structure_anchor: c.structure }, ...(c.region ? { region: c.region } : {}), representation: "structured_extraction", retrieval_context: "bounded local heading/header/caption excerpts are retrieval context, not one source quotation; read the separately anchored parts" } : { anchor: { source_id: c.source.id, revision: c.page.revision, page: c.page.page, start: c.start, end: c.end, unit: "utf16" } }), rank_score: rank }; });
            const retrieval_methods = visuals.length ? ["visual"] : [];
            let results = hits;
            if (visuals.length) {
                // Compare positions within each stream. Visual similarity and lexical scores have different scales.
                results = [];
                for (let index = 0; results.length < limit && (index < visuals.length || index < hits.length); index++) {
                    if (visuals[index])
                        results.push(hasFallbackHits ? { ...visuals[index], retrieval: "visual" } : visuals[index]);
                    if (hits[index] && results.length < limit)
                        results.push(hits[index]);
                }
            }
            retrieval_methods.push(...rankingStreams.filter(stream => stream.ranks.length &&
                (!explicitFallback || stream.method !== "lexical" || results.some(hit => hit.retrieval === "lexical"))).map(stream => stream.method));
            await yieldLoop();
            current.throwIfAborted();
            return { query: input.query, mode, retrieval_methods, search_scan: { complete: scanStop === undefined, ...(scanStop ? { stop_reason: scanStop } : {}), candidate_blocks: visuals.length + candidates.length }, results, searched_coverage: sources.map(s => ({ ...this.summary(s), visited_pages: Object.fromEntries(Object.entries(visited.get(s.id)).map(([method, pages]) => [method, pageRanges([...pages])])) })), ...(embeddingError ? { embedding_error: embeddingError, fallback: "lexical" } : {}), notice: "Available coverage describes committed data for the active index profile; visited pages and search_scan describe this call, not whole-document readiness. Empty extraction does not prove absence of visible content. Ranks nominate evidence; read context and inspect critical visuals. For comparisons search each source separately." };
        }, signal, "read");
    }
}

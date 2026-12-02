import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { observeNativeFrames, joinExactNativeJob, protectedNativeScratch } from "./document-worker.js";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { isAbsolute, join, sep } from "node:path";
import { normalizeWindowsEnvironment, prepareBundledJobs } from "./windows-owner.js";
import { runtimePaths } from "./runtime-paths.js";
import { checkImageDimensions, inspectImage } from "./media.js";
import { assertPublicUrlShape, PublicConnectProxy, PublicWebClient, } from "./public-web.js";
const require = createRequire(import.meta.url);
// Load Playwright without changing process-wide browser selection. Each runtime
// passes an explicit executable, so multiple hosts cannot capture one another's path.
// Loaded on first use: the require costs about 135 ms, and most Pi starts never render.
let playwright;
const chromium = () => (playwright ??= require("playwright")).chromium;
export function browserExecutableAt(directory = runtimePaths().chromium) {
    const parts = chromium().executablePath().split(sep);
    const start = parts.findIndex(part => /^chromium-\d+$/.test(part));
    if (start < 0)
        throw new Error("Unsupported Playwright Chromium layout");
    return join(directory, ...parts.slice(start));
}
const PLAYWRIGHT_PACKAGE = require.resolve("playwright/package.json");
const INSTALL_COMMAND = "npm run install:chromium";
const BROWSER_CLOSE_DEADLINE_MS = 5000;
// Healthy custody only remembers owned groups; markers find them again at retirement.
// Every owned group exists before startup ends, which takes its own observation.
const HEALTHY_OBSERVATION_MS = 5000;
const NAVIGATION_TIMEOUT_MS = 8_000;
const MINIMUM_DWELL_MS = 3_000;
const SAMPLE_INTERVAL_MS = 250;
const STABLE_WINDOW_MS = 1_000;
const ACQUISITION_DEADLINE_MS = 12_000;
const SHUTDOWN_GRACE_MS = 3_000;
const PROCESS_EXIT_MS = 5_000;
function normalizedSemanticText(text) {
    return (text
        .replace(/\s+/g, " ")
        // Small isolated counters are common live-page noise. Replacing them is
        // deterministic and leaves dates, IDs, decimals, and substantive numbers.
        .replace(/(?<![\w.])\d{1,3}(?![\w.])/g, "#")
        .trim());
}
function timeout(promise, ms, message) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(message)), ms);
        void promise.then((value) => {
            clearTimeout(timer);
            resolve(value);
        }, (error) => {
            clearTimeout(timer);
            reject(error);
        });
    });
}
function abortReason(signal) {
    return signal.reason ?? new DOMException("web renderer read was aborted", "AbortError");
}
function throwIfAborted(signal) {
    if (signal?.aborted)
        throw abortReason(signal);
}
/** Race a shared effect without taking ownership of it when this call aborts. */
function abortable(promise, signal) {
    if (!signal)
        return promise;
    if (signal.aborted)
        return Promise.reject(abortReason(signal));
    return new Promise((resolve, reject) => {
        const aborted = () => reject(abortReason(signal));
        signal.addEventListener("abort", aborted, { once: true });
        void promise.then((value) => {
            signal.removeEventListener("abort", aborted);
            resolve(value);
        }, (error) => {
            signal.removeEventListener("abort", aborted);
            reject(error);
        });
    });
}
function aggregate(errors, message) {
    const normalized = errors.map((error) => error instanceof Error ? error : new Error(String(error)));
    const first = normalized[0];
    return normalized.length === 1 && first
        ? first
        : new AggregateError(normalized, message);
}
async function witnessExit(owner, deadlineMs) {
    await timeout(owner.waitForExit(), deadlineMs, "browser process exit was not witnessed");
    if (!owner.isExited()) {
        throw new Error("browser process exit event did not prove terminality");
    }
}
async function hardKillAndWitness(owner, processExitMs) {
    const errors = [];
    try {
        await timeout(owner.kill(), processExitMs, "browser hard kill deadline exceeded");
    }
    catch (error) {
        errors.push(error);
    }
    try {
        await witnessExit(owner, processExitMs);
    }
    catch (error) {
        errors.push(error);
    }
    return errors;
}
/** Kill a transport-lost browser and independently witness process exit. */
export async function cleanTransportOwner(owner, processExitMs) {
    const errors = await hardKillAndWitness(owner, processExitMs);
    if (errors.length > 0) {
        throw aggregate(errors, "browser transport cleanup failed");
    }
}
/**
 * Gracefully close a browser owner, escalating to a hard kill whenever close
 * fails or does not produce a witnessed process exit. Terminality is checked
 * again after escalation; the caller may release ownership only after success.
 */
export async function stopBrowserOwner(owner, shutdownGraceMs, processExitMs) {
    let closeFailure;
    try {
        await timeout(owner.close(), shutdownGraceMs, "browser graceful close deadline exceeded");
    }
    catch (error) {
        closeFailure = error;
    }
    if (closeFailure === undefined) {
        try {
            await witnessExit(owner, processExitMs);
            return;
        }
        catch (error) {
            closeFailure = error;
        }
    }
    const errors = [
        closeFailure,
        ...(await hardKillAndWitness(owner, processExitMs)),
    ];
    if (!owner.isExited()) {
        throw aggregate(errors, "browser shutdown failed without terminality");
    }
    // A witnessed hard-kill exit is the authorized successful fallback. A kill
    // rejection remains visible even if the process happened to exit meanwhile.
    if (errors.length > 1) {
        throw aggregate(errors, "browser shutdown required a failed hard kill");
    }
}
// Narrow owner of this package's supported local Playwright server, not a
// general process tree manager. POSIX Chromium's crashpad can escape its PGID.
const exec = promisify(execFile);
async function browserRows() {
    const { stdout } = await exec("/bin/ps", ["-axo", "pid=,pgid=,lstart=,stat=,command="], { maxBuffer: 8_000_000, timeout: 2000, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } });
    return stdout.split("\n").filter(line => line.trim()).map(line => {
        const m = /^\s*(\d+)\s+(\d+)\s+(.{24})\s+(\S+)\s+(.*)$/.exec(line);
        if (!m)
            throw new Error("browser custody process observation is invalid");
        return { pid: Number(m[1]), group: Number(m[2]), birth: m[3], state: m[4], command: m[5] };
    });
}
/** Playwright's server endpoint must be plain ws: on loopback with a port and nothing else. */
function localWsEndpoint(value) {
    const url = new URL(value);
    return url.protocol === "ws:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1") && !!url.port && !url.username && !url.password && !url.search && !url.hash;
}
/** Entire private Job owns Node + supported launchServer on Windows. No taskkill
 * or leader event is authority; helper close (all pipes) plus exact empty Job is.
 * Protocol contacts do not constitute native Windows qualification. */
async function windowsBrowser(executablePath, helper, startupTimeoutMs, signal, beforeSpawn) {
    if (!helper || !isAbsolute(helper) || !existsSync(helper))
        throw new Error("Windows browser requires explicit absolute nativeOwnerHelperPath");
    const deadline = AbortSignal.timeout(startupTimeoutMs + 2000);
    const directory = await protectedNativeScratch(helper, fileURLToPath(import.meta.url), process.execPath, startupTimeoutMs + 2000, signal ? AbortSignal.any([signal, deadline]) : deadline);
    const jobId = randomUUID();
    const source = `const fs=require('node:fs'); const {chromium}=require(${JSON.stringify(PLAYWRIGHT_PACKAGE.replace(/package\.json$/, ""))});
const config=JSON.parse(fs.readFileSync(0,'utf8'));
chromium.launchServer(config).then(s=>{process.stdout.write(JSON.stringify({wsEndpoint:s.wsEndpoint()})+'\\n');setInterval(()=>{},1000);},e=>{process.stderr.write(String(e));process.exitCode=1;});`;
    const request = JSON.stringify({ executable: process.execPath, args: ["-e", source], cwd: directory, env: { ...normalizeWindowsEnvironment(process.env), TEMP: directory, TMP: directory }, jobId,
        input: Buffer.from(JSON.stringify({ executablePath, headless: true, host: "127.0.0.1", timeout: startupTimeoutMs, args: ["--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"] })).toString("base64") }) + "\n";
    if (Buffer.byteLength(request) > 2 * 1048576) {
        await rm(directory, { recursive: true, force: true });
        throw new Error("browser native startup request exceeds byte bound");
    }
    let child;
    let jobs;
    try {
        beforeSpawn?.();
        jobs = prepareBundledJobs(helper, jobId);
        child = spawn(helper, ["--run"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: { SYSTEMROOT: process.env.SYSTEMROOT ?? "" } });
    }
    catch (error) {
        await jobs?.settle();
        await rm(directory, { recursive: true, force: true });
        throw error;
    }
    let settled = false, cancelled = false, pipesClosed = false, endpoint = "", pending = Buffer.alloc(0);
    let failure, pendingObservation;
    let startupResolve, startupReject;
    const startup = new Promise((resolve, reject) => { startupResolve = resolve; startupReject = reject; });
    let force;
    const cancel = () => {
        if (cancelled || pipesClosed)
            return;
        cancelled = true;
        child.stdin.end('{"op":"cancel"}\n');
        force = setTimeout(() => child.kill(), 1000);
    };
    const bad = (error) => { failure ??= error; startupReject(error); cancel(); };
    child.stdin.on("error", bad);
    child.stdout.on("error", bad);
    child.stdout.on("data", (chunk) => {
        if (endpoint || pending.length + chunk.length > 65536) {
            bad(new Error("invalid browser startup frame"));
            return;
        }
        pending = Buffer.concat([pending, chunk]);
        const lf = pending.indexOf(10);
        if (lf < 0)
            return;
        try {
            const text = pending.toString("utf8"), frame = JSON.parse(text);
            if (lf !== pending.length - 1 || !Buffer.from(text).equals(pending) || text !== JSON.stringify({ wsEndpoint: frame.wsEndpoint }) + "\n" || Object.keys(frame).join(",") !== "wsEndpoint" || typeof frame.wsEndpoint !== "string")
                throw new Error();
            if (!localWsEndpoint(frame.wsEndpoint))
                throw new Error();
            endpoint = frame.wsEndpoint;
            pending = Buffer.alloc(0);
            startupResolve();
        }
        catch {
            bad(new Error("invalid browser local WS endpoint"));
        }
    });
    let diagnosticBytes = 0;
    const receipt = observeNativeFrames(child.stderr, data => { diagnosticBytes += data.length; if (diagnosticBytes > 65536)
        bad(new Error("browser worker stderr exceeded bound")); }, bad, (error, code, settled) => {
        if (code === "RUN_SETTLEMENT" && !settled)
            pendingObservation ??= error;
        else
            bad(error);
    });
    const closed = new Promise(resolve => {
        child.once("error", bad);
        child.once("close", () => {
            pipesClosed = true;
            clearTimeout(force);
            startupReject(new Error("browser owner closed during startup"));
            void (async () => {
                const terminal = receipt();
                await jobs?.settle();
                if (!terminal) {
                    if (!jobs && child.pid !== undefined)
                        await joinExactNativeJob(helper, jobId, 5000);
                }
                if (pendingObservation && terminal?.exitCode === 1)
                    bad(pendingObservation);
                // Playwright's temporary profile is inside the native private TEMP.
                // Abrupt Job cancellation cannot run its JS cleanup; remove only after
                // exact Job emptiness AND all helper pipes, never on Node/leader exit.
                for (;;) {
                    try {
                        await rm(directory, { recursive: true, force: true });
                        break;
                    }
                    catch {
                        await delay(250);
                    }
                }
                settled = true;
                resolve();
            })();
        });
    });
    child.stdin.write(request);
    const aborted = () => { startupReject(signal?.reason ?? new Error("browser startup cancelled")); cancel(); };
    signal?.addEventListener("abort", aborted, { once: true });
    if (signal?.aborted)
        aborted();
    try {
        await timeout(startup, startupTimeoutMs + 2000, "browser owned startup deadline exceeded");
        signal?.throwIfAborted();
    }
    catch (error) {
        cancel();
        await closed;
        throw error;
    }
    finally {
        signal?.removeEventListener("abort", aborted);
    }
    return { wsEndpoint: () => endpoint, process: () => child, isExited: () => settled, waitForExit: () => closed,
        close: async () => { cancel(); await closed; if (failure)
            throw failure; }, kill: async () => { cancel(); await closed; } };
}
export function launchOwnedBrowser(executablePath, nativeOwnerHelperPath, startupTimeoutMs = 15000, signal) {
    return startOwnedBrowser(executablePath, nativeOwnerHelperPath, startupTimeoutMs, signal);
}
async function startOwnedBrowser(executablePath, nativeOwnerHelperPath, startupTimeoutMs, signal, beforeSpawn) {
    signal?.throwIfAborted();
    if (process.platform === "win32")
        return windowsBrowser(executablePath, nativeOwnerHelperPath, startupTimeoutMs, signal, beforeSpawn);
    assertWebRendererReady(inspectWebRenderer(executablePath));
    const directory = await realpath(await mkdtemp(join(tmpdir(), "pi-browser-owner-")));
    const escaped = new Map();
    const groups = new Set();
    let pipesClosed = false, settled = false, retiring = false, observationFailure, closeFailure;
    let endpoint = "", pending = "", diagnostic = "";
    let startupResolve, startupReject;
    const startup = new Promise((resolve, reject) => { startupResolve = resolve; startupReject = reject; });
    let terminalResolve;
    const terminal = new Promise(resolve => { terminalResolve = resolve; });
    const databaseArgument = `--database=${directory}`;
    const launchArgument = `--breakpad-dump-location=${directory}`;
    // The private random physical database is authority, not a process name or
    // a before/after global PID diff. Record birth + complete argv before kill.
    const owns = (row) => row.command.includes("/chrome_crashpad_handler --") && (row.command.endsWith(" " + databaseArgument) || row.command.includes(" " + databaseArgument + " "));
    // launchServer exposes its browser child only AFTER startup. A private Node
    // child gives us supported process + pipe custody BEFORE that effect. Its
    // private TMPDIR also marks surviving browser group members if their leader
    // exits between observations. No PID/name diff, private upstream API or log
    // parsing supplies signal authority.
    const config = { executablePath, headless: true, host: "127.0.0.1", timeout: startupTimeoutMs,
        args: [launchArgument, "--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"] };
    const source = `const {chromium}=require(${JSON.stringify(PLAYWRIGHT_PACKAGE.replace(/package\.json$/, ""))});
const config=JSON.parse(process.argv[1]);
let server, closing=false, closePromise;
const close=()=>{closing=true;if(server&&!closePromise)closePromise=server.close().catch(e=>{process.stderr.write(String(e));process.exitCode=1;});};
process.stdin.on('data',close);process.stdin.on('end',close);process.stdin.resume();
chromium.launchServer(config).then(s=>{
 server=s;s.on('close',()=>process.stdin.destroy());
 if(closing)close();else process.stdout.write(JSON.stringify({wsEndpoint:s.wsEndpoint()})+'\\n');
},e=>{process.stderr.write(String(e));process.exitCode=1;process.stdin.destroy();});`;
    let child;
    try {
        beforeSpawn?.();
        child = spawn(process.execPath, ["-e", source, JSON.stringify(config)], { detached: true, stdio: ["pipe", "pipe", "pipe"],
            env: { ...process.env, TMPDIR: directory, BREAKPAD_DUMP_LOCATION: directory } });
    }
    catch (error) {
        await rm(directory, { recursive: true, force: true });
        throw error;
    }
    if (child.pid !== undefined)
        groups.add(child.pid);
    let wake;
    const retire = () => { retiring = true; wake?.(); };
    const aborted = () => { retire(); startupReject(signal?.reason ?? new Error("browser startup cancelled")); };
    child.once("close", code => {
        pipesClosed = true;
        retire();
        if (endpoint && code !== null && code !== 0)
            closeFailure ??= new Error(`browser owner close failed: ${diagnostic || code}`);
        startupReject(new Error(`browser owner closed during startup${diagnostic ? ": " + diagnostic : ""}`));
    });
    const bad = (error) => { if (endpoint)
        closeFailure ??= error; retire(); startupReject(error); };
    child.once("exit", retire);
    child.once("error", bad);
    child.stdin.on("error", bad);
    child.stdout.on("error", bad);
    child.stderr.on("error", bad);
    child.stderr.on("data", (chunk) => { diagnostic = (diagnostic + chunk.toString()).slice(-65536); });
    child.stdout.on("data", (chunk) => {
        try {
            if (endpoint || pending.length + chunk.length > 65536)
                throw new Error("invalid browser startup frame");
            pending += chunk.toString("utf8");
            if (!pending.includes("\n"))
                return;
            const frame = JSON.parse(pending);
            if (typeof frame.wsEndpoint !== "string" || pending !== JSON.stringify({ wsEndpoint: frame.wsEndpoint }) + "\n")
                throw new Error("invalid browser startup frame");
            if (!localWsEndpoint(frame.wsEndpoint))
                throw new Error("invalid browser local WS endpoint");
            endpoint = frame.wsEndpoint;
            startupResolve();
        }
        catch (error) {
            bad(error);
        }
    });
    signal?.addEventListener("abort", aborted, { once: true });
    if (signal?.aborted)
        aborted();
    const observe = (rows) => {
        for (const row of rows) {
            if (owns(row)) {
                const old = escaped.get(row.pid);
                if (old && (old.birth !== row.birth || old.command !== row.command))
                    throw new Error("browser escaped owner identity changed");
                escaped.set(row.pid, row);
            }
            if (row.pid === row.group && (row.command.endsWith(" " + launchArgument) || row.command.includes(" " + launchArgument + " ")) ||
                row.command.includes(" --user-data-dir=" + directory + "/playwright_chromiumdev_profile-"))
                groups.add(row.group);
        }
    };
    const loop = async () => {
        while (!settled) {
            try {
                const startupEnded = pipesClosed;
                const rows = await browserRows();
                observe(rows);
                if (retiring) {
                    let groupAbsent = true;
                    for (const group of groups) {
                        try {
                            process.kill(-group, 0);
                            groupAbsent = false;
                            process.kill(-group, "SIGKILL");
                        }
                        catch (error) {
                            if (error.code !== "ESRCH")
                                throw error;
                        }
                    }
                    let escapedAbsent = true;
                    for (const [pid, owned] of escaped) {
                        const current = rows.find(row => row.pid === pid);
                        if (!current)
                            continue;
                        // Recycled PID is not ours. A changed identity is fail-stop, never kill.
                        escapedAbsent = false;
                        // macOS ps also falls back to (comm) during teardown before
                        // reporting Z. Missing argv is no kill authority, and not absence.
                        if (current.birth === owned.birth && (current.state.startsWith("Z") || /^\([^)]*\)$/.test(current.command)))
                            continue;
                        if (current.birth !== owned.birth || current.command !== owned.command)
                            throw new Error("browser escaped owner birth identity changed");
                        process.kill(pid, "SIGKILL");
                    }
                    // A post-pipe-close observation closes the startup discovery window:
                    // no launcher remains to create another private browser/handler.
                    // Successful startup qualification is NOT a cleanup prerequisite.
                    if (startupEnded && pipesClosed && groupAbsent && escapedAbsent && !observationFailure) {
                        await rm(directory, { recursive: true, force: true });
                        settled = true;
                        terminalResolve();
                        return;
                    }
                }
            }
            catch (error) {
                // Failed/ambiguous identity observation cannot release custody.
                // A transient read/probe error can be retried, identity ambiguity cannot.
                if (error instanceof Error && error.message.includes("identity changed"))
                    observationFailure = error;
            }
            if (retiring)
                await delay(25);
            else
                await new Promise(resolve => { const timer = setTimeout(resolve, HEALTHY_OBSERVATION_MS); wake = () => { clearTimeout(timer); resolve(); }; });
        }
    };
    void loop();
    try {
        // The supported API's timeout did not bound launchServer on the pinned
        // Mac contact. Our deadline initiates retirement; it NEVER proves absence.
        await timeout(startup, startupTimeoutMs, "browser owned startup deadline exceeded");
        signal?.throwIfAborted();
        if (child.exitCode !== null || child.signalCode !== null || retiring)
            throw new Error("browser owner closed during startup");
        observe(await browserRows());
        signal?.throwIfAborted();
        if (retiring)
            throw new Error("browser owner closed during startup");
        // Current pinned Mac Chromium starts two crashpad handlers. Only a live
        // successful startup must meet this topology before exposing its endpoint.
        if (process.platform === "darwin" && escaped.size !== 2) {
            observationFailure = new Error("unqualified Chromium crashpad startup topology");
            throw observationFailure;
        }
    }
    catch (error) {
        if (error instanceof Error && error.message.includes("identity changed"))
            observationFailure = error;
        retire();
        await terminal;
        throw error;
    }
    finally {
        signal?.removeEventListener("abort", aborted);
    }
    return { wsEndpoint: () => endpoint, process: () => child,
        isExited: () => settled, waitForExit: () => terminal,
        close: async () => {
            if (!pipesClosed && !child.stdin.writableEnded)
                child.stdin.end("close\n");
            // Chrome can take seconds or longer to exit gracefully. Past the deadline, retire: SIGKILL the owned groups.
            // The loop still witnesses absence before terminal resolves, so a forced close resolves rather than rejects.
            const forced = setTimeout(retire, BROWSER_CLOSE_DEADLINE_MS);
            try {
                await terminal;
            }
            finally {
                clearTimeout(forced);
            }
            if (closeFailure !== undefined)
                throw closeFailure;
        },
        kill: async () => { retire(); await terminal; } };
}
/** Setup uses exactly the renderer owner and its settlement boundary. */
export async function checkOwnedBrowser(executablePath, signal, nativeOwnerHelperPath) {
    signal.throwIfAborted();
    let owner, closing;
    const close = () => owner ? closing ??= stopBrowserOwner(owner, 3000, 5000) : undefined;
    const aborted = () => { void close()?.catch(() => undefined); };
    signal.addEventListener("abort", aborted, { once: true });
    try {
        owner = await launchOwnedBrowser(executablePath, nativeOwnerHelperPath, 15000, signal);
        signal.throwIfAborted();
        const client = await chromium().connect(owner.wsEndpoint(), { timeout: 15000 });
        const page = await client.newPage();
        await page.setContent("<title>not ready</title><script>document.title='pi-grasp ready'</script>", { timeout: 15000 });
        if (await page.title() !== "pi-grasp ready")
            throw new Error("Bundled browser did not render the readiness HTML title");
        signal.throwIfAborted();
    }
    catch (error) {
        signal.throwIfAborted();
        throw error;
    }
    finally {
        signal.removeEventListener("abort", aborted);
        // Setup cannot release component leases on unknown cleanup. Retry the
        // same owned boundary, not a new browser, until absence is established.
        if (owner) {
            for (;;) {
                try {
                    await close();
                    break;
                }
                catch {
                    closing = undefined;
                    await delay(250);
                }
            }
        }
    }
}
export function inspectWebRenderer(executablePath = browserExecutableAt()) {
    const manifest = JSON.parse(readFileSync(PLAYWRIGHT_PACKAGE, "utf8"));
    const playwrightVersion = String(manifest.version ?? "unknown");
    const chromiumExecutable = executablePath;
    return {
        playwrightVersion,
        chromiumExecutable,
        chromiumPresent: existsSync(chromiumExecutable),
        installCommand: INSTALL_COMMAND,
    };
}
export function assertWebRendererReady(readiness = inspectWebRenderer()) {
    if (readiness.chromiumPresent)
        return;
    throw new Error(`web_read requires Playwright ${readiness.playwrightVersion} Chromium at ${readiness.chromiumExecutable}; run: ${readiness.installCommand}`);
}
export class WebRuntime {
    executablePath;
    nativeOwnerHelperPath;
    budgets;
    instrumentation;
    publicClient;
    publicProxy;
    proxyUrl;
    server;
    browser;
    child;
    launchPromise;
    failureCleanup;
    activeContexts = new Set();
    activeReads = new Set();
    stopReason;
    stopPromise;
    constructor(budgets = {}, instrumentation, executablePath = browserExecutableAt(), nativeOwnerHelperPath) {
        this.executablePath = executablePath;
        this.nativeOwnerHelperPath = nativeOwnerHelperPath;
        assertWebRendererReady(inspectWebRenderer(executablePath));
        this.instrumentation = instrumentation;
        this.publicClient = new PublicWebClient(instrumentation?.publicWebTestPolicy);
        this.publicProxy = new PublicConnectProxy(this.publicClient.guard);
        this.budgets = {
            startupTimeoutMs: 15000,
            navigationTimeoutMs: NAVIGATION_TIMEOUT_MS,
            minimumDwellMs: MINIMUM_DWELL_MS,
            sampleIntervalMs: SAMPLE_INTERVAL_MS,
            stableWindowMs: STABLE_WINDOW_MS,
            acquisitionDeadlineMs: ACQUISITION_DEADLINE_MS,
            shutdownGraceMs: SHUTDOWN_GRACE_MS,
            processExitMs: PROCESS_EXIT_MS,
            ...budgets,
        };
    }
    fetch(target, init = {}) {
        if (this.stopReason) {
            return Promise.reject(new Error("web runtime is stopping"));
        }
        return this.publicClient.fetch(target, init);
    }
    render(url, signal) {
        if (this.stopReason) {
            return Promise.reject(new Error("web renderer is stopping"));
        }
        if (signal?.aborted)
            return Promise.reject(abortReason(signal));
        const read = this.performRender(url, signal);
        this.activeReads.add(read);
        void read
            .finally(() => this.activeReads.delete(read))
            .catch(() => undefined);
        return read;
    }
    capture(url, options, signal) {
        if (this.stopReason)
            return Promise.reject(new Error("web renderer is stopping"));
        if (signal?.aborted)
            return Promise.reject(abortReason(signal));
        const deadline = new AbortController();
        const timer = setTimeout(() => deadline.abort(new Error("visual_deadline: screenshot acquisition timed out")), this.budgets.acquisitionDeadlineMs);
        const combined = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
        const read = this.performRender(url, combined, options).finally(() => {
            clearTimeout(timer);
            this.activeReads.delete(read);
        });
        this.activeReads.add(read);
        return read;
    }
    stop() {
        this.stopPromise ??= this.finishStop().catch(error => { this.stopPromise = undefined; throw error; });
        return this.stopPromise;
    }
    hasLiveProcess() {
        return (this.activeReads.size > 0 || Boolean(this.launchPromise) || Boolean(this.child && !this.processHasExited()) ||
            this.publicProxy.hasLiveEffects());
    }
    async ensureBrowser() {
        if (this.stopReason)
            throw new Error("web renderer is stopping");
        if (this.server && this.child && (this.child.exitCode !== null || this.child.signalCode !== null) && !this.failureCleanup) {
            this.failureCleanup = this.cleanupTransportFailure();
            void this.failureCleanup.catch(() => undefined);
        }
        if (this.failureCleanup) {
            const cleanup = this.failureCleanup;
            try {
                await cleanup;
            }
            finally {
                if (this.failureCleanup === cleanup)
                    this.failureCleanup = undefined;
            }
        }
        this.checkLaunchAdmission();
        if (this.server && this.processHasExited())
            this.resetExitedRuntime();
        if (this.browser?.isConnected())
            return this.browser;
        if (!this.launchPromise) {
            if (this.child && !this.processHasExited()) {
                throw new Error("web renderer cannot relaunch before the prior browser process exits");
            }
            this.launchPromise = this.launch();
        }
        const launch = this.launchPromise;
        try {
            await launch;
        }
        finally {
            if (this.launchPromise === launch)
                this.launchPromise = undefined;
        }
        this.checkLaunchAdmission();
        if (!this.browser?.isConnected()) {
            throw new Error("web renderer launch completed without a live browser");
        }
        return this.browser;
    }
    checkLaunchAdmission() {
        if (this.stopReason)
            throw this.stopReason;
    }
    async launch() {
        this.proxyUrl ??= await this.publicProxy.start();
        this.checkLaunchAdmission();
        const server = await startOwnedBrowser(this.executablePath, this.nativeOwnerHelperPath, this.budgets.startupTimeoutMs, undefined, () => this.checkLaunchAdmission());
        this.server = server;
        this.child = server.process();
        try {
            await this.instrumentation?.pauseAt?.("launch");
            const browser = await chromium().connect(server.wsEndpoint(), {
                timeout: this.budgets.navigationTimeoutMs,
            });
            this.browser = browser;
            browser.on("disconnected", () => {
                if (this.stopReason || this.browser !== browser)
                    return;
                if (!this.failureCleanup) {
                    this.failureCleanup = this.cleanupTransportFailure();
                    void this.failureCleanup.catch(() => undefined);
                }
            });
        }
        catch (error) {
            const cleanupErrors = [error];
            try {
                await cleanTransportOwner(this.currentProcessOwner(), this.budgets.processExitMs);
            }
            catch (cleanupError) {
                cleanupErrors.push(cleanupError);
            }
            if (this.processHasExited())
                this.resetExitedRuntime();
            throw aggregate(cleanupErrors, "browser launch and cleanup failed");
        }
    }
    async cleanupTransportFailure() {
        try {
            await cleanTransportOwner(this.currentProcessOwner(), this.budgets.processExitMs);
        }
        finally {
            if (this.processHasExited())
                this.resetExitedRuntime();
        }
    }
    processHasExited() {
        return !this.server || this.server.isExited();
    }
    currentProcessOwner() {
        if (!this.server)
            throw new Error("browser process ownership is unavailable");
        return this.server;
    }
    resetExitedRuntime() {
        // Only owner settlement (group/escaped handlers/pipes or empty Job/pipes)
        // is terminal for every context; leader exit alone is never authority.
        this.activeContexts.clear();
        this.browser = undefined;
        this.server = undefined;
        this.child = undefined;
    }
    async performRender(url, signal, visual) {
        const started = Date.now();
        // Launch is shared runtime state. An aborted caller can stop waiting for it,
        // while the runtime remains responsible for the in-flight launch and its
        // eventual process cleanup.
        const browser = await abortable(this.ensureBrowser(), signal);
        throwIfAborted(signal);
        if (this.stopReason)
            throw new Error("web renderer is stopping");
        const proxyUrl = this.proxyUrl;
        if (!proxyUrl)
            throw new Error("web renderer proxy is unavailable");
        let context;
        let contextClose;
        const closeContext = () => {
            const ownedContext = context;
            if (!ownedContext)
                return Promise.resolve();
            // Store the one close operation so abort and read completion cannot make
            // this call relinquish its context before close is terminal.
            contextClose ??= Promise.resolve().then(() => ownedContext.close());
            return contextClose;
        };
        const aborted = () => {
            // Closing a fresh context cancels only this read's navigation/extraction.
            // Cleanup errors remain observed by the read's finally block below.
            void closeContext().catch(() => undefined);
        };
        signal?.addEventListener("abort", aborted, { once: true });
        try {
            context = await browser.newContext({
                acceptDownloads: false,
                ignoreHTTPSErrors: false,
                serviceWorkers: "block",
                proxy: { server: proxyUrl, bypass: "<-loopback>" },
                ...(visual ? { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 } : {}),
            });
            this.activeContexts.add(context);
            throwIfAborted(signal);
            let crash;
            await context.clearPermissions();
            throwIfAborted(signal);
            // Playwright can leave newPage pending after its context closes.
            // Abort the wait; the finally block still joins context teardown.
            const page = await abortable(context.newPage(), signal);
            page.on("crash", () => {
                crash = new Error("rendered page crashed");
            });
            page.on("download", (download) => {
                void download.cancel().catch(() => undefined);
            });
            const remaining = Math.max(1, this.budgets.acquisitionDeadlineMs - (Date.now() - started));
            const navigation = await page.goto(url, {
                waitUntil: "domcontentloaded",
                timeout: Math.min(this.budgets.navigationTimeoutMs, remaining),
            });
            const linkHeader = navigation?.headers()["link"];
            throwIfAborted(signal);
            assertPublicUrlShape(new URL(page.url()));
            await abortable(Promise.resolve(this.instrumentation?.pauseAt?.("extraction")), signal);
            throwIfAborted(signal);
            const domReady = Date.now();
            if (visual)
                return await this.capturePage(page, visual, signal);
            let previousFingerprint = "";
            let stableSince = domReady;
            let best;
            for (;;) {
                if (crash)
                    throw crash;
                if (this.stopReason)
                    throw new Error("web renderer stopped during read");
                throwIfAborted(signal);
                assertPublicUrlShape(new URL(page.url()));
                const visibleText = await page.locator("body").innerText();
                const semanticNodes = await page
                    .locator("p,h1,h2,h3,h4,h5,h6,li,article,pre,code,tr")
                    .count();
                const normalized = normalizedSemanticText(visibleText);
                if (normalized.length > (best?.usefulLength ?? 0)) {
                    best = { visibleText, html: await page.content(), usefulLength: normalized.length };
                }
                const fingerprint = createHash("sha256").update(`${normalized}\n${semanticNodes}`).digest("hex");
                if (fingerprint !== previousFingerprint) {
                    previousFingerprint = fingerprint;
                    stableSince = Date.now();
                }
                await abortable(Promise.resolve(this.instrumentation?.pauseAt?.("settle")), signal);
                throwIfAborted(signal);
                const now = Date.now();
                if (now - domReady >= this.budgets.minimumDwellMs &&
                    now - stableSince >= this.budgets.stableWindowMs) {
                    if (!normalized.length) {
                        throw new Error("rendered acquisition produced no useful content");
                    }
                    return {
                        finalUrl: page.url(),
                        html: await page.content(),
                        visibleText,
                        settled: true,
                        ...(linkHeader && navigation?.url() === page.url() ? { linkHeader } : {}),
                    };
                }
                if (now - started >= this.budgets.acquisitionDeadlineMs) {
                    if (!best) {
                        throw new Error("rendered acquisition deadline produced no useful content");
                    }
                    return {
                        finalUrl: page.url(),
                        html: best.html,
                        visibleText: best.visibleText,
                        settled: false,
                        ...(linkHeader && navigation?.url() === page.url() ? { linkHeader } : {}),
                        warning: "deadline_snapshot",
                    };
                }
                await page.waitForTimeout(Math.min(this.budgets.sampleIntervalMs, this.budgets.acquisitionDeadlineMs - (now - started)));
            }
        }
        finally {
            try {
                // A read settles only after its fresh context closes. On rejection the
                // context remains owned so root stop can close it or witness browser exit.
                if (context) {
                    await closeContext();
                    this.activeContexts.delete(context);
                }
            }
            finally {
                signal?.removeEventListener("abort", aborted);
            }
            throwIfAborted(signal);
        }
    }
    /** Visual success is independent of body text; the enclosing context owns timeout/cancellation. */
    async capturePage(page, options, signal) {
        const selector = options.selector;
        let element;
        try {
            if (selector) {
                // Native querySelectorAll takes a CSS string, not Playwright's multi-engine selector language.
                const handle = await page.waitForFunction((css) => {
                    const matches = document.querySelectorAll(css);
                    if (matches.length > 1)
                        throw new Error("visual_selector_ambiguous: selector must match exactly one element");
                    return matches[0] ?? false;
                }, selector, { timeout: this.budgets.navigationTimeoutMs }).catch((error) => {
                    if (error instanceof Error && error.name === "TimeoutError") {
                        throw new Error("visual_selector_missing: no element matched before the selector deadline", { cause: error });
                    }
                    throw error;
                });
                element = handle.asElement();
                if (!element) {
                    await handle.dispose();
                    throw new Error("visual_selector_missing: no element matched");
                }
                await element.waitForElementState("visible", { timeout: this.budgets.navigationTimeoutMs });
                await element.scrollIntoViewIfNeeded({ timeout: this.budgets.navigationTimeoutMs });
            }
            await page.waitForTimeout(options.wait_ms ?? 1000);
            throwIfAborted(signal);
            // Bound dimensions before asking Chromium to allocate the screenshot. Animations can
            // still change content; neither this wait nor text settling proves visual completeness.
            const region = element ? await element.boundingBox() : { x: 0, y: 0, ...page.viewportSize() };
            if (!region)
                throw new Error("visual_selector_missing: target is no longer visible");
            checkImageDimensions(Math.ceil(region.width), Math.ceil(region.height));
            // A fixed clip prevents a growing element from expanding allocation after the size check.
            const scroll = await page.evaluate(() => ({ x: scrollX, y: scrollY }));
            const x = region.x + scroll.x, y = region.y + scroll.y;
            const clip = { x: Math.max(0, x), y: Math.max(0, y), width: region.width + Math.min(0, x), height: region.height + Math.min(0, y) };
            checkImageDimensions(Math.ceil(clip.width), Math.ceil(clip.height));
            const bytes = await page.screenshot({ type: "png", ...(element ? { clip, fullPage: true } : { fullPage: false }), timeout: this.budgets.navigationTimeoutMs });
            throwIfAborted(signal);
            const finalUrl = page.url();
            assertPublicUrlShape(new URL(finalUrl));
            return { bytes, ...inspectImage(bytes), finalUrl, capturedAt: new Date().toISOString(), region: clip };
        }
        finally {
            await element?.dispose().catch(() => undefined);
        }
    }
    async finishStop() {
        this.stopReason ??= new Error("web renderer stopped during launch");
        // Waiting reads can clear these fields as they settle. Join the work owned at Stop.
        const pendingStartup = Promise.allSettled([this.launchPromise, this.failureCleanup]);
        const cleanupFailures = [];
        const reads = [...this.activeReads];
        await timeout(Promise.allSettled([...this.activeContexts].map((context) => context.close())), this.budgets.shutdownGraceMs, "browser contexts did not close before shutdown escalation").catch(() => undefined);
        await timeout(Promise.allSettled(reads), this.budgets.shutdownGraceMs, "rendered reads did not settle before shutdown escalation").catch(() => undefined);
        const [launch, recovery] = await pendingStartup;
        this.failureCleanup = undefined;
        if (launch.status === "rejected" && launch.reason !== this.stopReason)
            cleanupFailures.push(launch.reason);
        if (recovery.status === "rejected")
            cleanupFailures.push(recovery.reason);
        if (this.server) {
            try {
                await stopBrowserOwner(this.currentProcessOwner(), this.budgets.shutdownGraceMs, this.budgets.processExitMs);
            }
            catch (error) {
                cleanupFailures.push(error);
            }
        }
        if (!this.processHasExited()) {
            cleanupFailures.push(new Error(`browser process remained live after shutdown: ${String(this.child?.pid)}`));
        }
        try {
            await timeout(Promise.allSettled(reads), this.budgets.shutdownGraceMs, "rendered reads did not settle after browser exit");
        }
        catch (error) {
            cleanupFailures.push(error);
        }
        if (this.processHasExited())
            this.resetExitedRuntime();
        try {
            await this.publicProxy.stop();
        }
        catch (error) {
            cleanupFailures.push(error);
        }
        if (cleanupFailures.length > 0) {
            throw aggregate(cleanupFailures, "web renderer shutdown failed");
        }
    }
}

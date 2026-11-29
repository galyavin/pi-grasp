import { type ChildProcess } from "node:child_process";
import { type ScreenshotOptions, type VisualAcquisition, type VisualAcquirer } from "./media.js";
import { type PublicWebTestPolicy } from "./public-web.js";
export declare function browserExecutableAt(directory?: string): string;
export interface RenderedAcquisition {
    finalUrl: string;
    html: string;
    visibleText: string;
    settled: boolean;
    linkHeader?: string;
    warning?: "deadline_snapshot";
}
export interface RenderedAcquirer {
    render(url: string, signal?: AbortSignal): Promise<RenderedAcquisition>;
}
export interface WebRendererReadiness {
    playwrightVersion: string;
    chromiumExecutable: string;
    chromiumPresent: boolean;
    installCommand: string;
}
export interface WebRuntimeBudgets {
    startupTimeoutMs: number;
    navigationTimeoutMs: number;
    minimumDwellMs: number;
    sampleIntervalMs: number;
    stableWindowMs: number;
    acquisitionDeadlineMs: number;
    shutdownGraceMs: number;
    processExitMs: number;
}
type WebRuntimePhase = "launch" | "extraction" | "settle";
/** Internal deterministic phase barrier; production construction never sets it. */
interface WebRuntimeInstrumentation {
    pauseAt?(phase: WebRuntimePhase): Promise<void> | void;
    /** Controlled-fixture exception; production construction never supplies it. */
    publicWebTestPolicy?: PublicWebTestPolicy;
}
export interface BrowserProcessOwner {
    close(): Promise<void>;
    kill(): Promise<void>;
    isExited(): boolean;
    waitForExit(): Promise<void>;
}
/** Kill a transport-lost browser and independently witness process exit. */
export declare function cleanTransportOwner(owner: BrowserProcessOwner, processExitMs: number): Promise<void>;
/**
 * Gracefully close a browser owner, escalating to a hard kill whenever close
 * fails or does not produce a witnessed process exit. Terminality is checked
 * again after escalation; the caller may release ownership only after success.
 */
export declare function stopBrowserOwner(owner: BrowserProcessOwner, shutdownGraceMs: number, processExitMs: number): Promise<void>;
export interface OwnedBrowserServer extends BrowserProcessOwner {
    wsEndpoint(): string;
    process(): ChildProcess | null;
}
export declare function launchOwnedBrowser(executablePath: string, nativeOwnerHelperPath?: string, startupTimeoutMs?: number, signal?: AbortSignal): Promise<OwnedBrowserServer>;
/** Setup uses exactly the renderer owner and its settlement boundary. */
export declare function checkOwnedBrowser(executablePath: string, signal: AbortSignal, nativeOwnerHelperPath?: string): Promise<void>;
export declare function inspectWebRenderer(executablePath?: string): WebRendererReadiness;
export declare function assertWebRendererReady(readiness?: WebRendererReadiness): void;
export declare class WebRuntime implements RenderedAcquirer, VisualAcquirer {
    private readonly executablePath;
    private readonly nativeOwnerHelperPath?;
    private readonly budgets;
    private readonly instrumentation?;
    private readonly publicClient;
    private readonly publicProxy;
    private proxyUrl?;
    private server?;
    private browser?;
    private child?;
    private launchPromise?;
    private failureCleanup?;
    private readonly activeContexts;
    private readonly activeReads;
    private stopReason?;
    private stopPromise?;
    constructor(budgets?: Partial<WebRuntimeBudgets>, instrumentation?: WebRuntimeInstrumentation, executablePath?: string, nativeOwnerHelperPath?: string | undefined);
    fetch(target: string, init?: RequestInit): Promise<Response>;
    render(url: string, signal?: AbortSignal): Promise<RenderedAcquisition>;
    capture(url: string, options: ScreenshotOptions, signal?: AbortSignal): Promise<VisualAcquisition>;
    stop(): Promise<void>;
    hasLiveProcess(): boolean;
    private ensureBrowser;
    private checkLaunchAdmission;
    private launch;
    private cleanupTransportFailure;
    private processHasExited;
    private currentProcessOwner;
    private resetExitedRuntime;
    private performRender;
    /** Visual success is independent of body text; the enclosing context owns timeout/cancellation. */
    private capturePage;
    private finishStop;
}
export {};

import { createRequire } from "node:module";
import { join } from "node:path";
import { packageRoot } from "./runtime-paths.js";

const require = createRequire(import.meta.url);
const { platform, arch } = process;
interface NativeLocks {
	flockSync(fd: number, mode: "shnb" | "exnb" | "un"): void;
	createJob?(name: string): bigint;
	retireJob?(handle: bigint): boolean;
	closeJob?(handle: bigint): void;
}
let binding: NativeLocks | undefined;

export function nativeLockPath(): string {
	const musl = platform === "linux" && !(process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header.glibcVersionRuntime;
	return join(packageRoot(), "native", "prebuilds", `${platform}-${arch}${musl ? "-musl" : ""}.node`);
}

export function nativeLocks(): NativeLocks {
	try {
		return binding ??= require(nativeLockPath()) as NativeLocks;
	} catch (cause) {
		throw new Error(`Native file locking is unavailable on ${platform}/${arch}. This installation can still use web research.`, { cause });
	}
}

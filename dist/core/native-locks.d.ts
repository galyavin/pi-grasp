interface NativeLocks {
    flockSync(fd: number, mode: "shnb" | "exnb" | "un"): void;
    createJob?(name: string): bigint;
    retireJob?(handle: bigint): boolean;
    closeJob?(handle: bigint): void;
}
export declare function nativeLockPath(): string;
export declare function nativeLocks(): NativeLocks;
export {};

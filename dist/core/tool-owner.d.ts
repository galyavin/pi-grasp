import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
/** One owner per registration. Failed close never reopens tool admission. */
export declare function createToolOwner(cleanup?: Array<() => unknown | Promise<unknown>>, live?: () => boolean): {
    isQuiescent: () => boolean;
    wrap<T extends ToolDefinition<any, any>>(tool: T): T;
    shutdown(): Promise<void>;
};

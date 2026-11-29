import { expect, it, vi } from "vitest";
vi.mock("@earendil-works/pi-coding-agent", async importOriginal => ({
	...await importOriginal<typeof import("@earendil-works/pi-coding-agent")>(), VERSION: "1.1.0",
}));
import { registerStandaloneSearchTools } from "../src/host.js";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";

it("falls back to eager registration on older Pi even when lazy is requested", async () => {
	const tools: ToolDefinition<any, any>[] = [];
	const owner = registerStandaloneSearchTools({ registerTool: (tool: ToolDefinition<any, any>) => tools.push(tool), on() {} } as unknown as ExtensionAPI, { toolLoading: "lazy" });
	try {
		expect(tools).toHaveLength(8);
		expect(tools.some(tool => tool.defaultActive === false || tool.name === "load_research")).toBe(false);
	} finally { await owner.shutdown(); }
});

import { describe, expect, it } from "vitest";
import { useLazyResearchTools } from "../src/tool-loading.js";
import { registerSearchTools, registerStandaloneSearchTools } from "../src/host.js";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";

describe("research loading compatibility", () => {
	it("uses lazy loading only for stable Pi 1.6+ and validates configuration", () => {
		for (const version of ["1.1.0", "1.5.9", "1.6.0-rc.1", "unknown", ""]) expect(useLazyResearchTools("lazy", version)).toBe(false);
		for (const version of ["1.6.0", "1.6.1", "1.10.0", "1.6.0+local"]) {
			expect(useLazyResearchTools("lazy", version)).toBe(true);
			expect(useLazyResearchTools("eager", version)).toBe(false);
		}
		expect(() => useLazyResearchTools("typo" as never)).toThrow("toolLoading must be");
	});
	it("keeps SDK hosts eager, with standalone lazy by default and an explicit eager override", async () => {
		for (const mode of ["sdk", "standalone", "eager"] as const) {
			const tools: ToolDefinition<any, any>[] = [];
			const pi = { registerTool: (tool: ToolDefinition<any, any>) => tools.push(tool), on() {} } as unknown as ExtensionAPI;
			const owner = mode === "sdk" ? registerSearchTools(pi) : registerStandaloneSearchTools(pi, mode === "eager" ? { toolLoading: "eager" } : undefined);
			try {
				expect(tools).toHaveLength(mode === "standalone" ? 9 : 8);
				expect(tools.filter(tool => tool.defaultActive === false)).toHaveLength(mode === "standalone" ? 8 : 0);
				const selector = tools.find(tool => tool.name === "load_research");
				if (selector) {
					await owner.shutdown();
					await expect(selector.execute("closed", { names: ["web_read"] })).rejects.toThrow("shutting down");
				}
			} finally { await owner.shutdown(); }
		}
	});
});

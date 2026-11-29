import { defineTool, VERSION } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
/** Earlier Pi versions do not reliably restore tools activated during a chat. */
export function useLazyResearchTools(mode, version = VERSION) {
    if (mode !== "eager" && mode !== "lazy")
        throw new Error("toolLoading must be eager or lazy");
    const match = /^(\d+)\.(\d+)\.(\d+)(?:\+[\w.-]+)?$/.exec(version);
    return mode === "lazy" && !!match && (Number(match[1]) > 1 || Number(match[1]) === 1 && Number(match[2]) >= 6);
}
export function createResearchLoader(pi, tools) {
    const catalog = new Map(tools.map(tool => [tool.name, tool.promptSnippet ?? tool.label]));
    const description = "Load research tools by exact name, then call them normally on the next turn. Load tools needed together in one call, such as search and reading. Loading does not execute research. Existing tools stay active.";
    return defineTool({
        name: "load_research",
        label: "Load research tools",
        description,
        promptSnippet: "Load tools for web/GitHub research, images and retained documents",
        exposure: "model-only",
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        parameters: Type.Object({
            names: Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { minItems: 1, maxItems: tools.length, description: "Exact names from the available research tools listed above." }),
        }, { additionalProperties: false }),
        // Pi filters --tools/--exclude-tools before building this loadout. Keep the
        // catalog in the declaration, not a second copy in every tool result.
        prepareLoadout: loadout => ({ descriptions: {
                load_research: description + "\n\nAvailable research tools:\n" + (loadout.registered
                    .filter(tool => catalog.has(tool.name) && loadout.getExposure(tool.name) !== "hidden")
                    .map(tool => `- ${tool.name}: ${catalog.get(tool.name)}`).join("\n") || "None in this session."),
            } }),
        execute: async (_id, { names }, signal) => {
            signal?.throwIfAborted();
            if (!Array.isArray(names) || !names.length || names.length > catalog.size || names.some(name => typeof name !== "string")) {
                throw new Error(`Supply 1–${catalog.size} exact research tool names`);
            }
            const available = new Set(pi.getAllTools().filter(tool => catalog.has(tool.name) && tool.exposure !== "hidden").map(tool => tool.name));
            const requested = [...new Set(names)];
            const unavailable = requested.filter(name => !available.has(name));
            if (unavailable.length)
                throw new Error(`Research tools unavailable: ${unavailable.join(", ")}. No tools were loaded.`);
            const active = pi.getActiveTools();
            const loaded = requested.filter(name => !active.includes(name));
            if (loaded.length)
                pi.setActiveTools([...active, ...loaded]);
            const details = { loaded, already_active: requested.filter(name => active.includes(name)) };
            return { content: [{ type: "text", text: JSON.stringify(details) }], details };
        },
    });
}

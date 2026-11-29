import { type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
export type ResearchToolLoading = "eager" | "lazy";
/** Earlier Pi versions do not reliably restore tools activated during a chat. */
export declare function useLazyResearchTools(mode: ResearchToolLoading, version?: string): boolean;
export declare function createResearchLoader(pi: ExtensionAPI, tools: readonly ToolDefinition<any, any>[]): ToolDefinition<Type.TObject<{
    names: Type.TArray<Type.TString>;
}>, {
    loaded: string[];
    already_active: string[];
}, any> & ToolDefinition<any, any, any>;

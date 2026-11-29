import { Type } from "typebox";
import { type VisualAcquirer } from "./media.js";
export declare function createWebViewTool(renderer?: VisualAcquirer, fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>): import("@earendil-works/pi-coding-agent").ToolDefinition<Type.TObject<{
    url: Type.TString;
    mode: Type.TEnum<["image", "screenshot"]>;
    selector: Type.TOptional<Type.TString>;
    wait_ms: Type.TOptional<Type.TInteger>;
}>, unknown, any> & import("@earendil-works/pi-coding-agent").ToolDefinition<any, any, any>;

import { isAbsolute } from "node:path";

const helper = process.env.PI_GRASP_NATIVE_OWNER_HELPER_PATH;
if (process.platform === "win32" && (!helper || !isAbsolute(helper))) throw new Error("Windows research tests require PI_GRASP_NATIVE_OWNER_HELPER_PATH with an absolute path to the supplied native owner helper.");
export const testNativeOwner = process.platform === "win32" ? { nativeOwnerHelperPath: helper! } : {};

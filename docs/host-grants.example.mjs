// Checkout entry point: load this instead of the ordinary package extension.
// pi --no-extensions -e /absolute/path/pi-grasp/docs/host-grants.example.mjs
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { registerSearchTools } from "../dist/core/host.js";
import { runtimePaths } from "../dist/core/runtime-paths.js";
import { inspectWebRenderer } from "../dist/core/web-runtime.js";

export default function searchToolsWithGrants(pi) {
  const credentials = {};
  for (const [provider, name] of [
    ["exa", "EXA_API_KEY"], ["tavily", "TAVILY_API_KEY"],
    ["brave", "BRAVE_API_KEY"], ["parallel", "PARALLEL_API_KEY"],
    ["diffbot", "DIFFBOT_API_TOKEN"], ["brightdata", "BRIGHTDATA_API_KEY"],
  ]) if (process.env[name]) credentials[provider] = () => process.env[name];
  const paths = runtimePaths();
  const browser = inspectWebRenderer();
  const helper = process.env.PI_GRASP_NATIVE_OWNER_HELPER_PATH;
  const nativeOwner = process.platform !== "win32" ? {}
    : helper && isAbsolute(helper) && existsSync(helper) ? { nativeOwnerHelperPath: helper } : undefined;
  return registerSearchTools(pi, {
    search: {
      credentials,
      allowDuckDuckGo: true,
      brightdataZone: process.env.BRIGHTDATA_SERP_ZONE || undefined,
      usageLog: process.env.PI_GRASP_USAGE_LOG || undefined,
    },
    githubToken: () => process.env.PI_GRASP_GITHUB_PUBLIC_TOKEN || undefined,
    ...(process.env.PI_GRASP_X_BEARER_TOKEN ? {
      x: {
        credential: () => process.env.PI_GRASP_X_BEARER_TOKEN,
        fullArchive: process.env.PI_GRASP_X_FULL_ARCHIVE === "1",
      },
    } : {}),
    ...(credentials.exa ? {
      exaRead: { endpoint: "https://api.exa.ai/contents", credential: credentials.exa },
    } : {}),
    ...(nativeOwner && browser.chromiumPresent ? { browser: { executablePath: browser.chromiumExecutable, ...nativeOwner } } : {}),
    ...(nativeOwner && existsSync(paths.python) ? { documents: { pythonExecutable: paths.python, workerPath: paths.worker, ...nativeOwner } } : {}),
  });
}

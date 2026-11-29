# Host embedding

For SDK hosts that bind [pi-grasp](../README.md) with fixed grants. See also [host integration](host-integration.md).

## Embedding in an isolated Pi host

`pi-grasp/host` exports `registerSearchTools(pi, configuration)` and its types. An isolated host must register it explicitly; installation in a personal Pi profile alone does not activate it there.

An explicit configuration disables omitted paid providers, Exa acquisition, browser, PDF runtimes and the retained document library, regardless of later environment changes. `search.allowDuckDuckGo:true` separately admits keyless fallback. GitHub uses only the supplied `githubToken` resolver, if any. Credential resolvers must read only their admitted external source; never serialize their results. Public provider endpoints default to fixed URLs; overrides require verified HTTPS and public addresses. The separate embedding client accepts HTTP loopback only. `search.usageLog` names the host-only usage log (plain Pi: `PI_GRASP_USAGE_LOG`).

```ts
import { registerSearchTools } from "pi-grasp/host";

const research = registerSearchTools(pi, {
  search: {
    credentials: { exa: () => process.env.TASK_EXA_KEY },
    allowDuckDuckGo: false,
  },
  // Separate optional grants:
  // x: { credential: () => process.env.TASK_X_BEARER, fullArchive: false },
  // exaRead: { endpoint: "https://api.exa.ai/contents", credential: () => process.env.TASK_EXA_KEY },
  // browser: { executablePath: "/retained/chromium/.../chrome" },
  // documents: { pythonExecutable: "/retained/venv/bin/python" },
  // On Windows, give each configured browser/documents runtime an absolute nativeOwnerHelperPath.
  // documentLibrary: {
  //   localRoots: ["/absolute/path/to/books"], // explicit local-file grant
  //   directory: "/retained/research-documents", maxBytes: 512_000_000,
  //   allowedViews: ["text", "ocr", "structure", "semantic"], // optional; denies visual indexing/search
  //   embedding: { endpoint: "http://127.0.0.1:19877", profile: "pinned-model-runtime", dimensions: 768 },
  // },
});

// During teardown, after use:
await research.shutdown();
if (!research.isQuiescent()) throw new Error("Research resources remain owned");
```

With an explicit configuration, the host registers five research tools, or eight when granted `documentLibrary`; lazy loading adds the selector without broadening those grants. The embedding client requires its separate loopback endpoint/profile. The host owns captured configuration, tool grants, durable evidence and its final outcome. The package owns acquisition, extraction, session snapshots and its processes. Join the returned owner directly on normal exit, cancellation and failed session construction: Pi can report handler errors without rejecting event emission. Cleanup rejection remains a failure even when quiescent. Retry failed cleanup while keeping new calls closed; retain ownership while `isQuiescent()` is false.

`documentLibrary.allowedViews` is optional frozen execution authority over `text`, `ocr`, `structure`, `semantic` and `visual` preparation/search views, not an encoder capability probe. Omission preserves ordinary-Pi defaults. Saved request-key reuse checks the recorded views under the store lock before cached coverage, source acquisition, rendering or embedding; cached vectors do not authorize use. `semantic` also governs hybrid search (including its default and lexical fallback); `visual` governs image-vector indexing/retrieval, not original evidence image attachments. Literal/lexical reads remain available with the text view. The endpoint client enforces the same authority before HTTP, including typed image requests. Optional `embedding.allowedViews` can further narrow the client; host configuration intersects it with library authority, never broadens it. Grants are copied, are not part of vector identity, and are never recovered from saved data. Exported host types include `DocumentView`, `DocumentWorkerConfig`, `DocumentLibraryConfiguration` and `LocalEmbeddingConfiguration`.

Supplied browser/PDF paths bypass the standalone cache. Hosts that freeze task state must retain and verify native assets separately; Python's base interpreter and OS libraries remain qualified prerequisites. `pi-grasp/runtime` exports `runtimePaths()` and `pi-grasp/renderer` exports `inspectWebRenderer()` for provisioning/inspection. Discovery does not grant use; a newer installation does not preserve an older task's captured runtime.

## Network and browser boundaries

Direct reads reject URL credentials and private-network destinations. Node acquisition pins public addresses and verifies TLS with explicit standard roots; credentialed requests reject **every redirect**. `web_search` and native social reads also reject every redirect to enforce their shared request allowance. General Node public reads reject HTTPS-to-HTTP redirects. Explicitly configured hosts also reject ambient proxy routing and custom/disabled TLS trust.

Browser contexts follow Chromium redirects without enforcing the same downgrade restriction. Page JavaScript may issue additional requests, including POSTs. Browser admission covers automatic/explicit reads, crawl reads and screenshots; it provides neither read-only behavior nor a request-count guarantee. Remote provider acquisition is controlled by that provider and is not locally observable.

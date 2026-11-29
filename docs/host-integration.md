# Owned document workers and frozen views: host integration

This records the package ownership contract for hosts that embed it. Source tests do not establish native Windows qualification.

## Native helper contract

Standalone Windows x64 defaults to the helper in this package. Pi creates two private Jobs before starting the helper. The helper attaches to its lifetime Job and closes its temporary handle before launching any worker. Pi holds the lifetime handle, so Pi's death terminates the helper and descendants. The helper starts the workload in the second Job and emits the finite-worker receipts below. After helper exit and pipe closure, Pi can terminate and query both Jobs through its retained handles, even without a receipt. A failed query retains custody. The packaged owner is meant for the finite worker protocol and does not implement streaming or named recovery commands.

The rest of this section documents the explicit external host ABI.

Bound Windows hosts must supply an absolute `DocumentWorkerConfig.nativeOwnerHelperPath`, including for retained-file and offline layout operations. `ResearchConfiguration.documents` carries it unchanged. Select and verify the helper from current installation resources. [Standalone Windows helper configuration](setup.md#windows-native-owner-helper).

Windows browser startup, retained PDF reads, and short PDF inputs above 1 MiB first call the helper with `--private-scratch` and empty stdin. The helper must create a private, empty `pi-grasp-scratch-<UUIDv4>` directory directly under canonical `LOCALAPPDATA`, then exit zero with one UTF-8 JSON object on stdout, optionally followed by LF. The parent accepts at most 65,536 bytes of stdout.

```json
{"version":1,"ok":true,"path":"C:\\Users\\example\\AppData\\Local\\pi-grasp-scratch-12345678-1234-4234-8234-123456789abc"}
```

The parent checks the canonical physical directory, joins the helper's pipes, and takes custody only after a valid receipt. An unconfirmed creation can leave an empty directory behind. The helper owns Windows ACL setup.

The helper is spawned with only `--run` in argv and a minimal helper environment. Its first stdin LF JSON frame is:

```ts
{ executable, args, cwd, env, jobId, input } // absolute executable/cwd; fresh lowercase UUIDv4
```

This package uses finite input, not streaming mode: the current helper closes child stdin after launch input, while its own control pipe stays open. Private launch data includes child environment values; it is never saved or put in helper argv. The entire launch frame including LF is capped at **2 MiB**, and this consumer caps decoded initial input at **1 MiB**. No stream controls are used to transfer large PDFs.

The full `MAX_PDF_BYTES = 20_000_000` limit is preserved. Above 1 MiB, `extract` creates an owned physical temporary directory outside immutable package/source storage (0700) and an exclusive, no-follow `input.pdf` (0600). It contains **only source bytes**, not environment or selected credentials. The owner supplies `--private-input`, exact length and SHA-256 in the private child launch args, with that directory as `cwd`; the current Python worker independently checks cwd, permissions on POSIX, regular/single-link identity, bounds, replacement/mutation and digest before the unchanged finite extraction path. Neither Task nor agent supplies this path. Scratch/input survive cancellation, invalid receipts and failed joins and are removed only after actual empty acknowledgement plus helper pipes/close. Small finite input remains private base64. Retained-source (128 MB), page/text/OCR/render, layout and PNG/output bounds remain independent and unchanged.

Raw child stdout is capped at 12,000,000 bytes (or a smaller configured limit). Helper stderr is exclusively LF JSON:

- `{op:"stderr", data:<canonical base64>}` for child diagnostics, at most 32 KiB decoded per envelope;
- one final exact `{op:"settled", activeProcesses:0, exitCode:<uint32|null>}`;
- standardized `{version:1, ok:false, error:{code,message}}` safe failure frames (not receipts).

Frames must be valid UTF-8, at most 65,536 bytes excluding LF, without CR, duplicate keys or additional fields. Aggregate decoded child stderr is capped at 65,536 bytes (or a smaller configured limit). Duplicate receipts, trailing frames/partial frames, malformed/noncanonical base64, negative exit codes and nonempty receipts invalidate settlement. Child stderr must be enveloped by the helper; neither child stream may forge authority.

The native implementation must atomically assign the suspended child to the no-breakaway, kill-on-close named Job `Local\\PiGrasp-work-<jobId>` before starting it, terminate descendants even when the leader exits successfully, observe the Job empty, and join child pipes before emitting settlement. The parent waits for helper pipes/close as well as its receipt.

Cancellation/deadline/output overflow sends LF `{op:"cancel"}` and closes control; control EOF must cancel. If the helper remains wedged for one second, the parent terminates it. Closing a helper is not a Job-absence witness. A missing/invalid receipt or crash launches the same explicit helper with `--join-job`, supplying only private LF `{jobId}` on stdin. The join command is only an exact named observation; only a witnessed empty Job can emit the same final receipt on stderr. **Named absence remains UNKNOWN and supplies no receipt**, including after failed launch or helper crash. Neither name nor leader/PID disappearance establishes emptiness. Failed joins retry with bounded streams/deadlines; ownership remains unknown until witnessed empty. The package intentionally keeps promises, global worker admission, library locks and caller-owned source/scratch resources pending during unknown cleanup. The host must not time out shutdown and then delete these resources or report quiescence.

POSIX workers retain the detached process-group absence boundary. A successful leader/pipes close still retires descendants; `EPERM` is unknown, not absence.

## Host mapping

A host adapter supplies authority and current resources. This package enforces the resulting grants.

1. `hasVisualSearchGrant(admitted)` runs **before cloning** the binding. Its WeakMap grant is frozen Task authority, independent of projection availability, saved coverage and encoder capability.
2. `documentLibrary.allowedViews` includes text/OCR/structure, semantic only with a selected embedding binding, and visual only with that grant. The host passes `encoder.configuration` directly. The package checks requested and saved-key views under its store owner before cache or endpoint effects. Ungranted visual search/image encoding and semantic/hybrid fallback are denied; original page images remain a separate evidence-reading capability.
3. Protected tool registration retains `defineTool` normalization, masking and per-call credential snapshots. `startResearchEmbedding` retains encoder ownership and direct transport checks. There is no duplicate host catalogue reader or text-only forwarding proxy.
4. On Windows, browser and document workers receive `nativeOwnerPath()` from verified current installation resources. Document interpreter/layout bindings remain explicit. Neither package derives a sibling helper nor accepts executable resources from Task records or ambient host settings.
5. Quiescence requires both the research owner and encoder to settle. Shutdown joins both, aggregates failures and runs on `session_shutdown`; failed registration shuts down the newly created encoder. A settled Pi promise alone does not prove cleanup.
6. The host chooses the usage log path. If the resolved log path is inside the project or a granted path (document storage and local roots, executables, or credential configuration files), the host keeps research enabled and displays “usage records are inside this project; the agent can read them”. The package applies its [file and directory checks](../src/usage-log.ts). The host displays the `search.onUsageNotice` string on failure and clears it on `null`. Configuration and binding failures use “The research tools are not configured correctly on this host.” for the model, with details in the operator widget and logs. See the [usage record contract](setup.md#host-usage-log).

Package source changes must pass isolated build/test and exact archive adoption before host consumption; generated modules/types and pins come from that process. Native Windows acceptance remains separate: witness assignment-before-start, no-breakaway descendants, leader-exit retirement, kill-on-close, helper crash/exact-Job join, pipe joining, receipt non-spoofability and private scratch permissions.

## Witnessed test boundaries

`test/document-native-owner.test.ts` uses macOS transport doubles with scripted Windows frames, cancellation, helper crashes, failed exact-job joins, admission retention and a real private document-store/source lock. It also witnesses a <2 MiB launch for exactly 20,000,000 source bytes, real current Python private-input/main consumption with only PDF decoding substituted, unchanged source contents and receipt-gated deletion. `test/document-worker-input.test.py` directly witnesses real POSIX permissions, identity/replacement checks and the exact 20 MB full-input boundary. It creates no native Windows Job and proves no Windows kernel behavior, including Windows temporary-file ACL privacy. Actual Windows acceptance must witness the private directory/file boundary as well as native Job settlement. `test/document-worker.test.ts` and the layout ownership tests exercise real macOS process groups. `test/document-view-authority.test.ts` exercises real private catalogues/vectors, registered tools and a real loopback HTTP encoder fixture (not a live model), including denial before endpoint effects and preservation of default image capability. Test-owned stores, servers and process/mock owners are joined before removal.

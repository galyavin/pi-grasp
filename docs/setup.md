# Setup details

Optional runtimes, storage, recovery, routing and the host usage log for [pi-grasp](../README.md).

### Windows native owner helper

Windows x64 support is **experimental**: its binaries are cross-built and have not been qualified on native Windows.

Standalone Windows x64 selects the bundled helper by default. Set `browser.nativeOwnerHelperPath` or `documents.nativeOwnerHelperPath` to an absolute override in the profile. The browser also checks `PI_GRASP_NATIVE_OWNER_HELPER_PATH` when its profile field is omitted. PDF checks that variable only when the profile has no `documents` object. Bound SDK hosts supply an absolute helper path for each granted runtime. The bundled helper is cross-built and awaits native Windows qualification. The [worker protocol](host-integration.md) covers scratch privacy, cancellation and Job retirement.

## Retained document storage

Each installation path has its own library under `pi-grasp/research-documents` in `~/Library/Application Support` on macOS, `%LOCALAPPDATA%` on Windows, or `$XDG_DATA_HOME` (default `~/.local/share`) on Linux. To retain the library when changing installation paths, set `PI_GRASP_DOCUMENT_STORE_DIR` or `documentLibrary.directory` to its absolute path.


## Update and recover

Close Pi instances using the package before updating dependencies or rebuilding/removing runtimes.

- Managed Git: `pi update <source>` or `pi update --extensions`, in the intended profile/project. **Bare `pi update` updates Pi itself.** Unset `PI_OFFLINE` for an intentional network update.
- Local clone: pull the desired revision, then run `npm ci --omit=dev --legacy-peer-deps`.
- Archive: replace package files at the same installation path, then run that dependency command.

Updates reuse installed runtimes when dependencies match. If a matching runtime is missing after an update, run `npm run runtime:restore` from the installed package to restore opted-in runtimes. Rolling back dependency versions can reuse a surviving verified generation for those versions.

Use `npm run install:documents -- --rebuild` or `npm run install:chromium -- --rebuild` to replace a damaged runtime. Changing `PYTHON` also builds a new candidate. The working selection stays in place until the replacement passes its checks. If an older package-local runtime has no saved opt-in, rerun its feature installer.

## Provider rotation

When admitted, DuckDuckGo starts alongside one eligible credentialed request for the first query. DuckDuckGo searches the variants serially. A denial, error, or response with no locally admitted URLs triggers one credentialed attempt for the affected variant if it has none. After eight seconds, variants still waiting for DuckDuckGo can start recovery. Late DuckDuckGo results are merged through the shared 20-second deadline. When the host disables DuckDuckGo, each variant can go straight to a credentialed provider.

Each call allows one credentialed attempt per variant and one replacement shared across the call. The router gives uncovered variants their first attempts before using the replacement. A structured empty answer ends recovery for that variant. With three variants, the router sends one credentialed request if DuckDuckGo covers them all, three if DuckDuckGo denies them all and the credentialed attempts succeed, and at most four. These counts measure requests. Providers account for credits according to their own plans.

The rotation order is Exa, Tavily, Brave, Parallel, Diffbot, Bright Data. The first assignment picks its starting point among eligible providers using an offset derived from the Pi session ID (or first tool call ID when unavailable) and UTC day. Each assignment advances the tool instance's in-memory cursor. A rejected credential or exhausted quota immediately blocks new requests on that credential. After 24 hours, a single real query can test it when selected again. Success restores eligibility, a renewed quota or credential failure restarts the 24-hour interval, and an inconclusive attempt delays recheck by 15 minutes. Credential replacement restores eligibility. Caller cancellation and late successes from before a block leave the block in place. An otherwise eligible provider stays in rotation after a transient failure.

The explicit host diagnostic `probeSearchReadiness` sends a test query to each configured provider and retries transient failures once by default. Credentialed probes can consume quota. It reports `ready` when any admitted backend answers and lists healthy credentialed candidates in `selected` in rotation order.

For X, load the [optional host entry example](host-grants.example.mjs) using its opening command. It registers the five web and GitHub tools and admits `PI_GRASP_X_BEARER_TOKEN`. Set `PI_GRASP_X_FULL_ARCHIVE=1` to allow archive queries. On Windows the example grants installed browser and PDF runtimes only with an absolute existing `PI_GRASP_NATIVE_OWNER_HELPER_PATH`.

## Optional structured PDF evidence

Prepare `views:["structure"]` on selected pages to recover tables, captions and layout through a configured local Docling worker. Add `"semantic"` to index both native and retained structured units with EG2. Structure processing receives one page per preparation call; follow `more` to continue. Each cold parser invocation receives a fresh call budget. A failed parser unit is recorded until an explicit retry; preparation never installs packages or downloads models.

Structured search hits use the same `anchor` and ready-to-use `read` input; their address carries `view:"structure"`. A structured anchor cannot combine with `pages`, `text_method`, `offset`, `end_offset`, `metadata` or `context:"page"`; read neighboring page text and inventory in separate calls. It can combine with `include_images:true` for the original page or a same-page `region`. The shared character budget covers the object and recovered headers, local headings, captions and notes; follow each needed `next_read`. Long components remain separately readable even when only an excerpt is included in embedding input. `metadata:"full"` lists bounded structure inventories and references. Old cited revisions survive parser-profile changes and index eviction; `release` invalidates them.

Logical body order adds inferred page-local heading context without removing furniture or internal picture text from the retained inventory. The default parser has flat heading levels; this does not establish a full section hierarchy. Unresolved membership stays unresolved. Search favors the nearest supported heading within the existing context allowance, preserves body/header access and binds vectors to the exact input. Heading evidence appears in `related_parts` with `relation:"section"` and its own anchor; assembled search previews are navigation context, not a single quotation. Outline-only titles remain metadata rather than guessed passage context. Recovering all retained parts does not establish complete document context. After upgrading, use a new preparation key with `views:["structure","semantic"]` to obtain local context and rebuild affected vectors. Semantic-only preparation indexes native text and selected retained structure without creating a new layout; exact inputs reuse existing vectors. Evidence and old citations remain readable.

Structure is inferred, native-text-based extraction. It can miss tables, notes, symbols or associations, or merge distinct rows; processing/index coverage does not certify semantic completeness. Scans retain the explicit OCR/original-image route. Verify consequential cell values, units and notation against the original. `include_images:true` accepts `region:{page,bbox:[left,top,right,bottom],unit:"pdf_canvas_top_left"}` for a detailed crop in displayed-page coordinates, after the PDF's page rotation. Canvas units normally correspond to points; physical dimensions are not certified. Crops do not establish that surrounding qualifications were inspected. Text-only Pi models receive an explicit image omission. Frozen local trials recovered useful grids and captions but showed no page-recall gain; two tables contained merged rows. Use this optional view for source-guided reading, with native text and original images as independent evidence.

Set up the optional runtime separately (CPython 3.12; qualified Docling 2.126.0):

```sh
python3.12 -m venv /absolute/path/docling-env
/absolute/path/docling-env/bin/python -m pip install docling==2.126.0 pypdfium2==5.13.0
/absolute/path/docling-env/bin/docling-tools models download \
  --output-dir /absolute/path/docling-models layout tableformer
export PI_GRASP_LAYOUT_PYTHON=/absolute/path/docling-env/bin/python
export PI_GRASP_LAYOUT_MODELS=/absolute/path/docling-models
export PI_GRASP_LAYOUT_PROFILE=your-layout-and-table-weights_runtime-revision
```

Change the declared profile when model files or runtime change, and use a new preparation key for the new profile. Explicit hosts instead grant `documents.layout:{pythonExecutable,artifactsPath,profile}`; they do not inherit these environment variables. Missing dependencies block requested structure preparation while retained native evidence remains readable. Keep this environment and its models outside the managed runtime cache; their setup owner handles updates, verification and removal. `runtime:check`/`runtime:restore` do not verify or update Docling. The document-store quota accounts for extracted evidence and indexes, not runtimes or model weights.

## Local EG2 setup

The extension connects to an existing **llama.cpp embedding server**; it does not download models, start a server or own that server's lifetime. Use a llama.cpp build that supports the GGUF architecture. The sandbox qualified [Unsloth EG2 GGUF](https://huggingface.co/unsloth/embeddinggemma-2-GGUF) **UD-Q4_K_XL** with its matching Q8 vision projection on macOS ARM64. This is a trial configuration, not a bundled or default quantization; other combinations require separate verification.

Start your admitted files on loopback, for example:

```sh
llama-server -m /absolute/path/model.gguf --mmproj /absolute/path/mmproj.gguf \
  --embedding --pooling mean --host 127.0.0.1 --port 19877 \
  -c 8192 --batch-size 8192 --ubatch-size 8192 --parallel 1
export PI_GRASP_EMBEDDING_URL=http://127.0.0.1:19877
export PI_GRASP_EMBEDDING_PROFILE=weights-revision_quant_projection-revision_runtime-revision
export PI_GRASP_DOCUMENT_STORE_DIR=/absolute/path/research-documents
```

Use a dedicated store directory, mode 0700 on POSIX. The projection is needed for visual indexing. Native text and literal/lexical search work without an embedding server. Restart Pi after setting its launching environment. The profile must identify the actual weights, quantization, projection and runtime: change it when these change. The extension adds task/chunk formatting and vector dimensions to index identity; it cannot inspect the server's loaded weights. The server must return 768 values per vector; explicit hosts can select 128, 256 or 512 dimensions through client-side truncation and normalization.

Similarity nominates a location; it does not verify a claim. Exact page navigation handles positional questions such as “the final example.” Inspect critical visuals and read qualifications beyond the nominated passage.

## Host usage log

Set `PI_GRASP_USAGE_LOG` in standalone Pi or `search.usageLog` in an explicit host to record provider usage as best-effort JSONL. Keep the file outside the project and every model-granted path. New files use mode 0600 on POSIX. The writer checks the directory and its parent, rejects linked or replaced files, and reports `usage records are unavailable` through `search.onUsageNotice` when the log becomes unwritable. The [writer implementation](../src/usage-log.ts) documents platform-specific path checks and their limits.

One line per record, `v:1`:

- `type:"lane"`: one backend request slot with `call_id`, `backend`, `kind` (`paid`, `keyless` or `discussion`), `query_index`, `round` (1 for a first attempt, 2 for a replacement), `sent`, `outcome`, `candidate_count`, `admitted_count`, and `ms`. `sent` marks dispatch and is cleared if all attempts were refused before a connection was attempted. The outcome is `answered`, `answered_empty`, `refused`, `failed`, or `timed_out`. A queued keyless request that missed the deadline has `sent:false`. When present, `failure`, `health`, `cause`, and `source_truncated` explain the lane outcome.
- `type:"read_fallback"`: one paid fallback page read by `web_read` (`tool:"web_read"`, `backend:"exa"`, `kind:"paid"`, `sent`, `outcome` (`answered`, `failed`), `ms`, and `failure` when present).
- `type:"search"` records the outcome after routing begins. Fields: `ok`, `mode` (`web` or `discussion`), `queries`, `fanout` (the first selection, in order), `fanout_ms` (from the start of the call until every paid lane, refills included, had settled), `wall_ms` (the whole call), and, for a web search, the coverage line: `paid_answered` (answered credentialed requests), `slots_refilled` (0 or 1), `ddg_outcome` (the keyless lane's outcome, or `off`), `empty_answers`, `total_ms`, `ddg_ms`, and `short:true` when a query was unavailable or fully filtered; then `coverage_limited`, `results`, `distinct_urls`, `distinct_hosts`, and `per_query`: for each query `paid_results`, `keyless_results`, `keyless_present`, `paid_only`, `admitted_with_keyless`, `admitted_paid_only`. `ok:false` means no lane answered (the caller saw only the generic message) or the call ended early; `reason` then says `aborted`, `error`, `no_backend` or `all_blocked`.

Count `lane` and `read_fallback` records with `kind:"paid"` and `sent:true`, grouped by `backend`, to measure credentialed requests. Calls that fail validation or are already cancelled can exit before logging. Cancellation after a send still records the attempt. Missing configuration or failed writes leave gaps in the count.

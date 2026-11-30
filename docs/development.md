# Development

## Develop and verify

Install development dependencies from a checkout with `npm ci`. Tests that launch Chromium or Python need the [managed runtimes](../README.md#optional-runtimes). Tests supporting external runtimes accept absolute `PI_GRASP_TEST_PYTHON` and `PI_GRASP_TEST_BROWSER` paths; some PDF integration tests still skip unless this checkout's managed Python exists. Docling and EG2 tests use fixtures.

```sh
npm run build
npm run check
npm test
git diff --check
```

`npm test` runs Vitest against `src/`, then Node integration tests against generated `dist/core/` if Vitest passes. `npm run check` type-checks source and verifies the generated package. For native-test timing failures, isolate the affected file or run `npx vitest run --fileParallelism=false`, then `node scripts/test-node.mjs`. A passing serial run does not resolve a concurrency failure; report both outcomes.

For focused checks, use `npx vitest run test/tool-loading.test.ts test/tool-loading-legacy.test.ts` plus `node --test test/tool-loading-pi.test.mjs` for loading, exclusions and session restoration. Routing/readiness fixtures are in `test/web-search.test.ts` and `test/search-readiness.test.ts`; HN evidence journeys are in `test/evidence-journey.test.ts`. On POSIX, run `python3 -B test/document-worker-input.test.py` for private PDF input checks.

`npm run test:packed` installs the production archive with the pinned Pi version. Pass `-- --archive /absolute/package.tgz` to check an existing archive. `npm run test:lifecycle` exercises Git install, update, explicit optional runtime setup and restoration, retained evidence reuse, removal and reinstall. Pass `-- --core-only` for Git install, retained text, removal and reinstall without browser or PDF prerequisites. `PI_GRASP_TEST_PI_ROOT` selects a separately installed Pi. Set `PI_GRASP_TEST_LIVE_WEB=1` to add live keyless search and static reading. Both checks use temporary profiles. On a native Windows x64 host, run `node --test test/windows-bundled-owner.test.mjs` alongside the full lifecycle test. See [native builds](../native/README.md) for reproducing the checked-in binaries.

| Source | Responsibility |
| --- | --- |
| `extensions/index.js`, `src/host.ts`, `src/tool-loading.ts`, `src/tool-owner.ts` | Pi entry, host configuration, lazy tool loading and shutdown ownership. |
| `src/web.ts`, `src/github.ts`, `src/web-crawl.ts`, `src/web-visual.ts` | Tool schemas and orchestration. |
| `src/document-tools.ts`, `src/document-library.ts`, `src/document-input.ts`, `src/document-embedding.ts` | Document tools, persistent evidence/indexes, local-file admission and the loopback embedding client. |
| `src/document-layout.ts`, `python/document_layout.py` | Structure schema, anchored search units and optional offline Docling conversion. |
| `src/public-web.ts`, `src/provider-http.ts`, `src/web-runtime.ts` | Network policy, credentialed transport and owned Chromium. |
| `src/acquisition.ts`, `src/reddit-source.ts`, `src/x-source.ts` | Shared request allowance, Reddit records and optional official X acquisition. |
| `src/hn-source.ts`, `src/html-body.ts`, `src/source-records.ts` | Public HN index search/native HTML reads, shared HTML conversion and record/quote attribution. |
| `src/documents.ts`, `src/document-focus.ts`, `src/read-presentation.ts`, `src/date-evidence.ts` | Snapshot retention/selection, provider date evidence and presentation. |
| `src/html-content.ts`, `src/relevance.ts`, `src/page-metadata.ts`, `src/media.ts`, `src/declared-links.ts`, `src/sitemaps.ts` | Extraction, shared lexical ranking, page metadata and link/media discovery. |
| `src/github-read.ts`, `src/github-files.ts`, `src/document-worker.ts`, `python/` | Structured GitHub and PDF/OCR acquisition. |
| `src/runtime-paths.ts`, `scripts/runtime-setup.mjs`, `scripts/runtime-readiness.mjs`, `scripts/runtimes.mjs` | Runtime selection, setup, readiness and cleanup. |
| `src/document-store-paths.ts` | Durable library default. |
| `src/native-locks.ts`, `src/windows-owner.ts`, `native/` | Prebuilt locking and Windows process ownership. |
| `src/usage-log.ts` | Local provider usage records. |

Run `npm run build` after changing bundled source, Python, setup scripts or runtime dependencies. Commit the regenerated `dist/core/` because Pi loads it from Git installs. Add new bundled modules to `scripts/sync-core.mjs`. For C or Go changes, [rebuild the prebuilds first](../native/README.md). After changing `python/requirements.txt`, run `npm run install:documents` before checking PDF behavior.

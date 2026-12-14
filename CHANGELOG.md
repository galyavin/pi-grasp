# Changelog

All notable changes to pi-grasp. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [0.4.8]

### Fixed

- `web_read` accepts a repeated `document_id` or `max_chars` that matches the continuation cursor. Conflicting values still fail.
- Unfinished sequential reads show `remaining_chars` before the text so readers can see how much of the selected range is left. Excerpts and pages with skipped blocks omit this count.

## [0.4.7]

### Changed

- `web_search` says that `query` counts toward the limit of 3 when a call sends `query` plus 3 `queries` (4 in total). The old message, "Supply 1 to 3 unique nonempty queries", did not say so; a real session sent 4 and had to guess why it failed.

## [0.4.6]

### Changed

- Image reads clean up a refused response only before reading it; the shared reader already cleans up its own failures, so a failed read is no longer disposed and cancelled twice. Results and error messages are unchanged.

## [0.4.5]

### Changed

- Image reads drop a duplicate stream check left over from 0.4.4. Results and error messages are unchanged.

## [0.4.4]

### Changed

- Every response body (web pages, PDFs, search providers, sitemaps, images, GitHub, X and local embeddings) is now read by one size-capped reader, and every secret redaction goes through one function. Results and error messages are unchanged. Cancelling a read now also interrupts a download that is waiting for data, and a sitemap read that is cancelled midway fails instead of returning a partial file.

## [0.4.3]

### Changed

- Pi starts about 135 ms faster: the browser library now loads on the first render instead of at startup.
- `web_crawl` in map mode sizes its listed links in one pass; before, it re-measured the whole result for every link, which slowed large `max_total_chars` budgets.

## [0.4.2]

### Fixed

- `web_search` with both `query` and `queries`: `query` now leads even when `queries` also contains it, as documented; before, it kept its place in `queries`.

## [0.4.1]

Publishes the 0.4.0 changes below; the 0.4.0 tag was never published because a browser test timed out on the release runner.

### Fixed

- A browser test no longer assumes the first page load finishes within 500 ms.

## [0.4.0]

### Added

- `web_read` on a PDF: when a read leaves pages out and the retained library is available, the result's `pdf.whole_document` names the route for the whole file (`document_prepare`, then `document_search` and `document_read`), which needs no further download.

### Changed

- `web_search` accepts `query` and `queries` together: `query` leads, a repeated query counts once, and the total stays at most three. It was refused before.
- `web_read` messages name the next step: `render` on a file download such as a PDF says to read the URL without `render`; `pages` with `render:"always"` says a PDF is read without render; `document_id` with `render`, `pages` or `content_mode` says a snapshot holds only what its read returned.
- The host usage log records `fallback did not retrieve the requested source` when the paid read fallback could not fetch a page, instead of `fallback returned no unique result for the requested URL`.
- README: DuckDuckGo often refuses automated searches; set a search key for regular work.

## [0.3.0]

### Changed

- A healthy browser's processes are checked every 5 seconds instead of every 25 ms, which cuts idle CPU use; closing still checks every 25 ms.
- `probeSearchReadiness` probes DuckDuckGo at the same time as the credentialed providers.
- PDF page work copies the retained file in 1 MiB blocks instead of 64 KB blocks.
- `runtime:clean` keeps runtime directories from older releases that did not record runtime generations, and lists them as preserved instead of deleting some of them.
- The release workflow runs only on version tags.

### Removed

- **Breaking for SDK hosts:** the `exaApiKey`, `tavilyApiKey`, `braveApiKey`, `parallelApiKey`, `diffbotApiKey` and `brightdataApiKey` options and the tools' own environment-variable fallback (including `BRIGHTDATA_SERP_ZONE`). Keys reach the tools only through `credentials` resolvers; `probeSearchReadiness` now requires `credentials` (pass `{}` for a keyless check). Standalone Pi still reads the same environment variables.
- Unreachable code: the Reddit Atom-feed read path, unused section search and leftover semantic-search wiring.

## [0.2.1]

### Fixed

- Bound browser close time: a browser that has not exited 5 seconds after close is force-stopped, so close no longer hangs.
- README: plainer requirements and credentials wording; semantic search (EG2) named in full.

## [0.2.0]

First public release, under the MIT License.

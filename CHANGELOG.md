# Changelog

All notable changes to pi-grasp. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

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

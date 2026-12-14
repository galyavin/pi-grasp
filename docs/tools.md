# Using the tools

Tool loading and per-tool arguments for [pi-grasp](../README.md). Examples are tool arguments; the schemas and validators listed in [development](development.md#develop-and-verify) give full parameter limits.

## Tool loading

Loading changes which tools Pi exposes. Runtime installers are separate. An unavailable or excluded name rejects the entire list. Existing tools keep their order, and loading the same names again leaves the selection intact. Pi restores the selection on resume, branch navigation and reload. Older supported Pi versions and prereleases load tools eagerly.

For a known research job, preload its tools before the first model request to avoid a later tool-set change and possible prompt-cache miss:

```sh
pi --tools +web_search,+web_read,+web_crawl
```

Use additive `+` modifiers and retain the job's existing `--exclude-tools` rules. To omit the selector after preloading, add `load_research` to those exclusions. A replacement allowlist can remove unrelated extension tools, including history recall after compaction. Existing profile `defaultTools` additions such as `+web_search` still preload those tools; remove the research additions to use the smaller default in new chats. Saved chats retain their selections.

To keep all research tools active, set `"toolLoading":"eager"` in `~/.pi/agent/pi-grasp.json` (or the selected Pi agent directory). `registerSearchTools` SDK hosts remain eager by default; they can opt in with `toolLoading:"lazy"`. No host's unrelated tools are reset.

## `web_search`

```json
{"queries":["retry semantics","idempotency concurrency exceptions"],"include_domains":["docs.stripe.com"],"freshness":"month","limit":8,"max_chars":8000}
```

Supply one `query` or up to three distinct `queries`, strongest standalone formulation first. Sent together, `query` leads and the total stays at most three. The host handles [provider rotation](setup.md#provider-rotation) and merges results by URL. Domain filters include subdomains and are enforced locally. `freshness` asks for recency filtering. Declared dates remain unverified.

For web search, `coverage:"limited"` means at least one query received no backend answer. Discussion search also reports limited coverage when an acquisition lane does not answer. For a batch, `query_issues` gives the zero-based index and status of each affected variant. `unavailable` means no backend answered, and `filtered` means returned candidates were all excluded locally. If every attempt fails, the caller sees `search is temporarily unavailable; retry after N s`, using the shortest explicit `Retry-After` in that call or 30 seconds by default. If no backend can be routed, it sees `search is unavailable here`. Discussion searches retain their six-request allowance and report `acquisition_requests` and `acquisition_limit`.

`limit` caps unique URLs/native item IDs (default 8, maximum 25); `snippet_chars` caps the combined text of each result's primary and additional snippets, and `max_chars` caps serialized search data (`details` and its text payload), not the complete Pi result wrapper; content/details duplication adds delivery cost. The caller owns aggregate budgets across tool calls. Truncation is explicit. Distinct observations keep their query index and rank; URL aliases of a Reddit comment, X post or HN item share one result without erasing differing excerpts. Numeric HN fragments identify their exact comment; separate comments, stories and linked articles remain separate. Multiple observations of one record are not independent corroboration. A returned `document_id` expands retained search excerpts without another search; it is not a fetched page. Check snapshot `source_truncated` for retained capture loss, and `storage_unavailable` when no snapshot could be retained.

`source_context` retains observed item IDs, kinds, representations, authors, native author IDs and parent/thread/reference relationships, including when a generic provider is first in a merged result. Its `source_indices` refer to the result's zero-based `sources` entries, or its sole observation. Conflicting observations remain separate. Context is optional enrichment after URL admission; `source_context_omitted:true` reports omitted preview context. Expand the retained `document_id` when available. Missing fields do not identify an author, and context preservation adds no acquisition requests.

`date_evidence` retains the declarations a search result carried: raw value, meaning (`published`, `modified` or `unspecified`) and optional narrow ISO parsing. The backend's own field spelling is not exposed: `field` is `published` for an established publication date and `date` for any other date-like declaration. Exa `publishedDate` and Parallel `publish_date` have established publication meaning. Tavily `published_date` and Brave `page_age` can mean publication or update, so remain `unspecified`; other date-like fields are also unspecified. Conflicts remain separate. Missing dates do not exclude a source. Acquisition time never substitutes for publication. Preview dates cannot displace admitted URLs: `date_evidence_omitted:true` means expand the retained snapshot if available. `truncated` marks a clipped declaration; `collection_truncated` signals that capture stopped at the 16-declaration limit per observation, without counting omitted dates. Snapshot expansion cannot restore clipped or uncaptured declarations.

Discussions are explicit and public. Set `discussions` to search one discussion site instead of the open web (never combined with web results):

```json
{"query":"tagged unions Effect","discussions":{"platform":"reddit","type":"comments","subreddit":"typescript","pages":2},"freshness":"month"}
```

`discussions.type` chooses posts (default) or comments for Reddit; `subreddit` is optional. `discussions.pages` accepts 1–3, defaulting to one, within the shared six-request allowance. Comment freshness filtering may be ineffective; top-level `coverage_verified:false` preserves that uncertainty. Native markup can change or be blocked; these failures read as the generic unavailable message. Public Reddit requests are spaced and honor `Retry-After` cooldowns; no proxy or alternate search is selected automatically.

X requires the separate host grant below and `discussions:{"platform":"x"}`; without the grant the tool says only `X discussions are unavailable here`; for a month/year window without `fullArchive` it adds `for freshness month or year`, so the caller can narrow the window. Query text passes unchanged to the official API, including topic text, `from:handle` and `@mention`. Day/week use recent search; month/year require `fullArchive:true` and actual API access. `discussions.pages` is bounded as above. Returned excerpts can use extended post text. Coverage, source version and completeness remain unverified. The package bounds requests, deadline and response bytes; account access, pricing and spending caps remain with the host.

HN indexed search is a `discussions` platform and is public:

```json
{"query":"idempotency","discussions":{"platform":"hn","type":"comments","pages":2},"freshness":"month"}
```

`discussions.type` chooses `stories` (default) or `comments`; `discussions.pages` accepts 1–3, within the shared allowance. The public Algolia HN index receives the original query and a requested creation-time window. Returned URLs identify the discussion item; domain restrictions apply to that URL, rather than its external article. No points threshold, title-only matching, native enrichment or replacement is added. A genuine empty response is an empty result; a refused or failed index reads as the generic unavailable message; the index can be unavailable or change format.

Retained `hn_index` bodies use the same HTML quote/link/code preparation as native HN reads, preserving qualifications and mixed-language text. `created_at` and established epoch-seconds `created_at_i` are index-declared item publication evidence; conflicts stay separate. `updated_at` remains unspecified, because an index update does not establish an authored-body edit. A recent comment does not date its original story or article. Expand the search snapshot and separately read the exact native item when needed; changed or unavailable native bodies do not erase the earlier index observation. Index ranking, repeated observations and successful extraction do not establish relevance, truth or completeness.

## `web_read`

```json
{"url":"https://example.com/guide","max_chars":5000}
```

Choose `url`, `document_id`, `cursor` or `source_id`. URL reads acquire anew; session IDs navigate captured text. Pass `next_cursor` as `{"cursor":"<next_cursor>"}` **alone** to continue the same selection and budget. Repeating `document_id` or `max_chars` is accepted only if each matches the saved read.

For unfinished sequential reads, `remaining_chars` counts UTF-16 units after this page within the selected snapshot range. Excerpt searches and pages with skipped blocks omit the count. Check `omitted_spans` and source warnings separately. Finishing the range does not establish that the whole source was read.

The retained-source route requires `source_id`, accepts native anchors and returns `next_anchor`; selected pages, prepared OCR, inventory and images also work locally. Use [document_read](#reusable-papers-and-books) for unified native/structured anchors and ready-to-use `next_read` calls. `render`, `ocr` and `content_mode` require a URL.

| URL/session snapshot selection; choose one mode | Meaning |
| --- | --- |
| `find` | Match section headings; unavailable for literal file/map snapshots. |
| `find_text` | Literal body matches; optionally `case_sensitive:true`. |
| `focus` | Budget strongest lexical passages first, with bounded neighboring context; display each response in source order. |
| `offset`, `end_offset` | Canonical UTF-16 offsets; end exclusive. |
| `start_line`, `end_line` | One-based inclusive lines in literal GitHub files or retained map text; start required. |

For URL/session snapshots, `max_chars` bounds body text in UTF-16 code units, excluding metadata (500–200,000; default 40,000). Selection extracts source spans without rewriting prose or running a compression model. Inspect `spans`, `line_spans` and `omitted_spans`: code/table blocks, including captions, are atomic and need a budget large enough to fit; blocks above the maximum remain undeliverable. Use the [retained document reader](#reusable-papers-and-books) for bounded reading of large documents. Sequential prose windows prefer sentence boundaries, falling back to character cuts for oversized sentences. Literal files retain their syntax and offsets.

Focus selects at most 100 passages. `matches` counts scored passages; `selected_matches`, `selection_limit` and `selection_truncated` expose the cutoff. Continuations can return earlier source regions after stronger later matches, without repeating selected spans. `truncated:false` means selection exhaustion, not evidence completeness. Lexical selection and main-content extraction can omit qualifications; expand consequential evidence before relying on it.

Chinese focus matches each contiguous run of Han characters in the query literally, including embedded matches and their original offsets in long passages. Mixed Latin terms keep the existing word matching. This focus rule does not change the shared tokenizer or crawl ranking.

Default Reddit permalinks and HN item URLs return exact records with bounded context; host-granted X status reads use the official API. Native reads share six requests and a 20-second deadline, cap each response at 4 MB and retain at most 200 record observations. Failures do not trigger automatic browser or host fallback. Explicit `content_mode` (`main` or `full`), `pages` or `render:"always"` selects general acquisition; `render:"auto"` keeps native routing.

Reddit combines native fragments and complementary Atom observations for the exact post/comment, available ancestors and bounded returned replies. An absent target is an error; other records never substitute for it. Atom's flat records do not establish parentage; native and Atom differences remain visible.

HN uses official HTML at `news.ycombinator.com/item?id=...`; a numeric fragment selects that comment. It separates posts/comments from layout tables and prioritizes the target and available ancestors before incidental replies. An exact target whose body/title was not returned fails explicitly. `article_urls` and document links keep external articles separate; read them explicitly. Indexed HN search is separately and explicitly selected with `discussions:{"platform":"hn"}`.

Native views expose `target_available`, `target_selected` and missing context; coverage remains partial. HN also reports `missing_parent_ids`, `missing_thread_ids`, `source_truncated` and context failures. Each selected record's `attribution` retains identity, observed author/date/relationships and source/output spans across focus, offsets and cursors. Reddit quotation spans and explicit HN HTML blockquotes are annotated. HN literal/italic quotation indicators remain unclassified, code stays distinct, and date declarations retain raw values without an assumed timezone. A target's metadata does not identify other excerpts. `target_selected` can include labels and does not prove the whole body was displayed; inspect authored text, quotation spans and `omitted_spans` before relying on the view.

HTML prefers main content. Use `full_document_id` when available for omitted regions, or acquire with `content_mode:"full"` to bypass main selection and the GitHub adapter. Offsets quote canonical extracted text in the specified snapshot, not raw HTML; main/full snapshots have independent coordinates.

A fresh HTML read with default content selection can use the full snapshot when an explicit selector has zero main-content matches. The returned ID, spans and cursor identify the snapshot that supplied the match.

Outlines and figure references have separate preview limits; continuations omit repeated previews. `metadata_omitted` names fields expandable without body text or another acquisition. Use only these two fields:

```json
{"document_id":"<document_id>","metadata":"full"}
```

Outline labels may end in an ellipsis. Compacted `media.items` retain indexed captions/alternative text; metadata expansion restores retained URLs/selectors. `preview_truncated` and `references_omitted` describe preview omissions, and `media.retained_items` counts stored references. In contrast, `outline_truncated` and `media.truncated` mark capture losses that expansion cannot recover. Full metadata bypasses preview limits and can exceed the body budget. Figures are never fetched implicitly.

`page_metadata` retains attributed title, author and date declarations as unverified source claims, separate from acquisition time. Missing fields do not prove absence. Presentation limits bound serialized characters; they are not model-token or image budgets. Snapshot expiry applies to metadata expansion too.

Default `render:"auto"` may use Chromium for sparse/challenged HTML or HTTP 403/429. A core-only installation handles adequate static content but cannot complete browser recovery. Use `render:"always"` when substantial static text still omits needed content. Browser execution has the [capabilities described below](embedding.md#network-and-browser-boundaries).

GitHub issues/PRs expose structured discussion and patches; `find:"Diff: filename"` selects a patch, not a complete file. Repository/tree/blob URLs resolve a commit and return listings or literal UTF-8 files with `commit_sha`, `blob_sha` and line mappings. Compare `blob_sha` with a search hit's `search_blob_sha`; use a full commit permalink for ambiguous refs. API limits, omissions and any public-HTML fallback are marked.

Pi can make one Exa Contents request after an eligible direct-read failure, such as a timeout, HTTP 5xx, or recoverable block. Standalone Pi uses its admitted `EXA_API_KEY`. SDK hosts grant `exaRead` separately. The fallback can consume quota and returns `acquisition:"fallback"` on success. Policy refusals, cancellation, missing pages, native social URLs, crawl reads, and requests for page selection, OCR, images or `content_mode` skip this fallback. A failed fallback request reports the direct error; the host usage log records `fallback did not retrieve the requested source` when the provider could not fetch the page either. A successful fallback snapshot supports normal text navigation. Check the original source to verify freshness, version or layout.

## Reusable papers and books

Prepare exactly one `file`, `url` or retained `source_id` under a new `request_key`. Preparation defaults to `views:["text"]`; requested enrichments also prepare native text within the same page scope. Its returned `source_id` goes into `document_search.source_ids` and unanchored page/inventory reads; an anchored read already contains its source ID. The store survives Pi sessions, retaining source bytes separately from disposable vectors. Local and public PDFs admit up to 128 MB/10,000 pages; HTML/text up to 4 MB, under a default 512 MB disk quota. Admission does not guarantee that every document fits or parses correctly. Native text uses bounded UTF-16 fragments; empty scans do not silently invoke OCR.

```json
{"request_key":"mamba-paper-v2","url":"https://arxiv.org/pdf/2312.00752v2","views":["text"],"max_units":128}
```

This text-only preparation needs the PDF runtime, but no embedding server. After configuring EG2, add `"semantic"` to the views under a new key, using the retained `source_id` to avoid another download.

Local files use an absolute path on the machine running Pi. The standalone extension admits files under its captured working directory by default. Set `PI_GRASP_DOCUMENT_ROOTS` to permitted absolute directories (colon-separated on macOS/Linux, semicolon-separated on Windows); an empty value disables local import. Explicit hosts grant `documentLibrary.localRoots` and do not inherit this environment setting. A library-storage grant alone does not authorize local files. Symlinks resolving outside granted roots are refused. The importer checks for observable file changes during capture; it does not lock the original file or provide an OS filesystem sandbox.

```json
{"request_key":"book-page-450","file":"/absolute/path/to/books/book.pdf","pages":[450],"views":["text"]}
```

A new key with a file/URL captures current bytes; `source_id` reuses a saved version. Once capture commits, resuming uses that copy even if the original moves, changes or disappears. Identical bytes reuse retained identity; changed bytes get a new source ID. `acquired_at` stays the first capture time; origins list observed locations. `representation_origin` identifies the origin used for derived HTML links/metadata. EPUB/DOCX are unsupported.

`pages` fixes a preparation to 1–256 selected PDF positions. Omit it for whole-document preparation. A known-page question needs only its selected text or OCR; an unknown location can justify whole-document semantic work. Both routes retain the complete original file. Changing pages/views, or the profile used for vector work, requires another key; committed work is reused. `complete` applies to `requested_scope` and `requested_views`.

Choose the key before the first call. Follow `status:"more"` with `{"action":"resume","request_key":"mamba-paper-v2"}`; committed work resumes without another download, including after a lost first response. `blocked` reports failures: correct their cause before requesting `retry_failed:true`. A failed model call pauses its affected indexing view until that explicit retry; source text and other eligible views remain usable. Each call performs bounded foreground work, with a 60-second work deadline and per-operation cleanup. There is no background indexer.

`available_coverage` is derived from saved data: complete/partial/missing/empty page ranges for native text, OCR, structure, semantic text/OCR/structure and visual indexes under their active profiles. Range lists are bounded and report `ranges_omitted`; `document_read({source_id,metadata:"full",pages:[450]})` inspects a selected page's extraction and semantic availability. `search_scan` and `visited_pages` describe the actual call, separately from that available coverage. Empty extraction does not establish absence of visible text. Retrieved passages enter Pi's configured reasoning model; local embedding alone does not make question answering local.

Search explicit `source_ids` with `mode:"literal"`, `"lexical"`, `"semantic"`, `"hybrid"` (default) or `"visual"`. Literal/lexical search needs no model. Hybrid reports a lexical fallback when the query model fails; semantic/visual fallback requires `lexical_fallback:true`. Returned `mode` records the request; `retrieval_methods` lists nonempty ranking streams used for the returned results, excluding discarded scores. An empty list does not establish absence of relevant evidence. Search does not fetch, parse, OCR or index documents. Check retained coverage and `search_scan` before interpreting a missing result. Searches use a 20-second scan budget and at most 20,000 candidate blocks; literal mode stops at the result limit. A stopped scan reports its reason. Lexical/hybrid queries support at most 64 distinct literal Han units; use literal or semantic mode for larger queries. Ranking yields between bounded batches so cancellation can proceed. Compare works by searching each source separately.

For `document_search`, replace `<source_id>` with the ID returned by preparation:

```json
{"source_ids":["<source_id>"],"query":"input-dependent state transitions","mode":"lexical","limit":5}
```

Explicit lexical fallback also searches passages without semantic vectors or text on pages without visual vectors. Primary retrieval gets first use of the scan deadline. Results that include fallback hits identify retrieval per hit.

Use any hit's `read` input unchanged with `document_read`; native and structured hits also accept `document_read({anchor})` without a separate source ID. Visual hits select pages and images instead. For native neighboring text, use `document_read({anchor,context:"passage",max_chars:5000})`. Native `end_offset` sets a hard end; `anchor.end` guides passage context. Follow `next_read` unchanged on the main passage, `additional_pages` or `related_parts`: it advances without restarting context and preserves the character budget and any explicit end bound. No `next_read` means that read range is finished, not that extraction or research is complete.

Document reads share `max_chars` across selected pages or recovered structure parts (500–200,000 UTF-16 units, default 40,000), excluding metadata and images. Page reads prefer nonempty native text, then already prepared OCR; `text_method:"text"` or `"ocr"` selects explicitly. Anchors preserve their exact revision and cannot combine with `text_method`, `pages` or `metadata`. Reading never creates OCR. PDF positions are one-based and can differ from printed labels; verify a printed label against observed pages. Select `pages` with `source_id` for original page text; each has its own anchor. Use `include_images:true` with 1–3 pages to inspect original equations/tables/diagrams without OCR. Request the `ocr` view explicitly for scanned text. Text and OCR revisions stay separate. `metadata:"full"` exposes the retained inventory, scientific declarations and observed HTML figure references. PDF outline extraction is optional and may be incomplete.

`document_prepare({action:"inspect",filter:"book name",limit:20})` finds retained sources by title, filename or origin and reports recovery keys, scopes and disk use. Follow its `next` input for pagination ordered by source ID; newly added earlier IDs require restarting the listing. Multiple versions remain explicit candidates; a stored path does not prove that the file still has those contents. `evict_index` with `source_id` frees derived vectors while preserving source text, cited structure revisions and anchors. `release` removes the source and visibly invalidates its anchors and recovery keys. No automatic source eviction occurs. Maintenance can replace one bounded manifest to permit release after the quota is lowered; ordinary work includes temporary bytes in its quota checks. Keep stores in private directories. The kernel releases current file locks when their handles close. The [default store](setup.md#retained-document-storage) lives in persistent application data. `runtime:clean` preserves it. Private-file opening and directory sync were qualified on macOS; Windows ACL enforcement and power-loss durability remain unqualified. Back up consequential sources; this local store is not an archival guarantee.

## Short URL PDF reads

Requires the optional document runtime. Text reads select the first 20 pages by default. OCR normally runs only on pages with no extracted text; a partial text layer can conceal scanned content. Force it on 1–20 explicit pages with a fresh URL read:

```json
{"url":"https://example.com/report.pdf","pages":[8],"ocr":"always","max_chars":6000}
```

For tables, diagrams or equations, add `include_images:true` with **1–3 explicit pages**, optionally alongside forced OCR. Both options require direct URL acquisition and cannot combine with `render:"always"`; forced OCR also excludes `content_mode`. Compare `pdf.source_sha256` across reads because the URL can change. This short-read path does not retain PDF bytes, so each URL read downloads the file again. When a read leaves pages out and the retained library is available, `pdf.whole_document` names the route for the whole file; use `document_prepare` for reusable research sources.

Inspect per-page methods, warnings and `visual.omitted_pages`; text/OCR can misread characters and layout. Images are bounded to 8 million pixels/page and 3 MB total PNG bytes. A text-only model receives an explicit image omission. This URL path admits at most 20 MB/1,000 source pages, with at most 20 selected text pages and a 60-second worker deadline. Workers are not an OS sandbox or hard memory limit.

## `web_view`

```json
{"url":"https://example.com/chart.png","mode":"image"}
```

Direct mode accepts static PNG/JPEG/WebP. For canvas, SVG or a page region, use Chromium:

```json
{"url":"https://example.com/report","mode":"screenshot","selector":"#chart","wait_ms":1000}
```

Omit `selector` for a 1280×900 viewport; otherwise use native CSS matching exactly one visible main-document element. Iframe/shadow-root traversal and interaction are unsupported. Screenshot-only `wait_ms` is 0–5,000 (default 1,000); it does not establish rendering completeness. Each call acquires anew, requires an image-capable model and returns source/time/dimensions/image hash without a replay ID. Limits: two active calls, a 20-second acquisition deadline, 3 MB encoded bytes and 8 million pixels per image.

## `web_crawl`

| Mode | Arguments and behavior |
| --- | --- |
| `discover` | One `url` or `document_id`; list links, sitemap entries and declared API/documentation links. Continue with the same ID/filters and `offset: next_offset`. |
| `map` | One site `url` or known `sitemap_url`; read robots/sitemap manifests, never their listed content pages. Retain the map as JSONL for `web_read` navigation. |
| `read` | `urls` containing up to eight selected URLs, optionally with common `focus`. |
| `crawl` | A seed `url` and `focus`, optionally `path_prefix`, `max_pages` and `max_depth`; defaults five attempts/depth two, maxima twelve/three. |

```json
{"mode":"crawl","url":"https://example.com/guide","focus":"retry and rate limits","max_pages":5,"max_depth":2,"max_total_chars":16000}
```

`same_origin:true` is the default for URL scope; search snapshots have no single origin. Scope filtering is not a network boundary: off-origin redirects can be fetched before being discarded/reported. Declared API links require explicit reading and are never automatically crawled. Publisher dates remain unverified.

Focused crawls filter by scope and collapse fragment aliases before ranking destinations for the bounded frontier. Pending destinations can be displaced by a stronger link. Discovery of a retained page still uses its original captured references, including fragments.

Maps/batches/crawls share one active admission and a 120-second deadline; batches/crawls use concurrency two. `max_total_chars` bounds serialized JSON, excluding the host envelope and images. An `output_omitted` row preserves source identity, warnings, partiality, versions, failure details and snapshot availability: expand its body through `document_id`, or retained metadata through `metadata:"full"`. Essential metadata that cannot fit causes an explicit failure. Inspect truncation, per-source status/retention and stop reasons, including `storage_limit`. Failed attempts consume budget; a stopped or exhausted crawl does not establish completeness.

## `github_search`

```json
{"legs":[{"id":"repos","scope":"repositories","query":"pdf extraction language:Python","sort":"stars","result_limit":5}]}
```

Use 1–3 legs with `id`, `scope` and `query`. Scopes are `repositories`, `code`, `issues` and `pull_requests`. All searches are public; queries reject visibility, issue/PR type and sort qualifiers. Select type/order through the scope/sort fields. Code search requires the public-only token and a search term beyond qualifiers; it covers the default branch. Inspect each leg's status, coverage and `next_page`.

## Snapshot and image lifetime

Session `document_id`/cursor snapshots from `web_search`, URL `web_read` and `web_crawl` share limits of 16 documents, 32 MB of accounted source storage and 20,000 blocks/document. Later acquisitions can evict them. They expire on eviction or session shutdown and are not restored by Pi history; expiry fails without refetching. This is not a total-process RAM limit. Research `source_id`/anchor evidence instead uses the persistent document store described above.

Snapshots retain text, not image bytes. Pi owns image attachment/history handling and may resize or filter images; attachment does not prove model visibility. ID/cursor reads never replay images. Persist consequential evidence in ordinary artifacts or host-owned storage for use across Resume.

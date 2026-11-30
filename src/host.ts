import { createGitHubSearchRuntime } from "./github.js";
import { createGitHubReader } from "./github-read.js";
import { PublicWebClient } from "./public-web.js";
import { WebRuntime } from "./web-runtime.js";
import { BATCH_READ_CALL_ID, createWebReadTool, createWebSearchTool } from "./web.js";
import { DocumentStore } from "./documents.js";
import { DocumentWorker, type DocumentWorkerConfig } from "./document-worker.js";
import { createWebCrawlTool } from "./web-crawl.js";
import { createWebViewTool } from "./web-visual.js";
import { createToolOwner } from "./tool-owner.js";
import { packageRoot } from "./runtime-paths.js";
import { assertDirectTransport } from "./provider-http.js";
import { DocumentLibrary } from "./document-library.js";
import { documentTools } from "./document-tools.js";
import { createLocalEmbeddingClient, DOCUMENT_VIEWS } from "./document-embedding.js";
import type { LocalEmbeddingConfiguration } from "./document-embedding.js";
import type { DocumentLibraryConfiguration } from "./document-library.js";
import { delimiter } from "node:path";
import { bundledNativeHelper } from "./windows-owner.js";
import { defaultDocumentStore } from "./document-store-paths.js";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { usageLogFor } from "./usage-log.js";
import type { PaidBackendName, WebToolOptions } from "./web.js";
import type { XConfiguration } from "./x-source.js";
import { createResearchLoader, useLazyResearchTools, type ResearchToolLoading } from "./tool-loading.js";

/** Plain Pi reads each provider's key from this environment variable; hosts with a configuration never do. */
const PROVIDER_ENV = {
	exa: "EXA_API_KEY",
	tavily: "TAVILY_API_KEY",
	brave: "BRAVE_API_KEY",
	parallel: "PARALLEL_API_KEY",
	diffbot: "DIFFBOT_API_TOKEN",
	brightdata: "BRIGHTDATA_API_KEY",
} satisfies Record<PaidBackendName, string>;

export interface ResearchConfiguration {
	/** SDK hosts remain eager by default; lazy loading requires Pi 1.6+. */
	toolLoading?: ResearchToolLoading;
	x?: XConfiguration;
	search: Pick<
		WebToolOptions,
		| "credentials"
		| "allowDuckDuckGo"
		| "exaEndpoint"
		| "tavilyEndpoint"
		| "braveEndpoint"
		| "parallelEndpoint"
		| "diffbotEndpoint"
		| "brightdataEndpoint"
		| "brightdataZone"
		| "duckduckgoEndpoint"
		| "usageLog"
		| "onUsageNotice"
	>;
	exaRead?: { endpoint: string; credential: () => string | undefined };
	githubToken?: () => string | undefined;
	browser?: { executablePath: string; nativeOwnerHelperPath?: string };
	documents?: DocumentWorkerConfig & { pythonExecutable: string };
	documentLibrary?: DocumentLibraryConfiguration & { embedding?: LocalEmbeddingConfiguration };
	unavailable?: string;
}
export interface ResearchOwner {
	shutdown(): Promise<void>;
	isQuiescent(): boolean;
}

export type StandaloneRuntimeConfiguration = Pick<ResearchConfiguration, "browser" | "documents" | "documentLibrary" | "toolLoading">;

export function registerSearchTools(
	pi: ExtensionAPI,
	configuration?: ResearchConfiguration,
): ResearchOwner {
	return registerTools(pi, configuration, undefined, configuration?.toolLoading ?? "eager");
}

export function registerStandaloneSearchTools(
	pi: ExtensionAPI,
	runtime?: StandaloneRuntimeConfiguration,
): ResearchOwner {
	return registerTools(pi, undefined, runtime, runtime?.toolLoading ?? "lazy");
}

function registerTools(
	pi: ExtensionAPI,
	configuration?: ResearchConfiguration,
	runtime?: StandaloneRuntimeConfiguration,
	toolLoading: ResearchToolLoading = "eager",
): ResearchOwner {
	const lazy = useLazyResearchTools(toolLoading);
	const registered: ToolDefinition<any, any>[] = [];
	const bound = configuration !== undefined;
	// Copy policy data; retain only the explicitly supplied resolver functions.
	const config = configuration
		? {
				...configuration,
				search: { ...configuration.search, credentials: { ...configuration.search.credentials } },
				browser: configuration.browser && { ...configuration.browser },
				documents: configuration.documents && { ...configuration.documents, layout: configuration.documents.layout && { ...configuration.documents.layout } },
				documentLibrary: configuration.documentLibrary && { ...configuration.documentLibrary, localRoots: configuration.documentLibrary.localRoots && [...configuration.documentLibrary.localRoots], allowedViews: configuration.documentLibrary.allowedViews && [...configuration.documentLibrary.allowedViews], embedding: configuration.documentLibrary.embedding && { ...configuration.documentLibrary.embedding, allowedViews: configuration.documentLibrary.embedding.allowedViews && [...configuration.documentLibrary.embedding.allowedViews] } },
				exaRead: configuration.exaRead && { ...configuration.exaRead },
				x: configuration.x && { ...configuration.x },
			}
		: undefined;
	const environmentCredentials: NonNullable<WebToolOptions["credentials"]> = {};
	for (const [provider, env] of Object.entries(PROVIDER_ENV) as Array<[PaidBackendName, string]>) {
		if (!bound && process.env[env]) environmentCredentials[provider] = () => process.env[env];
	}
	const searchOptions = config
		? {
				...config.search,
				credentials: config.search.credentials ?? {},
				allowDuckDuckGo: config.search.allowDuckDuckGo === true,
				x: config.x,
			}
		: { credentials: environmentCredentials, brightdataZone: process.env.BRIGHTDATA_SERP_ZONE || undefined, usageLog: process.env.PI_GRASP_USAGE_LOG || undefined };

	if (searchOptions.usageLog) usageLogFor(searchOptions.usageLog, config?.search.onUsageNotice); // bind the log directory now, at registration
	const documents = new DocumentStore();
	const webSearch = createWebSearchTool(searchOptions, documents);
	let documentWorker: DocumentWorker | undefined;
	let documentLibrary: DocumentLibrary | undefined;
	const libraryEnabled = !bound || !!config?.documentLibrary;
	const environmentLibrary = !bound ? {
		directory: process.env.PI_GRASP_DOCUMENT_STORE_DIR,
		endpoint: process.env.PI_GRASP_EMBEDDING_URL,
		profile: process.env.PI_GRASP_EMBEDDING_PROFILE,
		localRoots: process.env.PI_GRASP_DOCUMENT_ROOTS === undefined ? [process.cwd()] : process.env.PI_GRASP_DOCUMENT_ROOTS.split(delimiter).filter(Boolean),
	} : undefined;
	const environmentDocuments: DocumentWorkerConfig | undefined = !bound ? {
		nativeOwnerHelperPath: process.env.PI_GRASP_NATIVE_OWNER_HELPER_PATH ?? bundledNativeHelper(),
		...(process.env.PI_GRASP_LAYOUT_PYTHON && process.env.PI_GRASP_LAYOUT_MODELS && process.env.PI_GRASP_LAYOUT_PROFILE ? {
			layout: { pythonExecutable: process.env.PI_GRASP_LAYOUT_PYTHON, artifactsPath: process.env.PI_GRASP_LAYOUT_MODELS, profile: process.env.PI_GRASP_LAYOUT_PROFILE },
		} : {}),
	} : undefined;
	const browserConfig = config?.browser ?? runtime?.browser;
	const documentConfig = config?.documents ?? runtime?.documents ?? environmentDocuments;
	const libraryConfig = config?.documentLibrary ?? runtime?.documentLibrary;
	const publicClient = new PublicWebClient();
	const publicFetch = publicClient.fetch.bind(publicClient);
	const assertNetworkAvailable = () => {
		if (config?.unavailable) throw new Error(config.unavailable);
		if (bound) assertDirectTransport();
	};
	const token = config
		? config.githubToken
		: () => process.env.PI_GRASP_GITHUB_PUBLIC_TOKEN || undefined;
	const github = createGitHubSearchRuntime({ resolvePublicToken: token });
	let webRuntime: WebRuntime | undefined;
	let closing = false;
	const getRenderer = () => {
		if (closing) throw new Error("Search tools session is shutting down");
		if (!webRuntime) {
			try {
				webRuntime = new WebRuntime({}, undefined, browserConfig?.executablePath, browserConfig?.nativeOwnerHelperPath ?? (bound ? undefined : process.env.PI_GRASP_NATIVE_OWNER_HELPER_PATH ?? bundledNativeHelper()));
			} catch (error) {
				if (!bound && error instanceof Error && error.message.includes("web_read requires Playwright")) {
					throw new Error(
						`${error.message}. In the installed package at ${packageRoot()}, run npm run install:chromium`,
						{ cause: error },
					);
				}
				throw error;
			}
		}
		return webRuntime;
	};
	const renderer =
		bound && !config?.browser
			? undefined
			: {
					render: (url: string, signal?: AbortSignal) => getRenderer().render(url, signal),
					capture: (
						url: string,
						options: import("./media.js").ScreenshotOptions,
						signal?: AbortSignal,
					) => getRenderer().capture(url, options, signal),
				};
	const owner = createToolOwner(
		[() => github.stop(), () => webRuntime?.stop(), () => documentWorker?.stop(), () => documentLibrary?.stop()],
		() =>
			github.hasActiveEffect() ||
			!!webRuntime?.hasLiveProcess() ||
			!!documentWorker?.hasActiveEffect() || !!documentLibrary?.hasActiveEffect(),
	);
	const register = (
		tool: ToolDefinition<any, any>,
		promptSnippet: string,
		promptGuidelines: string[],
	) => {
		const original = tool.execute;
		const definition = owner.wrap({
			...tool,
			...(lazy ? { defaultActive: false } : {}),
			promptSnippet,
			promptGuidelines,
			execute: async (...args) => {
				const input = args[1] as Record<string, unknown>;
				const local =
					(tool.name === "web_read" && (input.document_id || input.cursor || input.source_id)) ||
					tool.name === "document_prepare" || tool.name === "document_search" || tool.name === "document_read" ||
					(tool.name === "web_crawl" && input.mode === "discover" && input.document_id);
				if (!local) assertNetworkAvailable();
				return original(...args);
			},
		});
		registered.push(definition);
		pi.registerTool(definition);
	};
	const getWorker = () => documentWorker ??= new DocumentWorker(bound ? documentConfig : { ...documentConfig, nativeOwnerHelperPath: documentConfig?.nativeOwnerHelperPath ?? bundledNativeHelper() });
	const worker = bound && !config?.documents ? undefined : {
		extract: (...args: Parameters<DocumentWorker["extract"]>) => getWorker().extract(...args),
		file: (...args: Parameters<DocumentWorker["file"]>) => getWorker().file(...args),
		layout: (...args: Parameters<DocumentWorker["layout"]>) => getWorker().layout(...args),
		get layoutProfile() { return documentConfig?.layout ? getWorker().layoutProfile : undefined; },
	};
	const getLibrary = () => {
		if (closing) throw new Error("Search tools session is shutting down");
		if (!libraryEnabled) throw new Error("retained document library is not granted by this host");
		if (!documentLibrary) {
			const options: DocumentLibraryConfiguration = libraryConfig ?? { directory: environmentLibrary?.directory || defaultDocumentStore() };
			const embedding: LocalEmbeddingConfiguration | undefined = libraryConfig?.embedding ?? (environmentLibrary?.endpoint ? { endpoint: environmentLibrary.endpoint, profile: environmentLibrary.profile ?? "" } : undefined);
			// A narrower encoder grant also denies cached retrieval, not just new
			// image encoding. It does not remove ordinary extraction/read views.
			const allowedViews = (options.allowedViews ?? DOCUMENT_VIEWS).filter(view =>
				view !== "semantic" && view !== "visual" || !embedding?.allowedViews || embedding.allowedViews.includes(view));
			let client; let embeddingError;
			try { client = embedding ? createLocalEmbeddingClient({ ...embedding, allowedViews }) : undefined; } catch (error) { embeddingError = error instanceof Error ? error.message : String(error); }
			documentLibrary = new DocumentLibrary({ ...options, localRoots: options.localRoots ?? environmentLibrary?.localRoots, allowedViews }, (url, init) => {
				assertNetworkAvailable();
				return publicFetch(url, init);
			}, worker, client, embeddingError);
		}
		return documentLibrary;
	};

	register(webSearch, "Search public web results", [
		"web_read on a search document_id expands excerpts, not the original source.",
		"Query variants broaden discovery; retain the original entities, timeframe, exclusions and comparison criteria when verifying. Publication, modification and acquisition dates differ; missing/conflicting dates do not establish recency.",
		"A recent discussion reply does not date its story/article. Differing observations are not a resolved version; read the exact native item and context.",
		"coverage:\"limited\" does not establish source absence.",
	]);
	const webRead = createWebReadTool(
		renderer,
		publicFetch,
		documents,
		worker,
		createGitHubReader(publicClient.fetchProvider.bind(publicClient), token),
		{
			credentials: config
				? config.exaRead
					? { exa: config.exaRead.credential }
					: {}
				: environmentCredentials,
			exaContentsEndpoint: config?.exaRead?.endpoint,
			x: config?.x,
			usageLog: searchOptions.usageLog,
		},
		libraryEnabled ? { read: (...args) => getLibrary().read(...args) } : undefined,
	);
	register(
		webRead,
		"Read public sources, versioned GitHub files, PR/issue context and selected PDF images",
		[
			"Use web_read for original sources; render=always can recover content missing from adequate static markup.",
			"Reddit and host-granted X reads bind spans to records, dates and quotes through attribution, including focused/continued views. Old parents are context, not the target date; recaptures are not independent corroboration. Partial relationships do not establish consensus/completeness.",
			"HN reads include official-page records, available ancestors and partial replies; read linked articles separately. target_selected only marks a selected span: inspect authored text and omitted_spans. Only explicit blockquotes are annotated; literal quotation indicators remain unclassified.",
			"Continue web_read with next_cursor alone; use document_id for another view without refetching. Focus prioritizes strong passages but displays each page in source order, so later pages may revisit earlier regions. Check neighboring spans for qualifications; selection/cursor exhaustion does not prove completeness.",
			"web_read offsets address extracted snapshots, not HTML; main/full coordinates differ. Use document_id plus metadata:\"full\" alone for metadata_omitted outlines/figures, subject to capture limits and expiry.",
			"web_read find_text matches literal body text (optionally case_sensitive); find selects headings. Source identity/dates do not verify source version or PDF layout.",
			"Use full_document_id for regions omitted by main-content selection. Increase max_chars for oversized atomic spans; blocks over 200000 characters remain undeliverable. For GitHub PRs, inspect retained Diff sections before inferring behavior from discussion/reviews.",
			"GitHub blob reads return literal snapshots with commit_sha/blob_sha. Compare blob_sha to search_blob_sha for version identity. Use line ranges/anchors or find_text; ambiguous refs require full commit permalinks.",
			"For PDF tables/diagrams/equations use include_images:true with 1–3 explicit pages. Images/text share source_sha256; Pi may resize/filter images and text IDs cannot replay them.",
			"For missed scanned PDF content use ocr:always with explicit pages on a fresh direct url. This is explicit recovery, not omission detection. Compare pdf.source_sha256 across reads; OCR is fallible and does not verify layout.",
		],
	);
	register(
		createWebCrawlTool(
			documents,
			async (input, signal) => {
				const result = await webRead.execute(BATCH_READ_CALL_ID, input, signal, undefined, undefined!); // a crawl's own reads never take a paid fallback
				return result.details;
			},
			publicFetch,
		),
		"Discover source links, read selected URLs or crawl a bounded topic",
		[
			"web_crawl discover lists links, sitemap entries and declared API/docs links; declarations are never automatically crawled. read fetches selected urls; crawl follows a focus with page/depth bounds. Stopping does not establish research completeness.",
			"web_crawl map locates sitemaps from a site url or starts at sitemap_url; only manifests are fetched. Dates are publisher claims. Expand the retained JSONL map with web_read(document_id), find_text or line ranges before reading selected pages.",
		],
	);
	register(
		github.createTool(),
		"Search public GitHub repositories, code, issues, and pull requests",
		[
			"Use github_search to find public repositories, code, issues, and pull requests; never send secrets, private source, or confidential identifiers in its queries.",
		],
	);
	register(
		createWebViewTool(renderer, publicFetch),
		"View public images, charts and selected page regions",
		[
			"Use web_read media references for figures/captions; web_view image fetches PNG/JPEG/WebP, screenshot captures a CSS-selected figure/canvas/SVG or, without selector, a viewport. Selectors are hints: inspect the result.",
			"web_view wait_ms (0–5000) is for known delayed graphics. Text stability, waiting and attachment do not prove completion or model visibility. Check labels/units/qualifications; Pi may resize/filter. No replayable snapshot is created.",
		],
	);
	if (libraryEnabled) for (const tool of documentTools(getLibrary)) register(tool, tool.label, [
		"Use document_prepare with an explicit request_key; follow more/blocked progress. For positional questions inspect inventory/read pages directly, not by semantic similarity. Read adjacent pages for qualifications. Retained source IDs/anchors survive restart; release invalidates citations, evict_index preserves evidence.",
		"For a current file/url, start a new document_prepare; inspect saved versions only for requested reuse. Paths/names do not prove freshness. Manage keys/resumes for the user; stop at persistent blockers. Known positions need selected-page text; unfamiliar concepts justify whole-document semantic work. Verify printed labels against PDF positions.",
		"document_search locates candidates: read anchors/context with document_read and verify critical pages with images. Check available_coverage for the retrieval view and search_scan for the call. Empty text may need explicit OCR preparation; reads can use prepared OCR. Incomplete coverage cannot support absence claims. Compare works separately. Passages enter the configured Pi reasoning model; local embedding does not make answering local.",
		"Use explicit document_prepare structure for difficult PDF tables/figures when an offline parser is granted; structure, native text and index coverage are independent. Follow needed next_read calls in related_parts. Inferred relationships/captions may omit or misstate qualifications: verify critical values/units against original pages/regions, and disclose ambiguity without image input. Preparation never installs/downloads models.",
	]);
	if (lazy) pi.registerTool(owner.wrap(createResearchLoader(pi, registered)));
	const shutdown = () => {
		closing = true;
		return owner.shutdown().finally(() => documents.clear());
	};
	pi.on("session_shutdown", shutdown);
	return { shutdown, isQuiescent: owner.isQuiescent };
}

export { assertDirectTransport } from "./provider-http.js";
export { probeSearchReadiness } from "./web.js";
export type { SearchReadiness, SearchProbeProvider } from "./web.js";
export type { DocumentWorkerConfig } from "./document-worker.js";
export type { DocumentLibraryConfiguration } from "./document-library.js";
export type { DocumentView, LocalEmbeddingConfiguration } from "./document-embedding.js";
export type { ResearchToolLoading } from "./tool-loading.js";

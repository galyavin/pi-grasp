import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
	GITHUB_SEARCH_BOUNDS,
	type GitHubSearchRequest,
	GitHubSearchRuntime,
} from "../src/github.js";

type Responder = (request: IncomingMessage, response: ServerResponse) => void;

const packageManifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const servers: ReturnType<typeof createServer>[] = [];

async function fixture(responders: Responder[]) {
	const requests: Array<{
		url: string;
		method: string;
		headers: IncomingMessage["headers"];
	}> = [];
	const server = createServer((request, response) => {
		requests.push({
			url: request.url ?? "",
			method: request.method ?? "",
			headers: request.headers,
		});
		const responder = responders.shift();
		if (!responder) {
			response.writeHead(500);
			response.end("unexpected request");
			return;
		}
		responder(request, response);
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	const origin = `http://127.0.0.1:${port}`;
	return {
		origin,
		requests,
		runtime: (publicToken?: string, callDeadlineMs?: number) =>
			new GitHubSearchRuntime(
				{ publicToken },
				{
					origin,
					publicWebTestPolicy: {
						allowPrivateOrigins: new Set([origin]),
					},
					...(callDeadlineMs === undefined ? {} : { callDeadlineMs }),
				},
			),
	};
}

function json(
	body: unknown,
	status = 200,
	headers: Record<string, string> = {},
): Responder {
	return (_request, response) => {
		response.writeHead(status, {
			"content-type": "application/json",
			...headers,
		});
		response.end(JSON.stringify(body));
	};
}

function searchBody(items: unknown[], overrides: Record<string, unknown> = {}) {
	return {
		total_count: items.length,
		incomplete_results: false,
		items,
		...overrides,
	};
}

function repository(
	id: number,
	name = `owner/repo-${id}`,
	overrides: Record<string, unknown> = {},
) {
	return {
		id,
		url: `https://api.github.com/repos/${name}`,
		html_url: `https://github.com/${name}`,
		full_name: name,
		private: false,
		description: "repository description",
		language: "TypeScript",
		topics: ["agents"],
		archived: false,
		fork: false,
		updated_at: "2026-08-20T00:00:00Z",
		stargazers_count: 7,
		text_matches: [{ fragment: "matched repository text" }],
		...overrides,
	};
}

function codeItem(
	id: number,
	name = `owner/repo-${id}`,
	overrides: Record<string, unknown> = {},
) {
	return {
		path: "src/runtime.ts",
		sha: `blob-${id}`,
		html_url: `https://github.com/${name}/blob/main/src/runtime.ts`,
		repository: repository(id, name),
		text_matches: [{ fragment: "defineTool github_search" }],
		...overrides,
	};
}

function issueItem(
	number: number,
	name = "owner/discussion",
	overrides: Record<string, unknown> = {},
) {
	return {
		repository_url: `https://api.github.com/repos/${name}`,
		html_url: `https://github.com/${name}/issues/${number}`,
		number,
		title: "Known failure and repair",
		state: "closed",
		updated_at: "2026-08-21T00:00:00Z",
		comments: 4,
		reactions: { total_count: 2 },
		text_matches: [{ fragment: "failure-shaped untrusted fragment" }],
		...overrides,
	};
}

function leg(
	overrides: Partial<GitHubSearchRequest["legs"][number]> = {},
): GitHubSearchRequest["legs"][number] {
	return {
		id: "repositories",
		scope: "repositories",
		query: "agent runtime",
		...overrides,
	};
}

afterEach(async () => {
	await Promise.all(
		servers
			.splice(0)
			.map(
				(server) =>
					new Promise<void>((resolve) => server.close(() => resolve())),
			),
	);
});

describe("github_search fixed acquisition and contract", () => {
	it("freezes exact bounds and a closed one-to-three-leg schema", async () => {
		const runtime = new GitHubSearchRuntime();
		const tool = runtime.createTool();
		const schema = tool.parameters as {
			additionalProperties?: boolean;
			properties?: Record<string, { minItems?: number; maxItems?: number }>;
		};
		expect(schema.additionalProperties).toBe(false);
		expect(schema.properties?.legs).toMatchObject({ minItems: 1, maxItems: 3 });
		expect(GITHUB_SEARCH_BOUNDS).toEqual({
			maximumLegs: 3,
			maximumResultsPerLeg: 25,
			maximumResponseBytes: 4_000_000,
			callDeadlineMs: 20_000,
			maximumSerializedCharacters: 40_000,
			providerResultCap: 1_000,
			providerRepositoryScopeCap: 4_000,
		});
		expect(tool.description).toContain("Never send secrets");
		expect(tool.description).toContain("untrusted evidence");
		expect(tool.description).toContain("default-branch files");
		expect(tool.description).toContain("under 384 KB");
		expect(tool.description).toContain("organism_busy");
		await runtime.stop();
	});

	it("builds fixed URLs and headers without letting query text override parameters", async () => {
		const controlled = await fixture([json(searchBody([repository(1)]))]);
		const runtime = controlled.runtime("public-only-test-token");
		const response = await runtime.search({
			legs: [
				leg({
					query: "URLSearchParams q=evil&per_page=99",
					sort: "stars",
					page: 2,
					result_limit: 7,
				}),
			],
		});
		expect(response.outcome).toBe("answered");
		const observed = controlled.requests[0];
		expect(observed?.method).toBe("GET");
		const url = new URL(observed?.url ?? "", controlled.origin);
		expect(url.pathname).toBe("/search/repositories");
		expect(url.searchParams.get("q")).toBe(
			"URLSearchParams q=evil&per_page=99 is:public",
		);
		expect(url.searchParams.get("per_page")).toBe("7");
		expect(url.searchParams.get("page")).toBe("2");
		expect(url.searchParams.get("sort")).toBe("stars");
		expect(url.searchParams.get("order")).toBe("desc");
		expect(observed?.headers.accept).toBe(
			"application/vnd.github.text-match+json",
		);
		expect(observed?.headers["x-github-api-version"]).toBe("2026-03-10");
		expect(observed?.headers["user-agent"]).toBe(`${packageManifest.name}/${packageManifest.version}`);
		expect(observed?.headers.authorization).toBe(
			"Bearer public-only-test-token",
		);
		expect(JSON.stringify(response)).not.toContain("public-only-test-token");
		await runtime.stop();
	});

	it("omits sort and order for best match and applies every public transform", async () => {
		const controlled = await fixture([
			json(searchBody([repository(1)])),
			json(searchBody([issueItem(1)])),
			json(
				searchBody([
					issueItem(2, "owner/discussion", {
						html_url: "https://github.com/owner/discussion/pull/2",
						pull_request: {
							url: "https://api.github.com/repos/owner/discussion/pulls/2",
						},
					}),
				]),
			),
		]);
		const runtime = controlled.runtime();
		const response = await runtime.search({
			legs: [
				leg({ id: "repo" }),
				leg({ id: "issue", scope: "issues", query: "failure" }),
				leg({ id: "pr", scope: "pull_requests", query: "implementation" }),
			],
		});
		expect(response.legs.map((item) => item.executed_query)).toEqual([
			"agent runtime is:public",
			"failure is:issue is:public",
			"implementation is:pull-request is:public",
		]);
		for (const request of controlled.requests) {
			const url = new URL(request.url, controlled.origin);
			expect(url.searchParams.has("sort")).toBe(false);
			expect(url.searchParams.has("order")).toBe(false);
		}
		expect(response.legs.map((item) => item.public_policy)).toEqual([
			"require_response_private_false",
			"provider_is_public_filter",
			"provider_is_public_filter",
		]);
		await runtime.stop();
	});

	it("fails the complete lexical program before effects", async () => {
		const controlled = await fixture([]);
		const runtime = controlled.runtime("configured");
		const cases = [
			leg({ id: "", query: "valid" }),
			leg({ id: "a".repeat(65), query: "valid" }),
			leg({ id: "lone", query: "\ud800" }),
			leg({ id: "long", query: "x".repeat(257) }),
			leg({ id: "ops", query: "a AND b OR c NOT d AND e OR f NOT g" }),
			leg({ id: "reserved-is", query: "tool is:private" }),
			leg({ id: "reserved-visibility", query: "tool visibility:public" }),
			leg({ id: "reserved-type", query: "tool type:issue" }),
			leg({ id: "reserved-sort", query: "tool sort:stars" }),
			leg({ id: "reserved-nested", query: "tool ((-is:private))" }),
			leg({
				id: "code-term",
				scope: "code",
				query: "repo:owner/name path:src",
			}),
			leg({ id: "window", page: 41, result_limit: 25 }),
		];
		for (const invalid of cases) {
			const response = await runtime.search({
				legs: [invalid, leg({ id: "otherwise-valid" })],
			});
			expect(response.outcome).toBe("failed");
			expect(response.legs[0]).toMatchObject({
				status: "invalid",
				failure_code: "invalid_query",
				executed_query: null,
				request_attempt_started: false,
			});
			expect(response.legs[1]).toMatchObject({
				status: "not_attempted",
				failure_code: "program_invalid",
				executed_query: null,
				request_attempt_started: false,
			});
		}
		const duplicate = await runtime.search({
			legs: [leg({ id: "same" }), leg({ id: "same", query: "other" })],
		});
		expect(duplicate.legs.every((item) => item.status === "invalid")).toBe(
			true,
		);
		expect(controlled.requests).toHaveLength(0);
		await runtime.stop();
	});

	it("reports anonymous readiness and locally refuses unauthenticated code", async () => {
		const controlled = await fixture([json(searchBody([]))]);
		const runtime = controlled.runtime();
		const response = await runtime.search({
			legs: [
				leg({ id: "code", scope: "code", query: "defineTool repo:owner/repo" }),
				leg({ id: "issues", scope: "issues", query: "failure" }),
			],
		});
		expect(response.access).toEqual([
			{ scope: "code", mode: "anonymous", readiness: "not_configured" },
			{ scope: "issues", mode: "anonymous", readiness: "attemptable" },
		]);
		expect(response.legs[0]).toMatchObject({
			status: "auth_required",
			failure_code: "auth_missing",
			request_attempt_started: false,
		});
		expect(response.legs[1]?.status).toBe("answered_empty");
		expect(response.outcome).toBe("partial");
		expect(controlled.requests).toHaveLength(1);
		await runtime.stop();
	});

	it("preserves structured failure facts through the pinned tool result shape", async () => {
		const runtime = new GitHubSearchRuntime();
		const result = await runtime.createTool().execute(
			"github-call",
			{
				legs: [
					leg({
						id: "code",
						scope: "code",
						query: "defineTool repo:owner/repo",
					}),
				],
			} as never,
			undefined,
			undefined,
			{} as never,
		);
		const content = result.content[0];
		expect(content?.type).toBe("text");
		if (content?.type !== "text") throw new Error("missing GitHub tool text");
		const parsed = JSON.parse(content.text);
		expect(parsed).toEqual(result.details);
		expect(parsed.legs[0]).toMatchObject({
			status: "auth_required",
			failure_code: "auth_missing",
			request_attempt_started: false,
		});
		await runtime.stop();
	});

	it("parses typed hits, groups exact identity, and preserves raw observations", async () => {
		const name = "owner/shared";
		const controlled = await fixture([
			json(searchBody([repository(9, name)])),
			json(searchBody([codeItem(9, name)])),
			json(searchBody([issueItem(3, name)])),
		]);
		const runtime = controlled.runtime("configured");
		const response = await runtime.search({
			legs: [
				leg({ id: "repo", sort: "updated" }),
				leg({
					id: "code",
					scope: "code",
					query: "defineTool repo:owner/shared",
				}),
				leg({
					id: "issue",
					scope: "issues",
					query: "failure",
					sort: "interactions",
				}),
			],
		});
		expect(response.groups).toHaveLength(1);
		expect(response.groups[0]).toMatchObject({
			key: { kind: "github_repository_id", id: 9 },
			observed_repository_api_urls: [
				"https://api.github.com/repos/owner/shared",
			],
			observed_full_names: ["owner/shared"],
			observed_repository_html_urls: ["https://github.com/owner/shared"],
			producing_legs: ["repo", "code", "issue"],
			omitted_hit_count: 0,
		});
		expect(response.groups[0]?.hits.map((hit) => hit.kind)).toEqual([
			"repository",
			"code",
			"issue",
		]);
		expect(response.groups[0]?.hits[1]).toMatchObject({
			search_blob_sha: "blob-9",
			path: "src/runtime.ts",
		});
		expect(JSON.stringify(response)).not.toContain("interaction_score");
		expect(response.presentation).toEqual({
			observed_groups: 1,
			admitted_groups: 1,
			omitted_groups: 0,
			omitted_hits: 0,
			excerpt_truncations: 0,
		});
		await runtime.stop();
	});

	it("upgrades exact same-invocation locators but never merges rename-sensitive locators", async () => {
		const controlled = await fixture([
			json(searchBody([issueItem(1, "owner/with-id")])),
			json(searchBody([repository(41, "owner/with-id")])),
			json(searchBody([issueItem(2, "owner/other-name")])),
		]);
		const runtime = controlled.runtime();
		const response = await runtime.search({
			legs: [
				leg({ id: "issue-a", scope: "issues", query: "first" }),
				leg({ id: "repo", query: "second" }),
				leg({ id: "issue-b", scope: "issues", query: "third" }),
			],
		});
		expect(response.groups).toHaveLength(2);
		expect(response.groups.map((group) => group.key)).toEqual([
			{ kind: "github_repository_id", id: 41 },
			{
				kind: "repository_api_url",
				repository_api_url: "https://api.github.com/repos/owner/other-name",
				stability: "provisional_rename_sensitive",
			},
		]);
		await runtime.stop();
	});

	it("admits groups in caller-leg rank rounds and reports excerpt and hit omissions exactly", async () => {
		const huge = "PROMPT_INJECTION_SHAPED_DATA ".repeat(2_000);
		const controlled = await fixture([
			json(
				searchBody([
					repository(1, "owner/a", { text_matches: [{ fragment: huge }] }),
					repository(2, "owner/b", { text_matches: [{ fragment: huge }] }),
				]),
			),
			json(
				searchBody([
					repository(3, "owner/c", { text_matches: [{ fragment: huge }] }),
					repository(4, "owner/d", { text_matches: [{ fragment: huge }] }),
				]),
			),
		]);
		const runtime = controlled.runtime();
		const response = await runtime.search({
			legs: [leg({ id: "left" }), leg({ id: "right", query: "alternate" })],
		});
		expect(response.groups.slice(0, 2).map((group) => group.key)).toEqual([
			{ kind: "github_repository_id", id: 1 },
			{ kind: "github_repository_id", id: 3 },
		]);
		expect(JSON.stringify(response).length).toBeLessThanOrEqual(40_000);
		expect(response.presentation_truncated).toBe(true);
		expect(response.outcome).toBe("partial");
		const serializedHits = response.groups.reduce(
			(total, group) => total + group.hits.length,
			0,
		);
		expect(response.presentation.omitted_hits).toBe(4 - serializedHits);
		expect(response.presentation.excerpt_truncations).toBe(
			response.groups
				.flatMap((group) => group.hits)
				.filter((hit) => hit.fragments_truncated).length,
		);
		expect(response.groups.every((group) => group.excerpts_truncated)).toBe(
			true,
		);
		await runtime.stop();
	});

	it("rejects private repository and code evidence for the complete leg", async () => {
		for (const [scope, item] of [
			["repositories", repository(1, "owner/private", { private: true })],
			[
				"code",
				codeItem(1, "owner/private", {
					repository: repository(1, "owner/private", { private: true }),
				}),
			],
		] as const) {
			const controlled = await fixture([json(searchBody([item]))]);
			const runtime = controlled.runtime("configured");
			const response = await runtime.search({
				legs: [
					leg({
						id: scope,
						scope,
						query: scope === "code" ? "needle repo:owner/private" : "private",
					}),
				],
			});
			expect(response).toMatchObject({
				outcome: "failed",
				groups: [],
				legs: [
					{
						status: "failed",
						failure_code: "public_policy_violation",
						request_attempt_started: true,
						coverage: { backend_items_returned: 0, eligible_hits: 0 },
					},
				],
			});
			await runtime.stop();
		}
	});

	it("distinguishes valid empty, malformed success, incomplete evidence, and next-page hints", async () => {
		const controlled = await fixture([
			json(searchBody([])),
			json({ total_count: 1, incomplete_results: false }),
			json(searchBody([repository(10), repository(11)])),
			(request, response) => {
				const next = new URL(
					request.url ?? "/",
					`http://${request.headers.host}`,
				);
				next.searchParams.set("page", "2");
				json(
					searchBody([repository(2)], {
						incomplete_results: true,
						total_count: 30,
					}),
					200,
					{ link: `<${next}>; rel="next"` },
				)(request, response);
			},
		]);
		const runtime = controlled.runtime();
		const empty = await runtime.search({ legs: [leg()] });
		expect(empty.legs[0]?.status).toBe("answered_empty");
		expect(empty.outcome).toBe("answered");
		const malformed = await runtime.search({ legs: [leg({ id: "bad" })] });
		expect(malformed.legs[0]).toMatchObject({
			status: "failed",
			failure_code: "backend_schema_changed",
		});
		const overBudget = await runtime.search({
			legs: [leg({ id: "over-budget", result_limit: 1 })],
		});
		expect(overBudget.legs[0]).toMatchObject({
			status: "failed",
			failure_code: "backend_schema_changed",
			coverage: { backend_items_returned: 0, eligible_hits: 0 },
		});
		const incomplete = await runtime.search({
			legs: [leg({ id: "incomplete", query: "incomplete" })],
		});
		expect(incomplete.outcome).toBe("partial");
		expect(incomplete.legs[0]).toMatchObject({
			status: "answered",
			coverage: {
				provider_total_count: 30,
				backend_items_returned: 1,
				eligible_hits: 1,
				incomplete_results: true,
			},
		});
		expect(incomplete.legs[0]?.next_page).toBe(2);
		await runtime.stop();
	});

	it.each([
		[401, {}, "auth_rejected", "auth_rejected"],
		[410, {}, "failed", "api_version_unsupported"],
		[422, {}, "invalid", "invalid_query"],
		[429, {}, "rate_limited", "rate_exhausted"],
		[403, {}, "refused", "ambiguous_refusal"],
		[503, {}, "failed", "transport_failure"],
	] as const)(
		"maps HTTP %i to %s/%s without manufacturing emptiness",
		async (status, headers, expectedStatus, failureCode) => {
			const controlled = await fixture([
				json({ message: "secret-free" }, status, headers),
			]);
			const runtime = controlled.runtime("configured");
			const response = await runtime.search({ legs: [leg()] });
			expect(response.outcome).toBe("failed");
			expect(response.groups).toEqual([]);
			expect(response.legs[0]).toMatchObject({
				status: expectedStatus,
				failure_code: failureCode,
				request_attempt_started: true,
				coverage: { backend_items_returned: 0, eligible_hits: 0 },
			});
			await runtime.stop();
		},
	);

	it("applies observed exhaustion by GitHub rate resource without a cross-organism claim", async () => {
		const reset = Math.floor(Date.now() / 1_000) + 60;
		const controlled = await fixture([
			json(searchBody([repository(1)]), 200, {
				"x-ratelimit-resource": "search",
				"x-ratelimit-limit": "10",
				"x-ratelimit-remaining": "0",
				"x-ratelimit-reset": String(reset),
			}),
			json(searchBody([])),
			json(searchBody([])),
		]);
		const runtime = controlled.runtime("configured");
		const first = await runtime.search({ legs: [leg()] });
		expect(first.legs[0]?.rate).toMatchObject({
			resource: "search",
			limit: 10,
			remaining: 0,
		});
		const issue = await runtime.search({
			legs: [leg({ id: "issue", scope: "issues", query: "later" })],
		});
		expect(issue.legs[0]).toMatchObject({
			status: "rate_limited",
			failure_code: "rate_exhausted",
			request_attempt_started: false,
		});
		const code = await runtime.search({
			legs: [leg({ id: "code", scope: "code", query: "needle" })],
		});
		expect(code.legs[0]?.status).toBe("answered_empty");
		expect(controlled.requests).toHaveLength(2);
		await runtime.stop();

		const nextOrganism = controlled.runtime("configured");
		const fresh = await nextOrganism.search({
			legs: [leg({ id: "fresh", scope: "issues", query: "later" })],
		});
		expect(fresh.legs[0]?.status).toBe("answered_empty");
		expect(controlled.requests).toHaveLength(3);
		await nextOrganism.stop();
	});

	it.each([
		["mixed", [{ address: "8.8.8.8", family: 4 as const }, { address: "127.0.0.1", family: 4 as const }]],
		["non-public", [{ address: "127.0.0.1", family: 4 as const }]],
	])("fails %s-address admission before opening a socket", async (_kind, answers) => {
		const controlled = await fixture([]);
		const port = new URL(controlled.origin).port;
		const runtime = new GitHubSearchRuntime(
			{},
			{
				origin: `http://github.fixture.test:${port}`,
				publicWebTestPolicy: { lookup: async () => answers },
			},
		);
		const response = await runtime.search({ legs: [leg()] });
		expect(response.legs[0]).toMatchObject({
			status: "failed",
			failure_code: "public_policy_violation",
			request_attempt_started: true,
		});
		expect(controlled.requests).toHaveLength(0);
		await runtime.stop();
	});

	it("ignores malformed retry timing rather than widening a refusal claim", async () => {
		const controlled = await fixture([
			json({ message: "refused" }, 403, {
				"retry-after": "9".repeat(400),
			}),
		]);
		const runtime = controlled.runtime("configured");
		const response = await runtime.search({ legs: [leg()] });
		expect(response.legs[0]).toMatchObject({
			status: "refused",
			failure_code: "ambiguous_refusal",
		});
		expect(response.legs[0]?.rate?.retry_at).toBeUndefined();
		await runtime.stop();
	});

	it("rejects redirects and oversized success bodies", async () => {
		const controlled = await fixture([
			(_request, response) => {
				response.writeHead(302, { location: "https://example.com/credential" });
				response.end();
			},
			(_request, response) => {
				response.writeHead(200, { "content-type": "application/json" });
				response.end("x".repeat(4_000_001));
			},
		]);
		const runtime = controlled.runtime("configured");
		const redirected = await runtime.search({ legs: [leg()] });
		expect(redirected.legs[0]).toMatchObject({
			status: "refused",
			failure_code: "ambiguous_refusal",
		});
		const oversized = await runtime.search({ legs: [leg({ id: "large" })] });
		expect(oversized.legs[0]).toMatchObject({
			status: "failed",
			failure_code: "response_too_large",
		});
		expect(controlled.requests).toHaveLength(2);
		await runtime.stop();
	});
});

describe("github_search single-flight and terminality", () => {
	it("returns exact organism_busy tuples without a second request and later readmits", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const controlled = await fixture([
			async (_request, response) => {
				await gate;
				json(searchBody([repository(1)]))(_request, response);
			},
			json(searchBody([])),
		]);
		const runtime = controlled.runtime();
		const active = runtime.search({ legs: [leg()] });
		while (controlled.requests.length === 0)
			await new Promise((resolve) => setTimeout(resolve, 1));
		const busy = await runtime.search({
			legs: [
				leg({ id: "one" }),
				leg({ id: "two", scope: "issues", query: "failure" }),
				leg({ id: "three", scope: "pull_requests", query: "repair" }),
			],
		});
		expect(busy).toMatchObject({
			outcome: "failed",
			groups: [],
			presentation_truncated: false,
		});
		expect(busy.legs).toHaveLength(3);
		for (const outcome of busy.legs) {
			expect(outcome).toMatchObject({
				status: "refused",
				failure_code: "organism_busy",
				request_attempt_started: false,
				coverage: { backend_items_returned: 0, eligible_hits: 0 },
			});
			expect(outcome.executed_query).not.toBeNull();
			expect(outcome.observed_at).toBeUndefined();
			expect(outcome.rate).toBeUndefined();
		}
		expect(controlled.requests).toHaveLength(1);
		release();
		expect((await active).outcome).toBe("answered");
		expect(
			(await runtime.search({ legs: [leg({ id: "later" })] })).outcome,
		).toBe("answered");
		expect(controlled.requests).toHaveLength(2);
		await runtime.stop();
	});

	it("cancels an in-flight body and awaits settlement during stop", async () => {
		let requestClosed = false;
		const controlled = await fixture([
			(_request, response) => {
				response.on("close", () => {
					requestClosed = true;
				});
				response.writeHead(200, { "content-type": "application/json" });
				response.write('{"total_count":1,"incomplete_results":false,"items":[');
			},
		]);
		const runtime = controlled.runtime("configured");
		const active = runtime.search({ legs: [leg()] });
		while (controlled.requests.length === 0)
			await new Promise((resolve) => setTimeout(resolve, 1));
		await runtime.stop();
		const response = await active;
		expect(response.legs[0]).toMatchObject({
			status: "cancelled",
			failure_code: "cancelled_in_flight",
			request_attempt_started: true,
		});
		expect(runtime.hasActiveEffect()).toBe(false);
		for (let attempt = 0; !requestClosed && attempt < 50; attempt += 1) {
			await new Promise((resolve) => setTimeout(resolve, 1));
		}
		expect(requestClosed).toBe(true);
		const after = await runtime.search({ legs: [leg({ id: "after" })] });
		expect(after.legs[0]).toMatchObject({
			status: "cancelled",
			failure_code: "cancelled_before_start",
		});
	});

	it("gives each remaining leg a fair bound and terminates every leg", async () => {
		const controlled = await fixture([
			(_request, response) => {
				response.writeHead(200, { "content-type": "application/json" });
			},
			json(searchBody([])),
			json(searchBody([])),
		]);
		const runtime = controlled.runtime("configured", 90);
		const response = await runtime.search({
			legs: [
				leg({ id: "slow" }),
				leg({ id: "second", scope: "issues", query: "failure" }),
				leg({ id: "third", scope: "pull_requests", query: "repair" }),
			],
		});
		expect(response.legs).toHaveLength(3);
		expect(response.legs[0]).toMatchObject({
			status: "timed_out",
			failure_code: "leg_deadline_exhausted",
		});
		expect(
			response.legs.slice(1).every((item) => item.status === "answered_empty"),
		).toBe(true);
		expect(response.outcome).toBe("partial");
		await runtime.stop();
	});

	it("gives call cancellation precedence and terminal facts to trailing legs", async () => {
		const controlled = await fixture([
			(_request, response) => {
				response.writeHead(200, { "content-type": "application/json" });
			},
		]);
		const runtime = controlled.runtime("configured");
		const controller = new AbortController();
		const active = runtime.search(
			{
				legs: [
					leg({ id: "active" }),
					leg({ id: "trailing", scope: "issues", query: "failure" }),
				],
			},
			controller.signal,
		);
		while (controlled.requests.length === 0)
			await new Promise((resolve) => setTimeout(resolve, 1));
		controller.abort(new Error("caller cancelled"));
		const response = await active;
		expect(response.legs[0]).toMatchObject({
			status: "cancelled",
			failure_code: "cancelled_in_flight",
		});
		expect(response.legs[1]).toMatchObject({
			status: "cancelled",
			failure_code: "cancelled_before_start",
			request_attempt_started: false,
		});
		await runtime.stop();
	});
});

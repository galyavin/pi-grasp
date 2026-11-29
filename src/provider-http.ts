import { PublicWebClient } from "./public-web.js";

const client = new PublicWebClient();
export const fetchPublic = (url: string, init?: RequestInit): Promise<Response> =>
	client.fetch(url, init);
export const fetchProvider = (url: string, init?: RequestInit): Promise<Response> =>
	client.fetchProvider(url, init);

/**
 * Bound hosts cannot silently inherit a different route or trust configuration. NODE_USE_SYSTEM_CA is allowed: every
 * guarded request goes through PublicWebClient or the GitHub client, which pin `ca: rootCertificates`.
 */
export function assertDirectTransport(env: NodeJS.ProcessEnv = process.env): void {
	if (
		["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"].some(
			(key) => env[key]?.trim(),
		) ||
		env.NODE_USE_ENV_PROXY === "1"
	) {
		throw new Error(
			"Research transport requires a direct connection; proxy routing is unavailable",
		);
	}
	if (
		env.NODE_EXTRA_CA_CERTS ||
		env.SSL_CERT_FILE ||
		env.SSL_CERT_DIR ||
		/--use-(openssl|system)-ca/.test(env.NODE_OPTIONS ?? "") ||
		(env.NODE_TLS_REJECT_UNAUTHORIZED && env.NODE_TLS_REJECT_UNAUTHORIZED !== "1")
	) {
		throw new Error(
			"Research transport requires standard verified TLS; custom or disabled trust is unavailable",
		);
	}
}

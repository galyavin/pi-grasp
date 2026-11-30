import { SEARCH_BACKEND_NAMES, type WebToolOptions } from "../src/web.js";

const PAID: readonly string[] = SEARCH_BACKEND_NAMES.filter((name) => name !== "duckduckgo");

/** Host-style resolver credentials for fixtures. A name that is not a paid provider throws, so a stale fixture cannot pass silently. */
export function keys(values: Record<string, string | undefined>): NonNullable<WebToolOptions["credentials"]> {
	const unknown = Object.keys(values).filter((name) => !PAID.includes(name));
	if (unknown.length) throw new Error(`keys(): not a paid provider: ${unknown.join(", ")}`);
	return Object.fromEntries(Object.entries(values).flatMap(([name, value]) => value === undefined ? [] : [[name, () => value]]));
}

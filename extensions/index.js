import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { registerStandaloneSearchTools } from "../dist/core/host.js";

export default function searchTools(pi) {
	const path = join(getAgentDir(), "pi-grasp.json");
	let contents;
	try {
		contents = readFileSync(path, "utf8");
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	const settings = contents === undefined ? undefined : JSON.parse(contents);
	if (settings !== undefined && (!settings || typeof settings !== "object" || Array.isArray(settings))) {
		throw new Error(`Expected a JSON object in ${path}`);
	}
	registerStandaloneSearchTools(pi, settings);
}

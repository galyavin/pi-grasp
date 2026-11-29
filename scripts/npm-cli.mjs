import { execFileSync } from "node:child_process";

export function execNpm(args, options) {
	const cli = process.env.npm_execpath;
	return cli
		? execFileSync(process.execPath, [cli, ...args], options)
		: execFileSync("npm", args, options);
}

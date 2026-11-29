import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Usage logs require their folder's parent to be ours. Linux /tmp is root-owned, so test workers get a private temporary root.
export default function setup() {
	if (!process.getuid || lstatSync(tmpdir()).uid === process.getuid()) return;
	const root = mkdtempSync(join(tmpdir(), "pi-grasp-test-"));
	process.env.TMPDIR = root;
	return () => rmSync(root, { recursive: true, force: true });
}

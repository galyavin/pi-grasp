import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { registerSearchTools } from "pi-grasp/host";

// Run from the built package, or copy this test beside an isolated packed
// consumer's package.json. All execution uses the declared installed export.
function registration(configuration) {
	const tools = new Map();
	const owner = registerSearchTools({ registerTool: tool => tools.set(tool.name, tool), on() {} }, configuration);
	return { owner, async run(name, input, signal) {
		const tool = tools.get(name); assert.ok(tool);
		return (await tool.execute("custody-fixture", input, signal, undefined, {})).details;
	} };
}
async function eventuallyFile(path) {
	const deadline = Date.now() + 5000;
	for (;;) {
		try { return await readFile(path, "utf8"); }
		catch (error) { if (error.code !== "ENOENT" || Date.now() >= deadline) throw error; }
		await new Promise(resolve => setTimeout(resolve, 10));
	}
}

test("installed export: ready evidence and independent process reads finish during a real retained OCR file barrier", { skip: process.platform === "win32", timeout: 15000 }, async () => {
	const root = await mkdtemp(join(tmpdir(), "pi-store-installed-"));
	const store = join(root, "store"), inputs = join(root, "inputs");
	await mkdir(store, { mode: 0o700 }); await mkdir(inputs, { mode: 0o700 });
	const text = "Installed immutable qualification and evidence", local = join(inputs, "ready.txt"), pdf = join(inputs, "other.pdf");
	await writeFile(local, text); await writeFile(pdf, "%PDF-fixture");
	const entered = join(root, "entered"), gate = join(root, "continue"), workerPath = join(root, "worker.py");
	await writeFile(workerPath, `import os,sys,json,time,hashlib\nargs=sys.argv\noperation=args[args.index('--operation')+1]\nsource=args[args.index('--file')+1]\nif operation=='ocr':\n open(${JSON.stringify(entered)},'w').write(str(os.getpid()))\n while not os.path.exists(${JSON.stringify(gate)}): time.sleep(.01)\nassert open(source).read()=='%PDF-fixture'\ntext='Other immutable PDF evidence'\nvalue={'total_pages':1,'warnings':[]}\nif operation!='inventory': value.update({'page':1,'text':text,'start':0,'end':len(text),'total_chars':len(text),'revision':hashlib.sha256(text.encode()).hexdigest(),'method':'ocr' if operation=='ocr' else 'text'})\nprint(json.dumps(value))\n`);
	const configuration = { search: { credentials: {}, allowDuckDuckGo: false }, documentLibrary: { directory: store, localRoots: [inputs], allowedViews: ["text", "ocr"] }, documents: { pythonExecutable: process.env.PI_GRASP_TEST_PYTHON ?? "/usr/bin/python3", workerPath } };
	const registrations = [];
	let effect, child;
	try {
		for (let i = 0; i < 3; i++) registrations.push(registration(configuration));
		const [first, second, third] = registrations;
		const ready = await first.run("document_prepare", { request_key: "ready", file: local }); assert.equal(ready.status, "complete");
		const id = ready.source_id, before = await second.run("document_read", { source_id: id });
		const signature = JSON.parse(await readFile(join(store, "catalog.json"), "utf8")).preparations.ready.signature;
		effect = first.run("document_prepare", { request_key: "ocr-holder", file: pdf, views: ["ocr"] });
		await eventuallyFile(entered);
		const results = await Promise.all([
			...registrations.map(reg => reg.run("document_read", { source_id: id })),
			second.run("document_search", { query: "qualification", source_ids: [id], mode: "literal" }),
			first.run("document_prepare", { action: "inspect" }),
		]);
		for (const read of results.slice(0, 3)) { assert.equal(read.text, text); assert.deepEqual(read.anchor, before.anchor); }
		assert.equal(results[3].results.length, 1); assert.equal(results[4].matched_sources, 2);
		// Independent process, importing the same public export. No sibling/source
		// path is used; resolution starts at this installed consumer's own host.
		const exported = import.meta.resolve("pi-grasp/host");
		const code = `import {registerSearchTools} from ${JSON.stringify(exported)};const tools=new Map();const owner=registerSearchTools({registerTool:t=>tools.set(t.name,t),on(){}}, ${JSON.stringify(configuration)});try{const result=await tools.get('document_read').execute('cross-process',{source_id:${JSON.stringify(id)}},undefined,undefined,{});console.log(JSON.stringify(result.details))}finally{await owner.shutdown()}`;
		child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "pipe"] });
		let output = "", errors = ""; child.stdout.on("data", bytes => { output += bytes; }); child.stderr.on("data", bytes => { errors += bytes; });
		const status = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
		assert.equal(status, 0, errors); assert.deepEqual(JSON.parse(output).anchor, before.anchor);
		const controller = new AbortController();
		const cancelled = third.run("document_prepare", { request_key: "cancelled-before-work", file: local }, controller.signal);
		controller.abort(new Error("queued registration only")); await assert.rejects(cancelled, /queued registration only/);
		assert.equal(JSON.parse(await readFile(join(store, "catalog.json"), "utf8")).preparations["cancelled-before-work"], undefined);
		await third.owner.shutdown(); assert.equal(first.owner.isQuiescent(), false);
		const resume = second.run("document_prepare", { action: "resume", request_key: "ready" });
		await writeFile(gate, "continue"); assert.equal((await effect).status, "complete"); assert.equal((await resume).status, "complete");
		const after = await second.run("document_read", { source_id: id }); assert.deepEqual(after.anchor, before.anchor);
		assert.equal(JSON.parse(await readFile(join(store, "catalog.json"), "utf8")).preparations.ready.signature, signature);
		assert.ok((await lstat(join(store, ".writer.lock"))).isFile()); assert.ok((await lstat(join(store, ".evidence.lock"))).isFile());
	} finally {
		await writeFile(gate, "cleanup"); await effect?.catch(() => {});
		if (child?.exitCode === null) { const closed = new Promise(resolve => child.once("close", resolve)); child.kill("SIGKILL"); await closed; }
		await Promise.all(registrations.map(reg => reg.owner.shutdown()));
		assert.ok(registrations.every(reg => reg.owner.isQuiescent()));
		await rm(root, { recursive: true, force: true });
	}
});

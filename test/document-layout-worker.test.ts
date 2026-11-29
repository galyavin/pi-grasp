import { testNativeOwner } from "./runtime-fixture.js";
import { afterEach, expect, test, vi } from "vitest";
import { mkdtemp, writeFile, chmod, rm, access, mkdir, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { DocumentWorker } from "../src/document-worker.js";
import { runtimePaths as packageRuntimePaths } from "../src/runtime-paths.js";
const runtimePaths = () => { const paths = packageRuntimePaths(); return { ...paths, python: process.env.PI_GRASP_TEST_PYTHON ?? paths.python }; };
import type { DocumentRegion } from "../src/document-layout.js";
import { validateLayout } from "../src/document-layout.js";

const roots: string[] = [], owners: DocumentWorker[] = [];
afterEach(async () => { await Promise.all(owners.splice(0).map(o => o.stop())); await Promise.all(roots.splice(0).map(r => rm(r, { recursive: true, force: true }))); });

test("logical order adds local context without losing furniture, picture text or flat-level uncertainty", () => {
	const item = (id: string, label: string, text: string, level?: number) => ({ self_ref: id, label, text, level, content_layer: "body", children: [], prov: [{ page_no: 1 }] });
	const raw = { body: { children: ["h1", "p1", "group", "picture", "p3"].map(cref => ({ cref })) },
		groups: [{ self_ref: "group", children: ["h2", "p2"].map(cref => ({ cref })) }],
		texts: [item("h1", "section_header", "Methods", 1), item("h2", "section_header", "Carbon isotope", 2), ...["p1", "p2", "p3"].map(id => item(id, "text", id)), item("hidden", "section_header", "Internal picture heading", 1), { ...item("footer", "section_header", "Running footer", 1), content_layer: "furniture" }, item("caption", "caption", "The figure caption")],
		pictures: [{ ...item("#/pictures/0", "picture", ""), self_ref: "picture", children: [{ cref: "hidden" }, { cref: "caption" }], captions: [{ cref: "caption" }] }], tables: [] };
	// The prefix used by real Docling references determines container traversal.
	raw.pictures[0]!.self_ref = "#/pictures/0"; raw.body.children[3]!.cref = "#/pictures/0";
	const run = (levels: boolean) => JSON.parse(execFileSync(runtimePaths().python, ["-B", "-c", "import sys,json;from python.document_layout import normalize;print(json.dumps(normalize(json.load(sys.stdin),1,600,800,'test',sys.argv[1]=='true')))", String(levels)], { input: JSON.stringify(raw), encoding: "utf8" }));
	const flat = run(false), hierarchy = run(true);
	expect(flat.blocks.map((b: any) => b.id).sort()).toEqual(raw.texts.map(t => t.self_ref).concat("#/pictures/0").sort());
	expect(flat.reading_order).toEqual(["h1", "p1", "h2", "p2", "#/pictures/0", "caption", "p3"]);
	expect(flat.blocks.find((b: any) => b.id === "h1").heading_level).toBeUndefined();
	expect(flat.blocks.find((b: any) => b.id === "p2").section_ids).toEqual(["h2"]);
	expect(flat.blocks.find((b: any) => b.id === "p3").section_ids).toEqual(["h2"]);
	expect(flat.blocks.find((b: any) => b.id === "hidden").section_ids).toBeUndefined();
	expect(hierarchy.blocks.find((b: any) => b.id === "p2").section_ids).toEqual(["h1", "h2"]);
	validateLayout(flat, 1, "test"); validateLayout(hierarchy, 1, "test");
	raw.body.children.splice(3, 0, { cref: "missing-reference" });
	expect(run(false).blocks.find((b: any) => b.id === "p3").section_ids).toBeUndefined();
});
async function fixture(code?: string | ((root: string) => string), timeoutMs = 60000) {
	const root = await mkdtemp(join(tmpdir(), "pi-layout-worker-")); roots.push(root);
	const input = join(root, "source.pdf"); await writeFile(input, "%PDF-fixture");
	// Resolve once: a test may stub HOME, which moves the runtime cache path.
	const python = runtimePaths().python, interpreter = code ? join(root, "interpreter.py") : python;
	if (code) await writeFile(interpreter, typeof code === "function" ? code(root) : code);
	const worker = new DocumentWorker({ ...testNativeOwner, pythonExecutable: python, timeoutMs, layout: { pythonExecutable: interpreter, artifactsPath: root, profile: "declared-weights" } }); owners.push(worker);
	if (code) {
		// Supply the fixture program as ordinary Python argv. The original launch
		// still owns native processes, cancellation, pipes and private inputs.
		const owner = worker as any, launch = owner.launch.bind(owner);
		vi.spyOn(owner, "launch").mockImplementation((executable: unknown, args: unknown, ...rest: unknown[]) =>
			launch(executable === interpreter ? python : executable, executable === interpreter ? ["-I", "-B", interpreter, ...(args as string[])] : args, ...rest));
	}
	return { root, worker, input };
}
test("absent runtime and models fail without setup while native operations remain independent", async () => {
	const worker = new DocumentWorker(testNativeOwner); owners.push(worker);
	await expect(worker.layout("unused", 1)).rejects.toThrow("not configured"); expect(worker.hasActiveEffect()).toBe(false);
	const f = await fixture();
	await expect(f.worker.layout(f.input, 1)).rejects.toThrow("prefetch"); expect(f.worker.hasActiveEffect()).toBe(false);
	await expect(f.worker.layout(f.input, 0)).rejects.toThrow("page");
});
test("layout owns its Python home, temporary files and working directory until joined cleanup", async () => {
	const f = await fixture(root => `import json,os,pathlib,sys,tempfile\ninput=pathlib.Path(sys.argv[sys.argv.index('--file')+1])\ndirectory=input.parent.resolve()\nfor name in ('HOME','USERPROFILE','TMP','TEMP','TMPDIR'): assert pathlib.Path(os.environ[name]).resolve()==directory\nhome=pathlib.Path.home().resolve();temporary=pathlib.Path(tempfile.gettempdir()).resolve();working=pathlib.Path.cwd().resolve()\nassert home==temporary==working==directory\nassert input.read_bytes()==b'%PDF-fixture'\nassert os.environ['HF_HOME']==${JSON.stringify(root)}\nassert os.environ['HF_HUB_OFFLINE']==os.environ['TRANSFORMERS_OFFLINE']=='1' and os.environ['OMP_NUM_THREADS']=='2'\n(home/'layout-home-marker').write_bytes(b'private home')\nwith tempfile.NamedTemporaryFile(prefix='layout-temp-',delete=False) as file:\n file.write(b'private temporary');name=file.name\npathlib.Path('layout-working-marker').write_bytes(b'private working directory')\nassert pathlib.Path(name).parent.resolve()==directory and pathlib.Path(name).read_bytes()==b'private temporary'\nassert (directory/'layout-home-marker').read_bytes()==b'private home' and (directory/'layout-working-marker').is_file()\nprofile=sys.argv[sys.argv.index('--profile')+1]\nprint(json.dumps({'page':1,'profile':profile,'coordinate_system':'pdf_canvas_top_left','width':100,'height':100,'blocks':[],'reading_order':[],'warnings':[str(directory),str(home),str(temporary),str(working),name,os.environ['HF_HOME']]}))\n`);
	const ambient = join(f.root, "ambient-home"); await mkdir(ambient); await writeFile(join(ambient, "sentinel"), "untouched");
	// Keep the native account profile available to the Windows scratch creator.
	// The layout child must replace both home variables with its private input.
	vi.stubEnv("HOME", ambient);
	try {
		const result = await f.worker.layout(f.input, 1);
		const [directory, home, temporary, working, temporaryFile, models] = result.warnings;
		expect(home).toBe(directory); expect(temporary).toBe(directory); expect(working).toBe(directory);
		expect(dirname(temporaryFile!)).toBe(directory); expect(models).toBe(f.root);
		expect(f.worker.hasActiveEffect()).toBe(false); await expect(access(directory!)).rejects.toThrow();
		expect(await readFile(f.input, "utf8")).toBe("%PDF-fixture");
		expect(await readdir(ambient)).toEqual(["sentinel"]); expect(await readFile(join(ambient, "sentinel"), "utf8")).toBe("untouched");
	} finally { await f.worker.stop(); vi.unstubAllEnvs(); }
});
test("layout validates exact page/profile and joins cancellation/timeout process trees", async () => {
	const malformed = await fixture("import json,sys\nprint(json.dumps({'page':2,'profile':'wrong','coordinate_system':'pdf_canvas_top_left','width':100,'height':100,'blocks':[],'warnings':[]}))\n");
	await expect(malformed.worker.layout(malformed.input, 1)).rejects.toThrow("identity");
	const f = await fixture(root => {
		const child = `import time,pathlib;time.sleep(0.4);pathlib.Path(${JSON.stringify(join(root, "descendant-marker"))}).write_text('leaked')`;
		return `import sys,time,subprocess\nsubprocess.Popen([sys.executable,'-c',${JSON.stringify(child)}])\ntime.sleep(10)\n`;
	}, 50);
	await expect(f.worker.layout(f.input, 1)).rejects.toThrow("deadline"); expect(f.worker.hasActiveEffect()).toBe(false);
	await new Promise(resolve => setTimeout(resolve, 550)); await expect(access(join(f.root, "descendant-marker"))).rejects.toThrow();
	const cancellation = await fixture("import time\ntime.sleep(10)\n");
	const stop = new AbortController(), work = cancellation.worker.layout(cancellation.input, 1, stop.signal); stop.abort(new Error("caller stopped"));
	await expect(work).rejects.toThrow("caller stopped"); await cancellation.worker.stop(); expect(cancellation.worker.hasActiveEffect()).toBe(false);
});

test.skipIf(process.platform === "win32")("layout joins descendants after valid output and closed leader pipes", async () => {
	const f = await fixture(root => `import sys,os,json,subprocess,pathlib\npathlib.Path(${JSON.stringify(join(root, "group"))}).write_text(str(os.getpgrp()))\nsubprocess.Popen([sys.executable,'-c','import time;time.sleep(10)'],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)\nprofile=sys.argv[sys.argv.index('--profile')+1]\nprint(json.dumps({'page':1,'profile':profile,'coordinate_system':'pdf_canvas_top_left','width':100,'height':100,'blocks':[],'reading_order':[],'warnings':[]}))\n`);
	await expect(f.worker.layout(f.input, 1)).resolves.toMatchObject({ page: 1 });
	const { readFile } = await import("node:fs/promises");
	const group = Number(await readFile(join(f.root, "group"), "utf8"));
	expect(() => process.kill(-group, 0)).toThrowError(expect.objectContaining({ code: "ESRCH" }));
	expect(f.worker.hasActiveEffect()).toBe(false);
});

function pdf(rotation: number): Buffer {
	const stream = "1 0 0 rg 0 0 100 75 re f\n0 0 1 rg 0 75 100 75 re f\n";
	const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 150] /Rotate ${rotation} /Resources << >> /Contents 4 0 R >>`, `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`];
	let text = "%PDF-1.4\n", offsets = [0];
	for (let n = 0; n < objects.length; n++) { offsets.push(Buffer.byteLength(text)); text += `${n + 1} 0 obj\n${objects[n]}\nendobj\n`; }
	const xref = Buffer.byteLength(text); text += `xref\n0 5\n0000000000 65535 f \n${offsets.slice(1).map(o => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
	return Buffer.from(text);
}
test("region coordinates select the original displayed pixels at every page rotation", async () => {
	const f = await fixture();
	for (const rotation of [0, 90, 180, 270]) {
		const path = join(f.root, `page-${rotation}.pdf`); await writeFile(path, pdf(rotation));
		const region: DocumentRegion = { page: 1, bbox: [10, 10, 30, 30], unit: "pdf_canvas_top_left" };
		const actual = await f.worker.file(path, { operation: "render", page: 1, region });
		expect(actual.image?.region).toEqual(region); expect(actual.image?.width).toBe(80); expect(actual.image?.height).toBe(80);
		if (rotation === 0) {
			// A full-page request must not accept a response labeled as a crop.
			const helper = join(f.root, "unexpected-crop.py"); await writeFile(helper, `print(${JSON.stringify(JSON.stringify(actual))})\n`);
			const malformed = new DocumentWorker({ ...testNativeOwner, pythonExecutable: runtimePaths().python, workerPath: helper }); owners.push(malformed);
			await expect(malformed.file(path, { operation: "render", page: 1 })).rejects.toThrow("mismatched region");
			// An explicitly supplied empty crop must not become an omitted crop in the helper CLI.
			expect(() => execFileSync(runtimePaths().python, ["python/document_worker.py", "--file", path, "--operation", "render", "--page", "1", "--region", "{}"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })).toThrow("PDF region requires");
		}
		const image = join(f.root, "actual.png"); await writeFile(image, Buffer.from(actual.image!.data, "base64"));
		const value = execFileSync(runtimePaths().python, ["-c", "import pypdfium2 as p,sys;from PIL import Image;d=p.PdfDocument(sys.argv[1]);b=d[0].render(scale=4);expected=b.to_pil().crop((40,40,120,120));actual=Image.open(sys.argv[2]);assert expected.tobytes()==actual.tobytes();print('matched')", path, image], { encoding: "utf8" }); expect(value.trim()).toBe("matched");
		await expect(f.worker.file(path, { operation: "render", page: 1, region: { ...region, bbox: [0, 0, 1000, 1000] } })).rejects.toThrow("outside");
	}
});

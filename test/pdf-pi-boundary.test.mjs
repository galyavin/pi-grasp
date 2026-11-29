import { runtimePaths } from "../dist/core/runtime-paths.js";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

process.env.PI_OFFLINE = "1";
process.env.PI_SKIP_VERSION_CHECK = "1";
process.env.PI_TELEMETRY = "0";
const root = resolve(import.meta.dirname, "..");
const runtime = runtimePaths().python;
const moduleUrl = (path) => JSON.stringify(pathToFileURL(join(root, path)).href);

for (const blockImages of [false, true]) test(`production PDF images through Pi (blockImages=${blockImages})`, { skip: !existsSync(runtime) }, async () => {
	const temp = await mkdtemp(join(root, "test/.pdf-pi-"));
	let session;
	try {
		const agentDir = join(temp, "agent"), sessions = join(temp, "sessions"), capture = join(temp, "capture.json");
		await Promise.all([mkdir(agentDir), mkdir(sessions)]);
		const extension = join(temp, "extension.ts");
		await writeFile(extension, `
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createAssistantMessageEventStream } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai"))};
import { createWebReadTool } from ${moduleUrl("dist/core/web.js")};
import { DocumentWorker } from ${moduleUrl("dist/core/document-worker.js")};
const capture = {};
const save = () => writeFile(${JSON.stringify(capture)}, JSON.stringify(capture));
const hash = data => createHash('sha256').update(Buffer.from(data, 'base64')).digest('hex');
function reply(model, content, stopReason) {
 return { role:'assistant', content, api:model.api, provider:model.provider, model:model.id, stopReason, timestamp:Date.now(), usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}} };
}
let calls = 0;
function stream(model, context) {
 const events = createAssistantMessageEventStream();
 void (async () => {
  try {
   if (++calls === 1) {
    const toolCall = { type:'toolCall', id:'pdf-call', name:'web_read', arguments:{url:'https://fixture.test/page.pdf',pages:[1],include_images:true} };
    const message = reply(model, [toolCall], 'toolUse');
    events.push({type:'start',partial:message});
    events.push({type:'toolcall_start',contentIndex:0,partial:message});
    events.push({type:'toolcall_end',contentIndex:0,toolCall,partial:message});
    events.push({type:'done',reason:'toolUse',message});
   } else {
    const result = context.messages.find(m => m.role === 'toolResult' && m.toolName === 'web_read');
    if (calls !== 2 || !result) throw new Error('Unexpected provider dispatch');
    capture.calls = calls; capture.is_error = result.isError;
    capture.texts = result.content.filter(c => c.type === 'text').map(c => c.text);
    capture.images = result.content.filter(c => c.type === 'image').map(c => hash(c.data));
    await save();
    const message = reply(model,[{type:'text',text:'received'}],'stop');
    events.push({type:'done',reason:'stop',message});
   }
  } catch (error) {
   const message = reply(model,[],'error'); message.errorMessage = String(error);
   events.push({type:'error',reason:'error',error:message});
  } finally { events.end(); }
 })();
 return events;
}
export default function(pi) {
 pi.registerProvider('pdf-boundary', { baseUrl:'http://127.0.0.1:9/unused', apiKey:'offline', api:'pdf-boundary', streamSimple:stream,
  models:[{id:'fixture',name:'fixture',reasoning:false,input:['text','image'],inputLimits:{images:{resize:{maxWidth:2000,maxHeight:2000,maxBytes:4718592}}},cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:32000,maxTokens:256}] });
 const worker = new DocumentWorker();
 const tool = createWebReadTool(undefined,async () => new Response(await readFile(${JSON.stringify(join(root, "test/fixtures/documents/native.pdf"))}),{headers:{'content-type':'application/pdf'}}),undefined,worker);
 pi.registerTool({...tool, async execute(...args) { try { return await tool.execute(...args); } finally { await worker.stop(); } }});
 pi.on('tool_result', async event => { if(event.toolName === 'web_read') { capture.attached = event.content.filter(c => c.type === 'image').map(c => hash(c.data)); await save(); } });
}
`);
		const settingsManager = SettingsManager.inMemory({ images: { autoResize: true, blockImages }, compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
		const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json"), modelsStorePath: join(agentDir, "models-store.json"), refreshOnCreate: false });
		const loader = new DefaultResourceLoader({ cwd: temp, agentDir, settingsManager, additionalExtensionPaths: [extension], noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, systemPrompt: "Offline tool delivery fixture." });
		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, []);
		({ session } = await createAgentSession({ cwd: temp, agentDir, modelRuntime, resourceLoader: loader, settingsManager, sessionManager: SessionManager.create(temp, sessions), tools: ["web_read"] }));
		await session.bindExtensions({ mode: "print" });
		await session.setModel(modelRuntime.getModel("pdf-boundary", "fixture"));
		await session.prompt("Read the fixture PDF once."); await session.waitForIdle();
		const result = JSON.parse(await readFile(capture, "utf8"));
		assert.equal(result.calls, 2); assert.equal(result.is_error, false);
		assert.equal(result.attached.length, 1);
		assert.match(result.texts.join("\n"), /31415/);
		if (blockImages) { assert.deepEqual(result.images, []); assert.ok(result.texts.includes("Image reading is disabled.")); }
		else assert.deepEqual(result.images, result.attached);
		assert.equal(JSON.parse(result.texts[0]).visual.model_visibility, "not_verified");
	} finally { session?.dispose(); await rm(temp, { recursive: true, force: true }); }
});

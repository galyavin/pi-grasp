import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { WebRuntime } from "../dist/core/web-runtime.js";

process.env.PI_OFFLINE = "1";
process.env.PI_SKIP_VERSION_CHECK = "1";
process.env.PI_TELEMETRY = "0";
const root = resolve(import.meta.dirname, "..");
const moduleUrl = path => JSON.stringify(pathToFileURL(join(root, path)).href);
const chart = `<canvas id="chart" width="640" height="360"></canvas><script>
const x=chart.getContext('2d');x.fillStyle='white';x.fillRect(0,0,640,360);x.fillStyle='#111827';x.font='24px sans-serif';x.fillText('Requests per second',24,36);x.font='20px sans-serif';x.fillText('Alpha: 40',24,94);x.fillText('Beta: 80',24,154);x.fillStyle='#2463eb';x.fillRect(160,70,160,32);x.fillStyle='#16a34a';x.fillRect(160,130,320,32);x.fillStyle='#111827';x.fillText('Larger is better; same hardware',24,230);
</script>`;

for (const blockImages of [false, true]) test(`visual research through real Pi (blockImages=${blockImages})`, async () => {
	const temp = await mkdtemp(join(root, "test/.visual-pi-"));
	let session, bootstrap, image;
	const server = createServer((req, res) => {
		if (req.url === "/chart.png") { res.writeHead(200, { "content-type": "image/png" }); res.end(image); return; }
		res.writeHead(200, { "content-type": "text/html" });
		res.end(`<body style="margin:0">${req.url === "/below" ? '<p style="height:1800px">Article before figure</p>' : ''}${chart}</body>`);
	});
	try {
		await new Promise(r => server.listen(0, "127.0.0.1", r));
		const base = `http://127.0.0.1:${server.address().port}`;
		bootstrap = new WebRuntime({}, { publicWebTestPolicy: { allowPrivateOrigins: new Set([base]) } }, process.env.PI_GRASP_TEST_BROWSER);
		image = (await bootstrap.capture(base, { selector: "#chart", wait_ms: 0 })).bytes;
		await bootstrap.stop();
		assert.equal(bootstrap.hasLiveProcess(), false);
		const agentDir = join(temp, "agent"), sessions = join(temp, "sessions"), capturePath = join(temp, "capture.json");
		await Promise.all([mkdir(agentDir), mkdir(sessions)]);
		const extension = join(temp, "extension.ts");
		await writeFile(extension, `
import { writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createAssistantMessageEventStream } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai"))};
import { createWebViewTool } from ${moduleUrl("dist/core/web-visual.js")};
import { PublicWebClient } from ${moduleUrl("dist/core/public-web.js")};
import { WebRuntime } from ${moduleUrl("dist/core/web-runtime.js")};
const captures = { attached:{}, received:{} };
const save = () => writeFile(${JSON.stringify(capturePath)},JSON.stringify(captures));
const hash = data => createHash('sha256').update(Buffer.from(data,'base64')).digest('hex');
const base = ${JSON.stringify(base)};
const inputs=[{url:base+'/chart.png',mode:'image'},{url:base,mode:'screenshot',selector:'#chart',wait_ms:0},{url:base+'/below',mode:'screenshot',selector:'#chart',wait_ms:0}];
function reply(model,content,stopReason) { return {role:'assistant',content,api:model.api,provider:model.provider,model:model.id,stopReason,timestamp:Date.now(),usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}; }
let calls=0;
function stream(model,context) {
 const events=createAssistantMessageEventStream();
 void (async()=>{try {
  calls++;
  for(const result of context.messages.filter(m=>m.role==='toolResult'&&m.toolName==='web_view')) {
   captures.received[result.toolCallId]={error:result.isError,images:result.content.filter(c=>c.type==='image').map(c=>hash(c.data)),texts:result.content.filter(c=>c.type==='text').map(c=>c.text)};
  }
  await save();
  if(calls<=inputs.length) {
   const toolCall={type:'toolCall',id:'visual-'+calls,name:'web_view',arguments:inputs[calls-1]};
   const message=reply(model,[toolCall],'toolUse');
   events.push({type:'start',partial:message});events.push({type:'toolcall_start',contentIndex:0,partial:message});events.push({type:'toolcall_end',contentIndex:0,toolCall,partial:message});events.push({type:'done',reason:'toolUse',message});
  } else { events.push({type:'done',reason:'stop',message:reply(model,[{type:'text',text:'received three figures'}],'stop')}); }
 }catch(error){const message=reply(model,[],'error');message.errorMessage=String(error);events.push({type:'error',reason:'error',error:message});}finally{events.end();}})();return events;
}
export default function(pi) {
 pi.registerProvider('visual-boundary',{baseUrl:'http://127.0.0.1:9/unused',apiKey:'offline',api:'visual-boundary',streamSimple:stream,models:[{id:'fixture',name:'fixture',reasoning:false,input:['text','image'],inputLimits:{images:{resize:{maxWidth:2000,maxHeight:2000,maxBytes:4718592}}},cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:32000,maxTokens:256}]});
 const policy={allowPrivateOrigins:new Set([base])};const runtime=new WebRuntime({}, {publicWebTestPolicy:policy}, ${JSON.stringify(process.env.PI_GRASP_TEST_BROWSER)});const client=new PublicWebClient(policy);
 pi.registerTool(createWebViewTool(runtime,client.fetch.bind(client)));
 pi.on('tool_result',async event=>{if(event.toolName==='web_view'){captures.attached[event.toolCallId]=event.content.filter(c=>c.type==='image').map(c=>hash(c.data));await save();}});
 pi.on('session_shutdown',async()=>{await runtime.stop();captures.stopped=!runtime.hasLiveProcess();await save();});
}
`);
		const settingsManager = SettingsManager.inMemory({ images: { autoResize: true, blockImages }, compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
		const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json"), modelsStorePath: join(agentDir, "models-store.json"), refreshOnCreate: false });
		const loader = new DefaultResourceLoader({ cwd: temp, agentDir, settingsManager, additionalExtensionPaths: [extension], noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, systemPrompt: "Offline image delivery fixture." });
		await loader.reload(); assert.deepEqual(loader.getExtensions().errors, []);
		({ session } = await createAgentSession({ cwd: temp, agentDir, modelRuntime, resourceLoader: loader, settingsManager, sessionManager: SessionManager.create(temp, sessions), tools: ["web_view"] }));
		await session.bindExtensions({ mode: "print" }); await session.setModel(modelRuntime.getModel("visual-boundary", "fixture"));
		await session.prompt("Read the three visual fixtures."); await session.waitForIdle();
		const result = JSON.parse(await readFile(capturePath, "utf8"));
		assert.equal(Object.keys(result.received).length, 3);
		for (const [id, received] of Object.entries(result.received)) {
			assert.equal(received.error, false); assert.equal(result.attached[id].length, 1);
			const metadata = JSON.parse(received.texts[0]); assert.equal(metadata.image.sha256, result.attached[id][0]);
			assert.equal(metadata.model_visibility, "not_verified");
			if (blockImages) { assert.deepEqual(received.images, []); assert.ok(received.texts.includes("Image reading is disabled.")); }
			else assert.deepEqual(received.images, result.attached[id]);
		}
		assert.equal(result.attached['visual-1'][0], result.attached['visual-2'][0]);
		assert.equal(result.attached['visual-2'][0], result.attached['visual-3'][0]);
	} finally {
		try {
			try {
				if (session) {
					await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
					assert.equal(JSON.parse(await readFile(join(temp, "capture.json"), "utf8")).stopped, true);
				}
			}
			finally { session?.dispose(); await bootstrap?.stop(); }
		} finally { server.closeAllConnections(); await new Promise(r => server.close(r)); await rm(temp, { recursive: true, force: true }); }
	}
});

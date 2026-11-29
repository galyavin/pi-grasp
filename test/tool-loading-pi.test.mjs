import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { getCurrentTools } from "../node_modules/@earendil-works/pi-ai/dist/utils/transcript.js";
import { registerStandaloneSearchTools } from "../dist/core/host.js";

process.env.PI_OFFLINE = "1";
process.env.PI_SKIP_VERSION_CHECK = "1";
process.env.PI_TELEMETRY = "0";
const researchNames = ["document_prepare", "document_read", "document_search", "github_search", "web_crawl", "web_read", "web_search", "web_view"];
const core = ["read", "bash", "edit", "write"];
const call = (name, args) => ({ type: "toolCall", id: `call-${name}-${Math.random().toString(16).slice(2)}`, name, arguments: args });
const result = (context, name) => context.messages.filter(message => message.role === "toolResult" && message.toolName === name).at(-1);
const data = (context, name) => JSON.parse(result(context, name).content.find(block => block.type === "text").text);

async function fixture(t, options = {}) {
 const root = await mkdtemp(join(tmpdir(), "pi-research-loading-"));
 const agentDir = join(root, "agent"); await mkdir(agentDir);
 const file = join(root, "evidence.txt"); await writeFile(file, "The amber experiment used exactly 37 samples. Qualification: this was a pilot study.");
 const owners = [], sessions = [], frames = []; let replies = [];
 const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
 const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
 const stream = (model, context) => {
  const events = createAssistantMessageEventStream();
  const base = { role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  try {
   const tools = context.tools ?? getCurrentTools(context.messages);
   frames.push({ tools: JSON.parse(JSON.stringify(tools)), messages: JSON.parse(JSON.stringify(context.messages)), systemPrompt: context.systemPrompt });
   assert.ok(replies.length, "unexpected model request");
   const content = replies.shift()(context);
   const stopReason = content.some(block => block.type === "toolCall") ? "toolUse" : "stop";
   const message = { ...base, content, stopReason };
   events.push({ type: "done", reason: stopReason, message });
  } catch (error) {
   events.push({ type: "error", reason: "error", error: { ...base, content: [], stopReason: "error", errorMessage: String(error.stack) } });
  }
  events.end(); return events;
 };
 const resourceLoader = new DefaultResourceLoader({ cwd: root, agentDir, settingsManager, noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true, extensionFactories: [pi => {
  pi.registerProvider("research-loading-fixture", { baseUrl: "http://127.0.0.1:9/unused", api: "research-loading-fixture", apiKey: "offline", streamSimple: stream,
   models: [{ id: "fixture", name: "fixture", reasoning: false, input: ["text", "image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 512 }] });
  pi.registerTool({ name: "tuck_recall", label: "Recall fixture", description: "Unrelated host recall tool", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: "recall fixture" }], details: {} }) });
  owners.push(registerStandaloneSearchTools(pi, { documentLibrary: { directory: join(root, "store"), localRoots: [root] }, ...(options.eager ? { toolLoading: "eager" } : {}) }));
 }] });
 await resourceLoader.reload(); assert.deepEqual(resourceLoader.getExtensions().errors, []);
 async function open(manager = SessionManager.create(root, join(root, "sessions"))) {
  const { session } = await createAgentSession({ cwd: root, agentDir, modelRuntime, settingsManager, resourceLoader, sessionManager: manager, ...(options.tools ? { tools: options.tools } : {}), ...(options.excludeTools ? { excludeTools: options.excludeTools } : {}) });
  sessions.push(session); await session.bindExtensions({ mode: "print" });
  await session.setModel(modelRuntime.getModel("research-loading-fixture", "fixture"));
  return session;
 }
 t.after(async () => { for (const session of sessions) session.dispose(); await Promise.all(owners.map(owner => owner.shutdown())); await modelRuntime.settleCredentialWrites(); await settingsManager.flush(); await rm(root, { recursive: true, force: true }); });
 return { file, frames, open, root, async run(session, steps) {
  replies = steps; const before = frames.length;
  await session.prompt("Use the available tools for this fixture."); await session.waitForIdle();
  const error = session.messages.findLast(message => message.role === "assistant")?.errorMessage;
  assert.equal(error, undefined); assert.equal(replies.length, 0);
  return frames.slice(before);
 } };
}
const done = () => [{ type: "text", text: "done" }];

test("Pi carries only the selector initially, loads exact contracts, executes retained reads and preserves the selection", async t => {
 const f = await fixture(t); let session = await f.open();
 assert.deepEqual(session.getActiveToolNames(), [...core, "tuck_recall", "load_research"]);
 const frames = await f.run(session, [
  () => [call("load_research", { names: ["document_prepare", "document_read"] })],
  context => { assert.deepEqual(data(context, "load_research").loaded, ["document_prepare", "document_read"]); return [call("document_prepare", { file: f.file, request_key: "pilot", views: ["text"] })]; },
  context => [call("document_read", { source_id: data(context, "document_prepare").source_id })],
  context => { assert.match(data(context, "document_read").text, /37 samples.*Qualification/s); return done(); },
 ]);
 assert.equal(frames[0].tools.filter(tool => researchNames.includes(tool.name)).length, 0);
 assert.match(frames[0].tools.find(tool => tool.name === "load_research").description, /document_read/);
 assert.doesNotMatch(JSON.stringify(frames[0]), /local embedding does not make answering local/);
 assert.ok(frames[1].tools.some(tool => tool.name === "document_prepare" && tool.parameters.properties.request_key));
 assert.match(JSON.stringify(frames[1]), /local embedding does not make answering local/);
 const active = session.getActiveToolNames();
 await f.run(session, [() => [call("load_research", { names: ["document_read", "document_prepare"] })], context => { assert.deepEqual(data(context, "load_research").loaded, []); return done(); }]);
 assert.deepEqual(session.getActiveToolNames(), active);
 await f.run(session, [() => [call("load_research", { names: ["web_search", "made_up"] })], context => { assert.equal(result(context, "load_research").isError, true); return done(); }]);
 assert.deepEqual(session.getActiveToolNames(), active);
 const path = session.sessionManager.getSessionFile(); session.dispose();
 session = await f.open(SessionManager.open(path)); assert.deepEqual(session.getActiveToolNames(), active);
 await session.reload(); assert.deepEqual(session.getActiveToolNames(), active);
 // A compaction entry cuts conversational context; Pi must recover the loadout from the branch's system declarations.
 session.sessionManager.appendCompaction("Pilot study evidence retained.", session.sessionManager.getLeafId(), 24000);
 session.dispose(); session = await f.open(SessionManager.open(path));
 assert.deepEqual(session.getActiveToolNames(), active);
 await f.run(session, [() => [call("document_prepare", { action: "inspect" })], context => { assert.equal(data(context, "document_prepare").matched_sources, 1); return done(); }]);
});

test("excluded tools vanish from the catalog and cannot cause a partial activation", async t => {
 const f = await fixture(t, { excludeTools: ["web_view", "document_*"] }); const session = await f.open();
 const before = session.getActiveToolNames();
 const frames = await f.run(session, [() => [call("load_research", { names: ["web_read", "web_view"] })], context => { assert.equal(result(context, "load_research").isError, true); return done(); }]);
 const description = frames[0].tools.find(tool => tool.name === "load_research").description;
 assert.doesNotMatch(description, /web_view|document_prepare|document_read|document_search/);
 assert.deepEqual(session.getActiveToolNames(), before);
});

test("launch modifiers preload research without filtering recall; eager chats survive migration to lazy", async t => {
 const f = await fixture(t, { tools: ["+web_search", "+web_read", "+web_crawl"], excludeTools: ["web_view", "github_search", "document_prepare", "document_search", "document_read", "load_research"] });
 const session = await f.open(); const frames = await f.run(session, [done]);
 assert.ok(session.getActiveToolNames().includes("tuck_recall"));
 assert.ok(!session.getActiveToolNames().includes("load_research"));
 assert.deepEqual(frames[0].tools.filter(tool => researchNames.includes(tool.name)).map(tool => tool.name).sort(), ["web_crawl", "web_read", "web_search"]);
 const eager = await fixture(t, { eager: true }); let saved = await eager.open();
 assert.deepEqual(saved.getActiveToolNames().filter(name => researchNames.includes(name)).sort(), researchNames);
 assert.ok(!saved.getActiveToolNames().includes("load_research"));
 await eager.run(saved, [done]); const names = saved.getActiveToolNames(), path = saved.sessionManager.getSessionFile();
 saved.dispose(); const ordinary = await fixture(t); saved = await ordinary.open(SessionManager.open(path));
 assert.ok(saved.getActiveToolNames().includes("load_research"));
 assert.deepEqual(saved.getActiveToolNames().filter(name => name !== "load_research"), names);
});

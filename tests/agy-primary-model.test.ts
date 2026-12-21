import { offersAgyRoute } from "../extensions/_shared/agy-primary-route.js";
import { readCatalog, recordCatalogWindow, saveCatalog } from "../extensions/acp-agent/primary-host.js";
import { registerLocalAgyPrimary } from "../extensions/acp-agent/primary-local.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createAssistantMessageEventStream,
  getCurrentTools,
  isRetryableAssistantError,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Message
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  estimateTokens,
  defineTool,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionUIContext,
  type ProviderConfig
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  AGY_PRIMARY_NO_PI_CREDENTIAL,
  agyPrimaryProviderConfig, discoverAgyCatalog, geminiCombination, withObservedWindow,
  registerAgyPrimaryModel,
  AgyPrimaryRuntime,
  type AgyPrimaryCombination
} from "../extensions/acp-agent/primary-model.js";

import { forkWorkerSession } from "../extensions/worker/session.js";
import { WorkerReviewResultSubmitParams, validateWorkerResultInput } from "../extensions/worker/contract.js";
import nativeToolsExtension from "../extensions/native-tools/index.js";
import asyncShellExtension from "../extensions/async-shell/index.js";
import { MAX_PAGE_SOURCE_BYTES } from "../extensions/_shared/tool-result-pages.js";

const fakeAgy = fileURLToPath(new URL("./fixtures/primary-fake-agy.js", import.meta.url));

/** Pi level names differ from the ACP values on purpose, so the exact mapping is what gets proven. */
const HYDROGEN: AgyPrimaryCombination = {
  id: "gemini-4-hydrogen", name: "agy Gemini 4 Hydrogen (fixture)", acpModel: "gemini-4-hydrogen",
  thoughtLevels: { low: "thought-low", high: "thought-high" }, contextWindow: 1_000_000, maxTokens: 65_536
};
const PLAIN: AgyPrimaryCombination = { id: "gemini-plain", name: "agy plain (fixture)", acpModel: "gemini-plain", contextWindow: 1_000_000, maxTokens: 65_536 };
const DEFAULT_SCENARIO = {
  model: { current: "gemini-other", options: ["gemini-other", "gemini-4-hydrogen", "gemini-plain"] },
  thought: { current: "thought-medium", options: ["thought-low", "thought-medium", "thought-high"] },
  thoughtChunk: true
};
const ZERO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

type AltCall = { model: string; reasoning: string | undefined; messages: number };
type LogEntry = { event: string; names?: string[]; systemSha256?: string; method?: string; params?: any; model?: string; thought?: string | null; credentialEnv?: string[]; pid?: number };

function textStream(model: { api: Api; provider: string; id: string }, text: string, extra: Partial<AssistantMessage> = {}): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = { role: "assistant", content: [{ type: "text", text }], api: model.api, provider: model.provider, model: model.id, usage: ZERO_USAGE, stopReason: "stop", timestamp: Date.now(), ...extra };
  queueMicrotask(() => {
    stream.push({ type: "start", partial: { ...message, content: [] } });
    stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
    stream.end(message);
  });
  return stream;
}

/** An instrumented alternate provider: every call is recorded, so "never touched" is checkable. */
function alternateProvider(calls: AltCall[]): ProviderConfig {
  return {
    name: "Instrumented alternate", baseUrl: "https://alternate.invalid", apiKey: "alternate-fixture-only", api: "alt-fixture-api" as Api,
    models: [{ id: "alt-model", name: "Alternate", api: "alt-fixture-api" as Api, reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 8_000 }],
    streamSimple: (model, context, options) => {
      calls.push({ model: model.id, reasoning: options?.reasoning, messages: context.messages.length });
      return textStream(model, "alternate answered");
    }
  };
}

async function harness(scenario: object, options: { verifyEnrollment?(): void; onContextWindow?(id: string, size: number): void; combinations?: AgyPrimaryCombination[]; tools?: string[]; relay?: boolean | "active"; project?: boolean; history?: Message[]; forkHistory?: boolean; configure?: (api: ExtensionAPI, root: string) => void; confirm?: () => Promise<boolean>; cancelGraceMs?: number; startupTimeoutMs?: number; sessionCwd?: string } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-agy-primary-"));
  const agentDir = path.join(root, "agent");
  const logPath = path.join(root, "fake-agy.jsonl");
  const altCalls: AltCall[] = [];
  // Auto-compaction off; a tiny keep-recent budget lets a manual compaction reach the extension hook.
  const settings = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 1 } });
  const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerProvider("alt", alternateProvider(altCalls));
  let runtime: AgyPrimaryRuntime | undefined;
  const loader = new DefaultResourceLoader({
    cwd: root, agentDir, settingsManager: settings, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt: "Offline agy primary fixture",
    extensionFactories: [{ name: "agy-primary-fixture", factory: (api: ExtensionAPI) => {
      options.configure?.(api, root);
      runtime = registerAgyPrimaryModel(api, {
        tools: options.relay === "active" ? "active" : options.relay ? options.tools : undefined,
        projectSystemPrompt: options.project,
        combinations: options.combinations ?? [HYDROGEN, PLAIN],
        verifyEnrollment: options.verifyEnrollment,
        onContextWindow: options.onContextWindow,
        launch: (_id, bridge, projection) => ({ ...(projection ? { setup: JSON.stringify(projection) } : {}), command: process.execPath, args: [fakeAgy], cwd: root, sessionCwd: options.sessionCwd, env: { PATH: process.env.PATH ?? "", PRIMARY_FAKE_AGY_SCENARIO: JSON.stringify(scenario), PRIMARY_FAKE_AGY_LOG: logPath, ...(projection ? { PRIMARY_FAKE_AGY_PROFILE: "1" } : {}), ...(bridge ? { PRIMARY_FAKE_AGY_RELAY: JSON.stringify({ socketPath: bridge.socketPath, token: bridge.token, name: bridge.mcpServer.name }) } : {}) } }),
        startupTimeoutMs: options.startupTimeoutMs ?? 20_000,
        cancelGraceMs: options.cancelGraceMs ?? 2_000
      });
    } }]
  });
  await loader.reload();
  const altModel = modelRuntime.getModel("alt", "alt-model");
  assert.ok(altModel);
  let sessionManager = options.forkHistory ? SessionManager.create(root, path.join(root, "parent")) : SessionManager.inMemory(root);
  for (const message of options.history ?? []) sessionManager.appendMessage(message);
  if (options.forkHistory) {
    const parentSessionFile = sessionManager.getSessionFile();
    assert.ok(parentSessionFile);
    const worker = forkWorkerSession({ parentSessionFile, workspaceRoot: root, sessionDir: path.join(root, "worker"), sessionId: "history-fixture-worker" });
    assert.equal(worker.parentSessionFile, parentSessionFile);
    sessionManager = SessionManager.open(worker.sessionFile, worker.sessionDir);
  }
  const { session } = await createAgentSession({
    cwd: root, agentDir, modelRuntime, model: altModel, thinkingLevel: "off", settingsManager: settings,
    resourceLoader: loader, sessionManager, tools: options.tools ?? []
  });
  await session.bindExtensions({ mode: "json", uiContext: { confirm: options.confirm ?? (async () => false), notify() {} } as unknown as ExtensionUIContext });
  const log = async (): Promise<LogEntry[]> => {
    try { return (await readFile(logPath, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as LogEntry); }
    catch { return []; }
  };
  const agy = (id: string) => {
    const model = modelRuntime.getModel("agy", id);
    assert.ok(model, `agy/${id} is registered`);
    return model;
  };
  const lastAssistant = (): AssistantMessage => {
    const message = [...session.messages].reverse().find((entry) => entry.role === "assistant");
    assert.ok(message && message.role === "assistant");
    return message as AssistantMessage;
  };
  return {
    root, session, modelRuntime, altModel, altCalls, log, agy, lastAssistant,
    async close() { await runtime?.dispose(); session.dispose(); await rm(root, { recursive: true, force: true }); }
  };
}

const methodsOf = (entries: LogEntry[]) => entries.filter((entry) => entry.event === "received").map((entry) => entry.method);

/** The fake logs from another process; allow a short, bounded delay before a cross-process observation. */
async function eventually(check: () => Promise<boolean>, label: string, timeoutMs = 3_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) assert.fail(label);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
const textOf = (message: AssistantMessage) => message.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("");
const thinkingOf = (message: AssistantMessage) => message.content.flatMap((block) => block.type === "thinking" ? [block.thinking] : []).join("");

test("the agy bootstrap receives Pi's projected system and declared tools, including an empty catalog", async () => {
  for (const tools of [[], ["read_fixture"]]) {
    const prompt = "Profile-only instructions\n\n---\nUnicode: café ☕";
    const h = await harness(DEFAULT_SCENARIO, { tools, relay: "active", project: true,
      configure(api) {
        api.registerTool(defineTool({ name: "read_fixture", label: "Read", description: "Read one fixture",
          parameters: Type.Object({}), async execute() { throw new Error("No tool should run"); } }));
        api.on("before_agent_start", () => ({ systemPrompt: prompt }));
      }
    });
    try {
      await h.session.setModel(h.agy("gemini-4-hydrogen"));
      h.session.setThinkingLevel("high");
      await h.session.prompt("ordinary user text");
      assert.equal(h.lastAssistant().stopReason, "stop", h.lastAssistant().errorMessage);
      const log = await h.log();
      assert.deepEqual(log.find(e => e.event === "profile-projection"), {
        event: "profile-projection", systemSha256: createHash("sha256").update(prompt).digest("hex"), names: tools
      });
      assert.deepEqual(log.find(e => e.event === "catalog")?.names ?? [], tools);
      assert.deepEqual(log.find(e => e.method === "session/prompt")?.params.prompt, [{ type: "text", text: "ordinary user text" }]);
      assert.equal(h.altCalls.length, 0);
    } finally { await h.close(); }
  }
});

test("the same ACP prompt receives top-level Pi results; denied writes do not execute", async () => {
  const executed: string[] = [];
  const approved: string[] = [];
  let confirmations = 0;
  const h = await harness(DEFAULT_SCENARIO, {
    relay: true, tools: ["read_fixture", "write_scratch"],
    confirm: async () => { confirmations++; return false; },
    configure(api, root) {
      api.registerTool(defineTool({
        name: "read_fixture", label: "Read fixture", description: "Read the demo fixture",
        parameters: Type.Object({ path: Type.Literal("fixture.txt") }),
        async execute(_id, input) {
          executed.push("read_fixture");
          return { content: [{ type: "text", text: await readFile(path.join(root, input.path), "utf8") }], details: {} };
        }
      }));
      api.registerTool(defineTool({
        name: "write_scratch", label: "Write scratch", description: "Write the demo fixture", exposure: "model-only",
        parameters: Type.Object({ path: Type.Literal("untouched.txt"), text: Type.String() }),
        async execute(_id, input) {
          executed.push("write_scratch");
          await writeFile(path.join(root, input.path), input.text);
          return { content: [{ type: "text", text: "written" }], details: {} };
        }
      }));
      api.on("tool_call", async (event, ctx) => {
        assert.equal(event.parentToolCallId, undefined);
        approved.push(event.toolName);
        if (event.toolName === "write_scratch" && !await ctx.ui.confirm("Write?", "Update the scratch fixture?")) return { block: true, reason: "User denied the scratch write." };
      });
    }
  });
  try {
    await writeFile(path.join(h.root, "fixture.txt"), "Pi returned a real file");
    await writeFile(path.join(h.root, "untouched.txt"), "unchanged");
    await h.session.setModel(h.agy("gemini-4-hydrogen"));
    h.session.setThinkingLevel("high");
    await h.session.prompt("run scratch tools");
    const reply = h.lastAssistant();
    assert.equal(reply.stopReason, "stop", reply.errorMessage);
    assert.equal(textOf(reply), "Pi returned a real file; write denied: true");
    assert.deepEqual(executed, ["read_fixture"]);
    assert.deepEqual(approved, ["read_fixture", "write_scratch"]);
    assert.equal(confirmations, 1);
    assert.equal(await readFile(path.join(h.root, "untouched.txt"), "utf8"), "unchanged");
    assert.deepEqual(h.session.messages.flatMap(m => m.role === "toolResult" ? [[m.toolName, m.isError]] : []), [["read_fixture", false], ["write_scratch", true]]);
    assert.equal(methodsOf(await h.log()).filter(m => m === "session/prompt").length, 1, "no extra ACP prompts for tool continuations");
    h.session.setThinkingLevel("low");
    await h.session.prompt("another turn");
    assert.equal(textOf(h.lastAssistant()), "agy[gemini-4-hydrogen|thought-low] echo: another turn", h.lastAssistant().errorMessage);
    assert.equal(methodsOf(await h.log()).filter(m => m === "session/new").length, 1);
    assert.equal(h.altCalls.length, 0);
  } finally { await h.close(); }
});

test("a 190612-byte Pi tool result is retrieved intact via top-level read_many with no replay", () => checkPages("original"));
test("a result over 1 MiB crosses the MCP proxy in more than 12 pages; its cursor expires on the same session", { timeout: 30_000 }, () => checkPages("large"));
test("Pi cancellation after 13 pages stops retrieval and prevents session reuse", { timeout: 30_000 }, () => checkPages("cancel"));

async function checkPages(mode: "original" | "large" | "cancel") {
  const content = [{ type: "text" as const, text: "" }];
  content[0]!.text = mode === "original" ? "x".repeat(190_612 - Buffer.byteLength(JSON.stringify(content))) : "🗺\t\"\\\n".repeat(90_000);
  const original = JSON.stringify(content);
  const bytes = Buffer.byteLength(original);
  if (mode === "original") assert.equal(bytes, 190_612);
  else assert.ok(bytes > 1_048_576);
  const calls: string[] = [];
  let executions = 0;
  const h = await harness({ ...DEFAULT_SCENARIO, useMcpProxy: true }, {
    relay: "active", tools: ["search_many", "read_many", "worker_result_submit"],
    configure(api) {
      nativeToolsExtension(api);
      api.registerTool(defineTool({
        name: "worker_result_submit", label: "Submit", description: "fixture only", exposure: "model-only",
        parameters: Type.Object({ outcome: Type.Literal("completed") }),
        async execute() { return { content: [{ type: "text", text: "typed fixture accepted" }], details: {} }; }
      }));
      api.on("tool_call", event => {
        assert.equal(event.parentToolCallId, undefined);
        calls.push(event.toolName);
      });
      api.on("tool_result", event => {
        if (event.toolName === "search_many") { executions++; return { content }; }
      });
    }
  });
  try {
    await h.session.setModel(h.agy(HYDROGEN.id));
    h.session.setThinkingLevel("high");
    if (mode === "cancel") {
      const pending = h.session.prompt("test result pages cancel");
      await eventually(async () => (await h.log()).some(e => e.event === "awaiting-page-cancel"), "13 pages received", 15_000);
      await h.session.abort();
      await pending;
      await eventually(async () => methodsOf(await h.log()).includes("session/cancel"), "ACP received cancellation");
      await h.session.prompt("do not reuse the cancelled prompt");
      assert.match(h.lastAssistant().errorMessage ?? "", /no longer trustworthy/);
      const log = await h.log();
      assert.equal(methodsOf(log).filter(m => m === "session/prompt").length, 1);
      assert.equal(log.some(e => e.event === "reassembled"), false);
      assert.deepEqual(calls, ["search_many", ...Array(12).fill("read_many")]);
      assert.equal(executions, 1);
      assert.equal(h.altCalls.length, 0);
      return;
    }
    await h.session.prompt("test result pages");
    assert.equal(textOf(h.lastAssistant()), "PAGED_OK", h.lastAssistant().errorMessage);
    const log = await h.log();
    const submission = log.find(e => e.event === "reassembled");
    assert.ok(submission);
    assert.deepEqual(submission, { event: "reassembled", isError: false, bytes, sha256: createHash("sha256").update(original).digest("hex"), pages: calls.length - 1 });
    if (mode === "large") assert.ok(calls.length - 1 > 12);
    assert.equal(methodsOf(log).filter(m => m === "session/prompt").length, 1);
    assert.equal(executions, 1);
    assert.equal(calls.at(-1), "worker_result_submit");
    assert.equal(calls[0], "search_many");
    assert.ok(calls.length >= 4 && calls.slice(1, -1).every(name => name === "read_many"));
    assert.deepEqual(h.session.messages.find(m => m.role === "toolResult")?.content, content);
    await h.session.prompt(mode === "large" ? "reuse expired page" : "another turn");
    assert.equal(h.lastAssistant().stopReason, "stop", h.lastAssistant().errorMessage);
    if (mode === "large") {
      assert.equal(textOf(h.lastAssistant()), "EXPIRED_OK");
      assert.equal(calls.at(-1), "read_many");
      assert.equal(executions, 1);
    }
    assert.equal(methodsOf(await h.log()).filter(m => m === "session/new").length, 1);
    assert.equal(methodsOf(await h.log()).filter(m => m === "session/prompt").length, 2);
    assert.equal(h.altCalls.length, 0);
  } finally { await h.close(); }
}

test("paged native tools preserve escaped bytes, error blocks and existing clipping notices", async t => {
  for (const source of ["read", "search", "shell", "error", "veto"]) await t.test(source, async () => {
    const h = await harness({ ...DEFAULT_SCENARIO, useMcpProxy: source === "veto" }, {
      relay: "active", tools: ["search_many", "read_many", "worker_result_submit", ...(source === "shell" ? ["shell_start", "shell_read"] : [])],
      configure(api) {
        if (source === "shell") asyncShellExtension(api);
        nativeToolsExtension(api);
        api.registerTool(defineTool({
          name: "worker_result_submit", label: "Submit", description: "fixture only", exposure: "model-only",
          parameters: Type.Object({ outcome: Type.Literal("completed") }),
          async execute() { return { content: [{ type: "text", text: "typed fixture accepted" }], details: {} }; }
        }));
        api.on("tool_call", event => {
          if (source === "veto" && event.toolName === "read_many") return { block: true, reason: "Page read denied by Pi" };
        });
        api.on("tool_result", event => {
          if ((source === "error" || source === "veto") && event.toolName === "search_many") {
            return { content: [{ type: "text", text: "🗺\t\"\\\n".repeat(9000) }, { type: "text", text: "final error block" }], isError: true };
          }
        });
      }
    });
    try {
      const file = source === "read" ? "\\".repeat(65_000) : "needle" + "🗺".repeat(33_000);
      await writeFile(path.join(h.root, "fixture.txt"), file);
      await h.session.setModel(h.agy(HYDROGEN.id));
      h.session.setThinkingLevel("high");
      await h.session.prompt(`test result pages ${source}`);
      assert.equal(textOf(h.lastAssistant()), source === "veto" ? "VETO_OK" : "PAGED_OK", h.lastAssistant().errorMessage);
      const log = await h.log();
      const results = h.session.messages.filter(m => m.role === "toolResult");
      const first = results[source === "shell" ? 1 : 0]!;
      const raw = JSON.stringify(first.content);
      assert.ok(Buffer.byteLength(raw) > 65_536);
      if (source === "veto") {
        assert.equal(results.length, 2);
        assert.equal(results[1]?.isError, true);
        assert.equal(log.some(e => e.event === "reassembled"), false);
        return;
      }
      if (source === "read") assert.match(raw, /continue with/);
      if (source === "search") assert.match(raw, /truncated/);
      if (source === "shell") assert.match(raw, /stdout tail/);
      assert.deepEqual(log.find(e => e.event === "reassembled"), { event: "reassembled", isError: source === "error",
        bytes: Buffer.byteLength(raw), sha256: createHash("sha256").update(raw).digest("hex"), pages: results.length - (source === "shell" ? 2 : 1) });
      assert.equal(methodsOf(log).filter(m => m === "session/prompt").length, 1);
    } finally { await h.close(); }
  });
});

test("without a pager the inline limit is exact; unsupported results fail closed", async t => {
  for (const source of ["inline", "no-reader", "image", "metadata", "oversize"]) await t.test(source, async () => {
    const h = await harness(DEFAULT_SCENARIO, {
      relay: "active", tools: ["search_many"],
      configure(api) {
        api.registerTool(defineTool({ name: "search_many", label: "Search", description: "fixture only", parameters: Type.Object({ searches: Type.Array(Type.Unknown()) }),
          async execute() {
            if (source === "image") return { content: [{ type: "image", mimeType: "image/png", data: "AQ==" }], details: {} };
            if (source === "metadata") return { content: [{ type: "text", text: "data", textSignature: "PRIVATE" }], details: {} };
            const size = source === "oversize" ? MAX_PAGE_SOURCE_BYTES + 1 : source === "inline" ? 65_536 : 65_537;
            const overhead = Buffer.byteLength(JSON.stringify([{ type: "text", text: "" }]));
            return { content: [{ type: "text", text: "X".repeat(size - overhead) }], details: {} };
          }
        }));
      }
    });
    try {
      await h.session.setModel(h.agy(HYDROGEN.id));
      h.session.setThinkingLevel("high");
      await h.session.prompt(`test result pages ${source}`);
      if (source === "inline") assert.equal(textOf(h.lastAssistant()), "INLINE_OK", h.lastAssistant().errorMessage);
      else assert.match(h.lastAssistant().errorMessage ?? "", source === "image" || source === "metadata" ? /bounded text/ : source === "oversize" ? /paging source limit/ : /active native read_many/);
      const log = await h.log();
      assert.equal(methodsOf(log).filter(m => m === "session/prompt").length, 1);
      assert.equal(log.some(e => e.event === "reassembled"), false);
      assert.equal(h.altCalls.length, 0);
    } finally { await h.close(); }
  });
});

test("unleased worker coalesces only the exact trailing context and trigger after a pending tool", async () => {
  const h = await harness(DEFAULT_SCENARIO, { relay: true, tools: ["read_many"],
    configure(api) {
      api.registerTool(defineTool({
        name: "read_many", label: "Read", description: "Synthetic read",
        parameters: Type.Object({ files: Type.Array(Type.Object({ path: Type.String() })) }),
        async execute() {
          api.sendMessage({ customType: "worker-run", content: "worker context", display: false }, { triggerTurn: false });
          api.sendMessage({ customType: "async-shell", content: "job finished", display: true }, { triggerTurn: true, deliverAs: "steer" });
          return { content: [{ type: "text", text: "PROFILE_FIXTURE_CONTENT" }], details: {} };
        }
      }));
    }
  });
  try {
    await h.session.setModel(h.agy(HYDROGEN.id));
    h.session.setThinkingLevel("high");
    await h.session.prompt("test profile read");
    assert.equal(h.lastAssistant().stopReason, "stop", h.lastAssistant().errorMessage);
    const events = await h.log();
    assert.equal(methodsOf(events).filter(m => m === "session/new").length, 1);
    assert.deepEqual(events.filter(e => e.method === "session/prompt").map(e => e.params.prompt), [
      [{ type: "text", text: "test profile read" }], [{ type: "text", text: "worker context" }, { type: "text", text: "job finished" }]
    ]);
    assert.equal(h.altCalls.length, 0);
  } finally { await h.close(); }
});

test("aborting during a Pi tool cancels the outstanding ACP continuation and prevents reuse", async () => {
  let underway!: () => void;
  const active = new Promise<void>(resolve => { underway = resolve; });
  const h = await harness(DEFAULT_SCENARIO, {
    relay: true, tools: ["read_fixture"],
    configure(api) {
      api.registerTool(defineTool({
        name: "read_fixture", label: "Read fixture", description: "Abort-aware fixture tool",
        parameters: Type.Object({ path: Type.Literal("fixture.txt") }),
        async execute(_id, _input, signal) {
          underway();
          await new Promise<void>(resolve => {
            if (signal?.aborted) resolve();
            else signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return { content: [{ type: "text", text: "late fixture result" }], details: {} };
        }
      }));
    }
  });
  try {
    await h.session.setModel(h.agy("gemini-4-hydrogen"));
    h.session.setThinkingLevel("high");
    const pending = h.session.prompt("cancel during scratch tool");
    let deadline: NodeJS.Timeout | undefined;
    try {
      await Promise.race([active, new Promise<never>((_resolve, reject) => { deadline = setTimeout(() => reject(new Error("fixture tool did not start")), 3000); })]);
    } finally { if (deadline) clearTimeout(deadline); }
    await h.session.abort();
    await pending;
    await eventually(async () => methodsOf(await h.log()).includes("session/cancel"), "ACP received cancellation");
    const pid = (await h.log()).find(entry => entry.event === "spawn")?.pid;
    assert.ok(pid);
    await eventually(async () => !pidAlive(pid), "the cancelled tool's ACP process was reaped");
    await h.session.prompt("do not reuse the cancelled prompt");
    assert.equal(h.lastAssistant().stopReason, "error");
    assert.match(h.lastAssistant().errorMessage ?? "", /no longer trustworthy/);
    assert.equal(methodsOf(await h.log()).filter(m => m === "session/prompt").length, 1);
    assert.equal(h.altCalls.length, 0);
  } finally { await h.close(); }
});

test("agy is an opt-in picker model with exactly its verified thinking levels; the existing default stays selected", async () => {
  const h = await harness(DEFAULT_SCENARIO);
  try {
    assert.equal(h.session.model?.provider, "alt", "registering agy does not replace the selected model");
    assert.ok(h.modelRuntime.getModel("alt", "alt-model"), "the alternate remains a choice");
    const hydrogen = h.agy("gemini-4-hydrogen");
    assert.equal(hydrogen.promptCache, undefined, "no prompt cache, so Pi's cache warmer never re-sends to agy");
    await h.session.setModel(hydrogen);
    assert.deepEqual(h.session.getAvailableThinkingLevels(), ["low", "high"], "only verified levels are offered");
    await h.session.setModel(h.agy("gemini-plain"));
    assert.deepEqual(h.session.getAvailableThinkingLevels(), ["off"], "no verified thought level means off only");
    assert.deepEqual(await h.log(), [], "selecting a model starts no agy process");
    assert.equal(h.altCalls.length, 0);
  } finally { await h.close(); }
});

test("a text turn runs only on agy after the exact model and thought level are set, confirmed and rechecked", async () => {
  const h = await harness(DEFAULT_SCENARIO, { sessionCwd: "/sandbox-only-workspace" });
  try {
    await h.session.setModel(h.agy("gemini-4-hydrogen"));
    h.session.setThinkingLevel("high");
    assert.equal(h.session.thinkingLevel, "high");
    await h.session.prompt("hello agy");
    let reply = h.lastAssistant();
    assert.equal(reply.stopReason, "stop", reply.errorMessage);
    assert.deepEqual([reply.provider, reply.model, reply.providerThinkingLevel], ["agy", "gemini-4-hydrogen", "thought-high"]);
    assert.equal(textOf(reply), "agy[gemini-4-hydrogen|thought-high] echo: hello agy", "answered under exactly the confirmed configuration");
    assert.equal(thinkingOf(reply), "thinking at thought-high");
    let log = await h.log();
    assert.deepEqual(methodsOf(log), ["initialize", "session/new", "session/set_config_option", "session/set_config_option", "session/prompt"]);
    assert.equal(log.find((entry) => entry.method === "session/new")?.params.cwd, "/sandbox-only-workspace", "ACP receives its own cwd, not the host transport path");
    const sets = log.filter((entry) => entry.method === "session/set_config_option").map((entry) => [entry.params.configId, entry.params.value]);
    assert.deepEqual(sets, [["agy-model", "gemini-4-hydrogen"], ["agy-thinking", "thought-high"]], "model first, then thought level, both before the prompt");
    assert.deepEqual(log.find((entry) => entry.event === "prompt-config"), { event: "prompt-config", model: "gemini-4-hydrogen", thought: "thought-high" });
    assert.deepEqual(log.find((entry) => entry.event === "spawn")?.credentialEnv, [], "no credential-like value is passed to agy");
    assert.equal(JSON.stringify(log).includes(AGY_PRIMARY_NO_PI_CREDENTIAL), false, "Pi's non-secret auth marker never reaches agy");

    // A thinking change is applied and rechecked before the next prompt, on the same agy session.
    h.session.setThinkingLevel("low");
    await h.session.prompt("again");
    reply = h.lastAssistant();
    assert.equal(textOf(reply), "agy[gemini-4-hydrogen|thought-low] echo: again", reply.errorMessage);
    assert.equal(reply.providerThinkingLevel, "thought-low");
    log = await h.log();
    assert.deepEqual(methodsOf(log).slice(5), ["session/set_config_option", "session/prompt"]);
    assert.deepEqual(log.filter((entry) => entry.method === "session/set_config_option").at(-1)?.params.value, "thought-low");
    assert.equal(log.filter((entry) => entry.event === "spawn").length, 1, "one agy process and ACP session for the Pi session");
    assert.equal(log.filter((entry) => entry.method === "session/prompt").length, 2);
    assert.equal(h.altCalls.length, 0, "the instrumented alternate provider was never called");

    // Documented upstream limitation, not a feature of this candidate: Pi's host API substitutes an unoffered request
    // (xhigh -> high) instead of refusing it. This proof covers choosing an offered picker entry; strict refusal of
    // arbitrary host requests needs a pre-dispatch host boundary that is not implemented here (see the report).
    h.session.setThinkingLevel("xhigh");
    assert.equal(h.session.thinkingLevel, "high");
  } finally { await h.close(); }
});

test("missing, unoffered, unconfirmed or moved selections refuse before any prompt, with no retry or fallback", async () => {
  const cases: Array<{ name: string; scenario: object; model?: string; error: RegExp; noSet?: boolean }> = [
    // Already current but not advertised: refused before any set_config_option, even though no set is needed.
    { name: "model already current but not offered", scenario: { ...DEFAULT_SCENARIO, model: { current: "gemini-4-hydrogen", options: ["gemini-other"] } }, error: /does not offer the verified model gemini-4-hydrogen/, noSet: true },
    { name: "thought level already current but not offered", scenario: { ...DEFAULT_SCENARIO, thought: { current: "thought-high", options: ["thought-low"] } }, error: /does not offer the verified thought level thought-high/, noSet: true },
    { name: "model withdrawn from the offer after it was set", scenario: { ...DEFAULT_SCENARIO, modelOfferAfterModelSet: ["gemini-other"] }, error: /stopped offering the verified model gemini-4-hydrogen after it was set/ },
    { name: "thought level withdrawn from the offer after it was set", scenario: { ...DEFAULT_SCENARIO, thoughtOfferAfterThoughtSet: ["thought-low"] }, error: /stopped offering the verified thought level thought-high after it was set/ },
    { name: "model withdrawn by the thought-level set (final recheck)", scenario: { ...DEFAULT_SCENARIO, modelOfferAfterThoughtSet: ["gemini-other"] }, error: /no longer offers the verified model gemini-4-hydrogen on its final configuration/ },
    { name: "no thought-level selector", scenario: { ...DEFAULT_SCENARIO, thought: null }, error: /exposed 0 thought-level selectors/ },
    { name: "duplicate thought-level selectors", scenario: { ...DEFAULT_SCENARIO, duplicateThoughtSelector: true }, error: /exposed 2 thought-level selectors/ },
    { name: "thought level not offered", scenario: { ...DEFAULT_SCENARIO, thought: { current: "thought-medium", options: ["thought-low", "thought-medium"] } }, error: /does not offer the verified thought level thought-high/ },
    { name: "thought level not confirmed", scenario: { ...DEFAULT_SCENARIO, thought: { ...DEFAULT_SCENARIO.thought, confirm: false } }, error: /did not confirm the verified thought level thought-high/ },
    { name: "no model selector", scenario: { ...DEFAULT_SCENARIO, model: null }, error: /exposed 0 model selectors/ },
    { name: "model not offered", scenario: { ...DEFAULT_SCENARIO, model: { current: "gemini-other", options: ["gemini-other"] } }, error: /does not offer the verified model gemini-4-hydrogen/ },
    { name: "model not confirmed", scenario: { ...DEFAULT_SCENARIO, model: { ...DEFAULT_SCENARIO.model, confirm: false } }, error: /did not confirm the verified model gemini-4-hydrogen/ },
    { name: "setting the thought level moved the model", scenario: { ...DEFAULT_SCENARIO, setThoughtMovesModel: "gemini-other" }, error: /changed the model away from gemini-4-hydrogen/ },
    { name: "unverified thought selector on a model verified without one", scenario: DEFAULT_SCENARIO, model: "gemini-plain", error: /advertises a thought level for a combination verified without one/ }
  ];
  for (const entry of cases) {
    const h = await harness(entry.scenario);
    try {
      await h.session.setModel(h.agy(entry.model ?? "gemini-4-hydrogen"));
      if (!entry.model) h.session.setThinkingLevel("high");
      await h.session.prompt(`refusal case: ${entry.name}`);
      const reply = h.lastAssistant();
      assert.equal(reply.stopReason, "error", entry.name);
      assert.match(reply.errorMessage ?? "", entry.error, entry.name);
      assert.equal(isRetryableAssistantError(reply), false, `${entry.name}: Pi does not auto-retry the refusal`);
      const log = await h.log();
      assert.equal(methodsOf(log).includes("session/prompt"), false, `${entry.name}: nothing was prompted`);
      assert.equal(methodsOf(log).filter((method) => method === "session/new").length, 1, `${entry.name}: exactly one attempt`);
      if (entry.noSet) assert.equal(methodsOf(log).includes("session/set_config_option"), false, `${entry.name}: refused before any set`);
      assert.equal(h.altCalls.length, 0, `${entry.name}: no fallback provider`);
    } finally { await h.close(); }
  }
});

const pidAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
};

async function agyPid(h: { log(): Promise<LogEntry[]> }): Promise<number> {
  const pid = (await h.log()).find((entry) => entry.event === "spawn")?.pid;
  assert.ok(typeof pid === "number" && pid > 0);
  return pid;
}

async function assertPoisonedAndReaped(h: Awaited<ReturnType<typeof harness>>, name: string, stop: "cancelled" | "end_turn") {
  const settledAt = Date.now();
  const pid = await agyPid(h);
  await eventually(async () => !pidAlive(pid), `${name}: the poisoned process was reaped`);
  const log = await h.log();
  const sessionId = log.find(entry => entry.method === "session/prompt")?.params.sessionId;
  assert.ok(sessionId, name);
  const events = log.filter(entry => entry.event === "cancel-ready" || entry.event === "prompt-stop" || entry.method === "session/cancel");
  assert.ok(events.every(entry => entry.params.sessionId === sessionId), `${name}: same ACP session`);
  if (stop === "cancelled") {
    assert.deepEqual(events.map(entry => entry.method ?? entry.event), ["cancel-ready", "session/cancel", "prompt-stop"], name);
  } else {
    // The prompt was already terminal. The peer may exit before reading a later cancel.
    assert.deepEqual(events.filter(entry => !entry.method).map(entry => entry.event), ["prompt-stop"], name);
  }
  const terminal = events.find(entry => entry.event === "prompt-stop")?.params;
  assert.equal(terminal?.stopReason, stop, name);
  // A refusal alone cannot distinguish a drained stop from a lost response:
  // the 2 s grace also returns the original refusal. Exclude cold startup.
  assert.ok(settledAt - terminal.receivedAt < 2_000, `${name}: prompt settled before cancellation grace expiry`);
  await h.session.prompt("again");
  assert.match(h.lastAssistant().errorMessage ?? "", /no longer trustworthy/, `${name}: the disturbed session is not reused`);
  const attempts = await h.log();
  assert.equal(attempts.filter(entry => entry.event === "spawn").length, 1, name);
  assert.equal(attempts.filter(entry => entry.method === "session/prompt").length, 1, name);
  assert.equal(h.altCalls.length, 0, name);
}

test("an abort or refusal ends within the cancellation grace even when agy is silent or ignores cancel, and the session is reaped", { timeout: 60_000 }, async () => {
  const GRACE = 300;
  const ready = async (h: Awaited<ReturnType<typeof harness>>): Promise<void> => {
    await h.session.setModel(h.agy("gemini-4-hydrogen"));
    h.session.setThinkingLevel("high");
  };

  // 1. Silent agy that ignores session/cancel: the abort wakes the wait, the grace ends it, agy is reaped.
  const silent = await harness({ ...DEFAULT_SCENARIO, promptMode: "silent-ignore-cancel" }, { cancelGraceMs: GRACE });
  try {
    await ready(silent);
    const turn = silent.session.prompt("wait forever").catch(() => undefined);
    await eventually(async () => methodsOf(await silent.log()).includes("session/prompt"), "the prompt reached agy");
    const abortedAt = Date.now();
    await silent.session.abort();
    await turn;
    const elapsed = Date.now() - abortedAt;
    assert.ok(elapsed < GRACE + 1_500, `the aborted turn settled ${elapsed} ms after abort`);
    assert.equal(silent.lastAssistant().stopReason, "aborted");
    assert.ok(methodsOf(await silent.log()).includes("session/cancel"), "session/cancel was sent before the grace expired");
    const pid = await agyPid(silent);
    await eventually(async () => !pidAlive(pid), "the uncooperative agy process was reaped");
    await silent.session.prompt("again");
    assert.match(silent.lastAssistant().errorMessage ?? "", /no longer trustworthy/);
    assert.equal((await silent.log()).filter((entry) => entry.event === "spawn").length, 1, "the poisoned session never starts another agy");
    assert.equal(silent.altCalls.length, 0);
  } finally { await silent.close(); }

  // 2. A cooperative prompt stops well inside the grace. Dispatch still poisoned the session, so its process must exit.
  const cooperative = await harness({ ...DEFAULT_SCENARIO, promptMode: "silent-honor-cancel" }, { cancelGraceMs: 10_000 });
  try {
    await ready(cooperative);
    const turn = cooperative.session.prompt("wait for cancel");
    await eventually(async () => (await cooperative.log()).some(entry => entry.event === "cancel-ready"), "the prompt is awaiting cancellation");
    const abortedAt = Date.now();
    await cooperative.session.abort();
    await turn;
    assert.ok(Date.now() - abortedAt < 2_000, "a cooperative cancel does not wait for the 10 s grace");
    assert.equal(cooperative.lastAssistant().stopReason, "aborted");
    await assertPoisonedAndReaped(cooperative, "cooperative cancel", "cancelled");
  } finally { await cooperative.close(); }

  // 3. Silent startup: an abort before agy is ready ends the turn at once; startup's own timeout reaps the process.
  const unready = await harness({ ...DEFAULT_SCENARIO, initializeMode: "silent" }, { cancelGraceMs: GRACE, startupTimeoutMs: 4_000 });
  try {
    await ready(unready);
    const turn = unready.session.prompt("never starts").catch(() => undefined);
    await eventually(async () => methodsOf(await unready.log()).includes("initialize"), "agy was started");
    const abortedAt = Date.now();
    await unready.session.abort();
    await turn;
    assert.ok(Date.now() - abortedAt < GRACE + 1_500, "the turn does not wait for agy startup");
    assert.equal(unready.lastAssistant().stopReason, "aborted");
    assert.deepEqual(methodsOf(await unready.log()), ["initialize"], "nothing beyond initialize reached agy");
    const pid = await agyPid(unready);
    await eventually(async () => !pidAlive(pid), "the silent agy was reaped by the startup timeout", 8_000);
    assert.equal(unready.altCalls.length, 0);
  } finally { await unready.close(); }

  // 4. A refused update with an uncooperative agy: refusal, cancel, bounded drain, reap — without any abort.
  const refusing = await harness({ ...DEFAULT_SCENARIO, nativeToolCall: true, promptMode: "silent-ignore-cancel" }, { cancelGraceMs: GRACE });
  try {
    await ready(refusing);
    const startedAt = Date.now();
    await refusing.session.prompt("tool then silence");
    assert.ok(Date.now() - startedAt < GRACE + 3_000, "the refused turn ends within startup plus the grace");
    assert.match(refusing.lastAssistant().errorMessage ?? "", /agy reported a tool call/);
    assert.ok(methodsOf(await refusing.log()).includes("session/cancel"));
    const pid = await agyPid(refusing);
    await eventually(async () => !pidAlive(pid), "the uncooperative agy process was reaped after the refusal");
    assert.equal(refusing.altCalls.length, 0);
  } finally { await refusing.close(); }

  // 5. agy finishes "normally" after the cancel: the late text is never delivered and the turn counts as cancelled.
  const late = await harness({ ...DEFAULT_SCENARIO, promptMode: "complete-after-cancel" }, { cancelGraceMs: 10_000 });
  try {
    await ready(late);
    const turn = late.session.prompt("finish anyway").catch(() => undefined);
    await eventually(async () => methodsOf(await late.log()).includes("session/prompt"), "the prompt reached agy");
    await late.session.abort();
    await turn;
    const reply = late.lastAssistant();
    assert.equal(reply.stopReason, "aborted");
    assert.equal(JSON.stringify(reply.content).includes("late text after cancel"), false, "text after the cancel is drained, not delivered");
    await late.session.prompt("again");
    assert.match(late.lastAssistant().errorMessage ?? "", /no longer trustworthy/);
  } finally { await late.close(); }

  // 6. Provider level, independent of how Pi waits: the stream itself settles within the grace after an abort.
  const directRoot = await mkdtemp(path.join(os.tmpdir(), "pi-agy-primary-direct-"));
  try {
    const logPath = path.join(directRoot, "fake-agy.jsonl");
    const scenario = { ...DEFAULT_SCENARIO, promptMode: "silent-ignore-cancel" };
    const runtime = new AgyPrimaryRuntime({
      combinations: [HYDROGEN], cancelGraceMs: GRACE, startupTimeoutMs: 20_000,
      launch: () => ({ command: process.execPath, args: [fakeAgy], cwd: directRoot, env: { PATH: process.env.PATH ?? "", PRIMARY_FAKE_AGY_SCENARIO: JSON.stringify(scenario), PRIMARY_FAKE_AGY_LOG: logPath } })
    });
    runtime.admitSession("direct");
    const config = agyPrimaryProviderConfig({ combinations: [HYDROGEN], launch: () => { throw new Error("unused"); } }, runtime);
    const model = { ...config.models![0]!, provider: "agy", baseUrl: "acp://agy" } as any;
    const readLog = async (): Promise<LogEntry[]> => {
      try { return (await readFile(logPath, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as LogEntry); }
      catch { return []; }
    };
    const controller = new AbortController();
    const result = runtime.stream(model, { messages: [{ role: "user", content: "direct", timestamp: Date.now() }] } as any, { sessionId: "direct", reasoning: "high", signal: controller.signal }).result();
    await eventually(async () => methodsOf(await readLog()).includes("session/prompt"), "the direct prompt reached agy");
    const abortedAt = Date.now();
    controller.abort();
    const message = await result;
    const elapsed = Date.now() - abortedAt;
    assert.ok(elapsed < GRACE + 1_000, `the provider stream settled ${elapsed} ms after abort`);
    assert.equal(message.stopReason, "aborted");
    assert.match(message.errorMessage ?? "", /did not stop within 300 ms after session\/cancel/);
    const pid = (await readLog()).find((entry) => entry.event === "spawn")?.pid;
    assert.ok(typeof pid === "number");
    await eventually(async () => !pidAlive(pid), "the uncooperative agy process was reaped");
    await runtime.dispose();
  } finally { await rm(directRoot, { recursive: true, force: true }); }
});

test("consecutive same-session config notices stay paired with their SDK validation before each setter reply", async () => {
  // Foreign frames between these would hide one-message read-ahead (HWM 1).
  const h = await harness({ ...DEFAULT_SCENARIO, configBeforeSet: "burst" });
  try {
    await h.session.setModel(h.agy(HYDROGEN.id));
    h.session.setThinkingLevel("low");
    await h.session.prompt("burst");
    const reply = h.lastAssistant();
    assert.equal(reply.stopReason, "stop", reply.errorMessage);
    assert.equal(textOf(reply), `agy[${HYDROGEN.id}|thought-low] echo: burst`);
    const methods = methodsOf(await h.log());
    assert.equal(methods.filter(method => method === "session/set_config_option").length, 2);
    assert.equal(methods.filter(method => method === "session/prompt").length, 1);
  } finally { await h.close(); }
});

test("the same reordered offers are strict while idle but allowed with an exact in-prompt selection", async () => {
  const model = { current: HYDROGEN.id, options: [HYDROGEN.id] };
  const thought = { current: "thought-high", options: ["thought-low", "thought-high"] };
  const options = [model, { ...thought, current: "thought-low" }].map((selector, i) => ({ id: i ? "agy-thinking" : "agy-model", type: "select",
    name: i ? "Thinking" : "Model", category: i ? "thought_level" : "model", currentValue: selector.current,
    options: [...selector.options].reverse().map(value => ({ name: value, value })) }));
  for (const idle of [true, false]) {
    const h = await harness({ model, thought, ...(idle ? { configBeforeSet: "reorder" } : { promptConfig: options }) });
    try {
      await h.session.setModel(h.agy(HYDROGEN.id));
      h.session.setThinkingLevel("low");
      await h.session.prompt("processing phase");
      const reply = h.lastAssistant();
      assert.equal(reply.stopReason, idle ? "error" : "stop", reply.errorMessage);
      assert.equal(methodsOf(await h.log()).includes("session/prompt"), !idle);
    } finally { await h.close(); }
  }
});

test("only a verified setter reply can supersede a consistent earlier configuration snapshot", async () => {
  for (const configBeforeSet of [true, "target", "missing", "change-id", "duplicate", "dropped", "withdraw", "drift", "error", "unconfirmed"] as const) {
    const h = await harness({ ...DEFAULT_SCENARIO, model: { current: HYDROGEN.id, options: [HYDROGEN.id] },
      thought: { current: "high", options: ["high", "thought-low", "other"], confirm: configBeforeSet !== "unconfirmed" },
      configBeforeSet: configBeforeSet === "unconfirmed" ? true : configBeforeSet });
    try {
      await h.session.setModel(h.agy(HYDROGEN.id));
      h.session.setThinkingLevel("low");
      await h.session.prompt("ordered update");
      const log = await h.log();
      const reply = h.lastAssistant();
      const accepted = configBeforeSet === true || configBeforeSet === "target";
      assert.equal(methodsOf(log).filter(method => method === "session/set_config_option").length, 1);
      assert.equal(methodsOf(log).filter(method => method === "session/prompt").length, accepted ? 1 : 0, String(configBeforeSet));
      assert.equal(reply.stopReason, accepted ? "stop" : "error", reply.errorMessage);
      if (accepted) assert.equal(textOf(reply), `agy[${HYDROGEN.id}|thought-low] echo: ordered update`);
      else if (configBeforeSet === "unconfirmed") assert.match(reply.errorMessage ?? "", /did not confirm/);
      else if (configBeforeSet !== "error") assert.match(reply.errorMessage ?? "", /unexpected agy selector update/);
      assert.equal(h.altCalls.length, 0);
    } finally { await h.close(); }
  }
});

test("unchanged config echo: SDK notification validation can drop selectors accepted in raw setter responses", async () => {
  for (const omitOptionNames of [false, true]) {
    const h = await harness({ ...DEFAULT_SCENARIO, omitOptionNames, promptConfig: "echo",
      promptMode: omitOptionNames ? "silent-honor-cancel" : "normal" });
    try {
      await h.session.setModel(h.agy(HYDROGEN.id));
      h.session.setThinkingLevel("low");
      await h.session.prompt("echo unchanged config");
      const log = await h.log();
      assert.equal(methodsOf(log).filter(method => method === "session/set_config_option").length, 2);
      const dispatched = log.find(entry => entry.event === "prompt-config");
      assert.equal(dispatched?.model, HYDROGEN.id);
      assert.equal(dispatched?.thought, "thought-low");
      assert.equal(h.altCalls.length, 0);
      const reply = h.lastAssistant();
      if (omitOptionNames) {
        assert.equal(reply.stopReason, "error");
        assert.match(reply.errorMessage ?? "", /model=missing; thought_level=missing; channel=new; config-seen-during-confirm=no/);
        await assertPoisonedAndReaped(h, "echo without option names", "cancelled");
      } else assert.equal(reply.stopReason, "stop", reply.errorMessage);
    } finally { await h.close(); }
  }
});

test("config refusals distinguish missing, ambiguous, unconfirmed and withdrawn selectors without native strings", async () => {
  const untrusted = "untrusted-".repeat(100);
  const model = { id: "agy-model", category: "model", name: untrusted, type: "select", currentValue: HYDROGEN.id,
    options: [HYDROGEN.id, untrusted].map(value => ({ name: value, value })) };
  const thought = { id: "agy-thinking", category: "thought_level", name: untrusted, type: "select", currentValue: "thought-low",
    options: [{ name: untrusted, value: "thought-low" }] };
  for (const [promptConfig, status] of [
    [[model], "model=match; thought_level=missing"],
    [[], "model=missing; thought_level=missing"],
    [[model, { ...thought, category: undefined }], "model=match; thought_level=prior-id-uncategorized"],
    [[model, thought, { ...thought, id: untrusted }], "model=match; thought_level=multiple"],
    [[{ ...model, currentValue: untrusted }, thought], "model=current-mismatch; thought_level=match"],
    [[{ ...model, options: model.options.slice(1) }, thought], "model=not-offered; thought_level=match"],
    [[{ ...model, options: model.options.slice(1), currentValue: untrusted }], "model=current-mismatch+not-offered; thought_level=missing"]
  ] as const) {
    const h = await harness({ ...DEFAULT_SCENARIO, promptConfig, promptMode: "silent-honor-cancel" });
    try {
      await h.session.setModel(h.agy(HYDROGEN.id));
      h.session.setThinkingLevel("low");
      await h.session.prompt(untrusted);
      assert.equal(h.lastAssistant().errorMessage,
        `agy primary refused: agy changed the confirmed model or thought level during the turn. ${status}; channel=new; config-seen-during-confirm=no.`);
      await assertPoisonedAndReaped(h, status, "cancelled");
    } finally { await h.close(); }
  }
  // Even with an intact, matching pair, do not let a malformed extra selector
  // disappear through SDK validation or accept two options sharing one ID.
  for (const extra of [{ ...thought, name: null }, { ...thought, category: "mode" }]) {
    const h = await harness({ ...DEFAULT_SCENARIO, promptConfig: [model, thought, extra], promptMode: "silent-honor-cancel" });
    try {
      await h.session.setModel(h.agy(HYDROGEN.id));
      h.session.setThinkingLevel("low");
      await h.session.prompt("ambiguous update");
      assert.match(h.lastAssistant().errorMessage ?? "", /invalid agy configuration notification/);
      await assertPoisonedAndReaped(h, "ambiguous config", "cancelled");
    } finally { await h.close(); }
  }
  const plain = await harness({ ...DEFAULT_SCENARIO, thought: null, promptMode: "silent-honor-cancel",
    promptConfig: [thought, { ...model, currentValue: PLAIN.id, options: [{ name: untrusted, value: PLAIN.id }] }] });
  try {
    await plain.session.setModel(plain.agy(PLAIN.id));
    await plain.session.prompt("no thought selector expected");
    assert.match(plain.lastAssistant().errorMessage ?? "", /model=match; thought_level=unexpected/);
    await assertPoisonedAndReaped(plain, "unexpected thought selector", "cancelled");
  } finally { await plain.close(); }
  const h = await harness({ ...DEFAULT_SCENARIO, promptConfig: [thought, model] });
  try {
    await h.session.setModel(h.agy(HYDROGEN.id));
    h.session.setThinkingLevel("low");
    await h.session.prompt("full matching update");
    assert.equal(h.lastAssistant().stopReason, "stop");
    assert.equal(h.altCalls.length, 0);
  } finally { await h.close(); }
});

test("mid-turn drift, agy-native tool calls and declared Pi tools are refused, and a disturbed agy session is not reused", async () => {
  for (const [name, scenario, error] of [
    ["mid-turn thought drift", { ...DEFAULT_SCENARIO, driftDuringPrompt: true }, /model=match; thought_level=current-mismatch; channel=new; config-seen-during-confirm=no/],
    ["mid-turn withdrawal of the offered thought level", { ...DEFAULT_SCENARIO, driftDuringPrompt: "withdraw-thought-offer" }, /model=match; thought_level=not-offered; channel=new; config-seen-during-confirm=no/],
    ["agy-native tool call", { ...DEFAULT_SCENARIO, nativeToolCall: true }, /agy reported a tool call/]
  ] as const) {
    for (const promptMode of ["silent-honor-cancel", "normal"] as const) {
      const label = `${name} (${promptMode})`;
      const h = await harness({ ...scenario, promptMode });
      try {
        await h.session.setModel(h.agy("gemini-4-hydrogen"));
        h.session.setThinkingLevel("high");
        await h.session.prompt("first");
        assert.match(h.lastAssistant().errorMessage ?? "", error, label);
        await assertPoisonedAndReaped(h, label, promptMode === "silent-honor-cancel" ? "cancelled" : "end_turn");
      } finally { await h.close(); }
    }
  }
  const withTools = await harness(DEFAULT_SCENARIO, { tools: ["read"] });
  try {
    await withTools.session.setModel(withTools.agy("gemini-4-hydrogen"));
    withTools.session.setThinkingLevel("high");
    await withTools.session.prompt("use a tool");
    assert.match(withTools.lastAssistant().errorMessage ?? "", /relays no Pi tools to agy, and the request declares 1/);
    assert.deepEqual(await withTools.log(), [], "refused before agy was started");
    assert.equal(withTools.altCalls.length, 0);
  } finally { await withTools.close(); }
});

test("Pi-side summaries stay local; mid-chat model switching transfers history only to a fresh agy backend", async (t) => {
  const h = await harness(DEFAULT_SCENARIO, { project: true });
  try {
    await h.session.prompt("previous provider turn");
    await h.session.setModel(h.agy("gemini-4-hydrogen"));
    h.session.setThinkingLevel("high");
    await h.session.prompt("remember this");
    assert.equal(h.lastAssistant().stopReason, "stop", h.lastAssistant().errorMessage);
    await h.session.prompt("and this");
    assert.equal(h.lastAssistant().stopReason, "stop", h.lastAssistant().errorMessage);
    const compaction = await h.session.compact().then(() => "resolved", (error: unknown) => error instanceof Error ? error.message : String(error));
    t.diagnostic(`compaction outcome: ${compaction}`);
    const usage = h.session.getContextUsage();
    // Unpatched npm Pi reaches the legacy veto; the fork explains native ownership first.
    assert.equal(compaction, usage && "providerManaged" in usage
      ? "agy manages its own context. Pi compaction is unavailable." : "Compaction cancelled");
    assert.equal(h.altCalls.length, 1, "compaction did not reach the alternate provider");
    assert.equal((await h.log()).filter((entry) => entry.method === "session/prompt").length, 2, "and sent no summary prompt to agy");

    await h.session.setModel(h.altModel);
    await h.session.prompt("alternate turn");
    await h.session.setModel(h.agy("gemini-4-hydrogen"));
    await h.session.prompt("back to agy");
    assert.equal(h.lastAssistant().stopReason, "stop", h.lastAssistant().errorMessage);
    const log = await h.log();
    const prompts = log.filter((entry) => entry.method === "session/prompt").map((entry) => entry.params.prompt);
    assert.equal(prompts.length, 3);
    assert.deepEqual(prompts.map(p => p[0].text), ["remember this", "and this", "back to agy"]);
    assert.deepEqual(prompts.map(p => p.length), [2, 1, 2]);
    assert.equal(prompts[0][1].type, "resource");
    assert.deepEqual(JSON.parse(prompts[0][1].resource.text).messages, [
      { role: "user", text: "previous provider turn" }, { role: "assistant", content: [{ text: "alternate answered" }] }
    ]);
    const switched = JSON.parse(prompts[2][1].resource.text).messages;
    assert.deepEqual(switched.filter((m: {role: string}) => m.role === "user").map((m: {text: string}) => m.text),
      ["previous provider turn", "remember this", "and this", "alternate turn"]);
    assert.equal(log.filter(e => e.method === "session/new").length, 2);
    assert.equal(log.filter(e => e.method === "session/close").length, 1, "the stale ACP session was closed before replacement");
    assert.equal(h.altCalls.length, 2, "only explicitly selected turns reached the alternate provider");
  } finally { await h.close(); }
});

test("a durable worker fork supplies completed Pi tool history but not runtime-only data", async () => {
  const timestamp = Date.now();
  const h = await harness(DEFAULT_SCENARIO, { forkHistory: true, history: [
    { role: "user", content: "Review the inventory", timestamp },
    { role: "assistant", api: "alt-fixture-api" as Api, provider: "alt", model: "alt-model", timestamp,
      usage: ZERO_USAGE, stopReason: "toolUse", responseId: "PRIVATE_RESPONSE_ID", content: [
        { type: "thinking", thinking: "PRIVATE_REASONING", thinkingSignature: "PRIVATE_SIGNATURE" },
        { type: "text", text: "Checking the count" },
        { type: "toolCall", id: "INTERNAL_CALL_ID", name: "inventory", arguments: { SKU: "A12" } }
      ] },
    { role: "toolResult", toolCallId: "INTERNAL_CALL_ID", toolName: "inventory", isError: false, timestamp,
      content: [{ type: "text", text: "Six in stock" }], details: { internal: "PRIVATE_TOOL_DETAILS" } },
    { role: "assistant", api: "alt-fixture-api" as Api, provider: "alt", model: "alt-model", timestamp,
      usage: ZERO_USAGE, stopReason: "stop", content: [{ type: "text", text: "Count recorded" }] }
  ] });
  try {
    await h.session.setModel(h.agy("gemini-4-hydrogen"));
    h.session.setThinkingLevel("high");
    await h.session.prompt("Continue the inventory check");
    assert.equal(h.lastAssistant().stopReason, "stop", h.lastAssistant().errorMessage);
    const log = await h.log();
    const prompt = log.find(e => e.method === "session/prompt")?.params.prompt;
    assert.deepEqual(JSON.parse(prompt[1].resource.text).messages, [
      { role: "user", text: "Review the inventory" },
      { role: "assistant", content: [{ text: "Checking the count" }, { tool: "inventory", arguments: { SKU: "A12" } }] },
      { role: "toolResult", tool: "inventory", isError: false, text: "Six in stock" },
      { role: "assistant", content: [{ text: "Count recorded" }] }
    ]);
    assert.doesNotMatch(JSON.stringify(log), /PRIVATE_|INTERNAL_CALL_ID/);
    assert.equal(log.filter(e => e.method === "session/prompt").length, 1);
    assert.equal(h.altCalls.length, 0);
  } finally { await h.close(); }
});

test("history bounds, unsupported media, and missing capability fail closed rather than dropping history", async () => {
  const cases: { content: Extract<Message, { role: "user" }>["content"]; scenario: object; reason: RegExp; starts: number }[] = [
    { content: "☕".repeat(23_000), scenario: DEFAULT_SCENARIO, reason: /history exceeds the agy handoff limit/, starts: 0 },
    { content: [{ type: "image", data: "AAAA", mimeType: "image/png" }], scenario: DEFAULT_SCENARIO, reason: /history contains a non-text/, starts: 0 },
    { content: "prior text", scenario: { ...DEFAULT_SCENARIO, embeddedContext: false }, reason: /did not advertise embedded context/, starts: 1 }
  ];
  for (const { content, scenario, reason, starts } of cases) {
    const h = await harness(scenario, { history: [{ role: "user", content, timestamp: Date.now() }] });
    try {
      await h.session.setModel(h.agy("gemini-4-hydrogen"));
      h.session.setThinkingLevel("high");
      await h.session.prompt("What did I say before?");
      assert.match(h.lastAssistant().errorMessage ?? "", reason);
      const log = await h.log();
      assert.equal(log.filter(e => e.event === "spawn").length, starts);
      assert.equal(log.filter(e => e.method === "session/prompt").length, 0);
      assert.equal(h.altCalls.length, 0);
    } finally { await h.close(); }
  }
});

test("direct provider calls outside an agent turn, unverified levels and payload replacement are refused", async () => {
  const runtime = new AgyPrimaryRuntime({ combinations: [HYDROGEN], launch: () => { throw new Error("must not start agy"); } });
  const config = agyPrimaryProviderConfig({ combinations: [HYDROGEN], launch: () => { throw new Error("unused"); } }, runtime);
  const model = { ...config.models![0]!, provider: "agy", baseUrl: "acp://agy" } as any;
  const context = { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] as Message[] } as any;
  const refusal = async (options: object) => (await runtime.stream(model, context, options as any).result()).errorMessage ?? "";
  assert.match(await refusal({}), /no Pi session identity/);
  // Pi summaries can fall back to a freshly generated session id; such requests never start another agy session.
  assert.match(await refusal({ sessionId: "0193a5f0-fresh-summary-id", reasoning: "high" }), /not bound to an active Pi session/);
  runtime.admitSession("s");
  assert.match(await refusal({ sessionId: "s", reasoning: "medium" }), /thinking medium is not a verified gemini-4-hydrogen combination/);
  assert.match(await refusal({ sessionId: "s" }), /thinking off is not a verified/);
  assert.match(await refusal({ sessionId: "s", reasoning: "high", onPayload: () => ({ prompt: [{ type: "text", text: "other" }] }) }), /replaced the agy prompt payload/);
  assert.equal(config.apiKey, AGY_PRIMARY_NO_PI_CREDENTIAL);
  assert.equal(getCurrentTools(context.messages).length, 0);
});

test("seam probe: a provider-emitted tool call reaches a model-only tool through Pi's top-level loop; nested executeTool cannot", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-agy-primary-seam-"));
  const hooks: Array<{ tool: string; parent: string | undefined }> = [];
  const executed: string[] = [];
  let nestedOutcome = "";
  const requests: Message[][] = [];
  const probe: ProviderConfig = {
    name: "Relay seam probe", baseUrl: "https://probe.invalid", apiKey: "probe-fixture-only", api: "relay-probe-api" as Api,
    models: [{ id: "relay-probe", name: "Relay probe", api: "relay-probe-api" as Api, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 4_000 }],
    streamSimple: (model, context) => {
      requests.push(context.messages);
      const step = requests.length;
      if (step === 1) return textStream(model, "", { content: [{ type: "toolCall", id: "call-nested", name: "nested_probe", arguments: {} }], stopReason: "toolUse" });
      if (step === 2) return textStream(model, "", { content: [{ type: "toolCall", id: "call-control", name: "control_submit", arguments: { summary: "done" } }], stopReason: "toolUse" });
      return textStream(model, "relay complete");
    }
  };
  const settings = SettingsManager.inMemory({ compaction: { enabled: false } });
  const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerProvider("relay-probe", probe);
  const loader = new DefaultResourceLoader({
    cwd: root, agentDir: path.join(root, "agent"), settingsManager: settings, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt: "Seam probe",
    extensionFactories: [{ name: "seam-probe", factory: (api: ExtensionAPI) => {
      api.registerTool(defineTool({
        name: "control_submit", label: "Control submit", description: "Model-only control-plane fixture.", exposure: "model-only",
        parameters: Type.Object({ summary: Type.String() }, { additionalProperties: false }),
        async execute(_id, input) { executed.push(`control_submit:${input.summary}`); return { content: [{ type: "text", text: "submitted" }], details: {} }; }
      }));
      api.registerTool(defineTool({
        name: "nested_probe", label: "Nested probe", description: "Tries the nested path.", parameters: Type.Object({}),
        async execute(_id, _input, _signal, _update, ctx) {
          try {
            const outcome = await ctx.executeTool("control_submit", { summary: "nested" });
            nestedOutcome = JSON.stringify(outcome).slice(0, 400);
          } catch (error) { nestedOutcome = `threw: ${error instanceof Error ? error.message : String(error)}`; }
          return { content: [{ type: "text", text: "probed" }], details: {} };
        }
      }));
      api.on("tool_call", (event) => { hooks.push({ tool: event.toolName, parent: event.parentToolCallId }); return undefined; });
    } }]
  });
  try {
    await loader.reload();
    const model = modelRuntime.getModel("relay-probe", "relay-probe");
    assert.ok(model);
    const { session } = await createAgentSession({
      cwd: root, agentDir: path.join(root, "agent"), modelRuntime, model, thinkingLevel: "off", settingsManager: settings,
      resourceLoader: loader, sessionManager: SessionManager.inMemory(root), tools: ["nested_probe", "control_submit"]
    });
    await session.bindExtensions({ mode: "json", uiContext: { confirm: async () => false, notify() {} } as unknown as ExtensionUIContext });
    try {
      await session.prompt("probe the seam");
      t.diagnostic(`nested outcome: ${nestedOutcome}`);
      assert.deepEqual(getCurrentTools(requests[0]!).map((tool) => tool.name).sort(), ["control_submit", "nested_probe"], "model-only tools are declared to the model");
      assert.deepEqual(executed, ["control_submit:done"], "only the top-level call executed the model-only tool");
      assert.match(nestedOutcome, /"text":"Tool control_submit not found"/, "the nested path cannot even see the model-only tool");
      assert.match(nestedOutcome, /"isError":true/);
      assert.equal(hooks.find((hook) => hook.tool === "control_submit" && hook.parent === undefined)?.tool, "control_submit", "Pi's top-level tool_call hook saw it");
      const third = requests[2]!;
      const result = third.find((message) => message.role === "toolResult" && message.toolCallId === "call-control");
      assert.ok(result, "the provider's next request carries Pi's tool result");
      assert.equal(session.messages.at(-1)?.role, "assistant");
    } finally { session.dispose(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});


const NEON = geminiCombination("gemini-4-neon", ["high"]);
const NEON_SCENARIO = {
  model: { current: NEON.id, options: [NEON.id] },
  thought: { current: "high", options: ["high"] }
};

test("one Neon prompt delivers 24 Pi results and a typed review handoff without replay", { timeout: 30_000 }, () => reviewFixtures(24));
test("one Neon prompt delivers 600 Pi results and a typed review handoff past the old bridge quota", { timeout: 60_000 }, () => reviewFixtures(600));

async function reviewFixtures(count: 24 | 600) {
  const calls: string[] = [];
  const reads: number[] = [];
  const results: unknown[] = [];
  const h = await harness({ ...NEON_SCENARIO, reviewCount: count, useMcpProxy: count === 600 }, {
    combinations: [NEON], relay: true, tools: ["read_fixture", "worker_result_submit"],
    configure(api) {
      api.on("tool_call", event => { calls.push(event.toolName); });
      api.registerTool(defineTool({
        name: "read_fixture", label: "Read fixture", description: "Read a synthetic review input",
        parameters: Type.Object({ index: Type.Integer() }),
        async execute(_id, { index }) {
          reads.push(index);
          return { content: [{ type: "text", text: `fixture ${index}` }], details: {} };
        }
      }));
      api.registerTool(defineTool({
        name: "worker_result_submit", label: "Submit", description: "Fake review handoff", exposure: "model-only",
        parameters: WorkerReviewResultSubmitParams,
        async execute(_id, input) {
          results.push({ ...validateWorkerResultInput("review", input), artifacts: input.artifacts });
          return { content: [{ type: "text", text: "accepted" }], details: {} };
        }
      }));
    }
  });
  try {
    await h.session.setModel(h.agy(NEON.id));
    h.session.setThinkingLevel("high");
    await h.session.prompt("review many fixtures");
    assert.equal(textOf(h.lastAssistant()), "review submitted", h.lastAssistant().errorMessage);
    assert.deepEqual(reads, Array.from({ length: count }, (_, i) => i));
    assert.deepEqual(calls, [...Array(count).fill("read_fixture"), "worker_result_submit"]);
    assert.deepEqual(results, [{ outcome: "approve", summary: `Reviewed ${count} fixtures`, artifacts: ["review.md"] }]);
    assert.equal(methodsOf(await h.log()).filter(m => m === "session/prompt").length, 1);
    assert.equal(h.altCalls.length, 0);
  } finally { await h.close(); }
}

test("a Neon prompt can resume a Pi tool after four minutes without a primary-turn timeout", { timeout: 30_000 }, async t => {
  // Node's mocked timers do not control AbortSignal.timeout. Advance its deadlines
  // after the handshake, leaving socket I/O and the test watchdog on real time.
  const deadlines: Array<{ delay: number; controller: AbortController }> = [];
  const clock = t.mock.method(AbortSignal, "timeout", (delay: number) => {
    const controller = new AbortController();
    deadlines.push({ delay, controller });
    return controller.signal;
  });
  const marker = AbortSignal.timeout(240_000);
  const h = await harness(NEON_SCENARIO, { combinations: [NEON], relay: true, tools: ["read_many"],
    configure(api) {
      api.registerTool(defineTool({
        name: "read_many", label: "Read", description: "Synthetic slow read",
        parameters: Type.Object({ files: Type.Array(Type.Object({ path: Type.String() })) }),
        async execute() {
          for (const { delay, controller } of deadlines) if (delay <= 241_000) controller.abort();
          return { content: [{ type: "text", text: "PROFILE_FIXTURE_CONTENT" }], details: {} };
        }
      }));
    }
  });
  try {
    await h.session.setModel(h.agy(NEON.id));
    h.session.setThinkingLevel("high");
    await h.session.prompt("test profile read");
    assert.ok(marker.aborted, "the simulated clock passed the former deadline");
    assert.equal(textOf(h.lastAssistant()), "PROFILE_TOOL_ROUNDTRIP_OK", h.lastAssistant().errorMessage);
    assert.ok(!methodsOf(await h.log()).includes("session/cancel"));
    assert.equal(h.altCalls.length, 0);
  } finally { clock.mock.restore(); await h.close(); }
});

test("a mismatched Pi tool continuation still aborts the outstanding ACP prompt", { timeout: 30_000 }, async () => {
  const h = await harness(NEON_SCENARIO, { combinations: [NEON], relay: true, tools: ["read_many"],
    configure(api) {
      api.registerTool(defineTool({
        name: "read_many", label: "Read", description: "Synthetic read",
        parameters: Type.Object({ files: Type.Array(Type.Object({ path: Type.String() })) }),
        async execute() { return { content: [{ type: "text", text: "PROFILE_FIXTURE_CONTENT" }], details: {} }; }
      }));
      api.on("context", event => ({ messages: event.messages.map(message => message.role === "toolResult" ? { ...message, toolCallId: "wrong-id" } : message) }));
    }
  });
  try {
    await h.session.setModel(h.agy(NEON.id));
    h.session.setThinkingLevel("high");
    await h.session.prompt("test profile read");
    assert.match(h.lastAssistant().errorMessage ?? "", /does not match the outstanding agy continuation/);
    await eventually(async () => methodsOf(await h.log()).includes("session/cancel"), "mismatched continuation sent cancellation");
    assert.equal(methodsOf(await h.log()).filter(m => m === "session/prompt").length, 1);
    assert.equal(h.altCalls.length, 0);
  } finally { await h.close(); }
});

test("only the exact Neon catalog ID gets the nominal 1M window", () => {
  assert.equal(NEON.contextWindow, 1_000_000);
  assert.match(NEON.name, /nominal/);
  assert.equal(NEON.maxTokens, 4096);
  for (const id of ["gemini-4-hydrogen", "gemini-4-carbon", "gemini-4-neon-preview", "gemini-pro-orchestrator-neon"]) {
    const model = geminiCombination(id, ["high"]);
    assert.equal(model.contextWindow, 65_536, id);
    assert.equal(model.maxTokens, 4096, id);
  }
});

test("Neon continues across the former idle and pending-tool compaction threshold", async () => {
  for (const withTool of [false, true]) {
    const h = await harness(NEON_SCENARIO, { combinations: [NEON], relay: withTool, tools: withTool ? ["read_many"] : [],
      configure(api) {
        if (withTool) api.registerTool(defineTool({
          name: "read_many", label: "Read fixture", description: "Synthetic fixture",
          parameters: Type.Object({ files: Type.Array(Type.Object({ path: Type.Literal("fixture.txt") })) }),
          async execute() {
            return { content: [{ type: "text", text: "PROFILE_FIXTURE_CONTENT" + "x".repeat(60_000) }], details: {} };
          }
        }));
      }
    });
    try {
      await h.session.setModel(h.agy(NEON.id));
      h.session.setThinkingLevel("high");
      h.session.setAutoCompactionEnabled(true);
      const compactions: string[] = [];
      h.session.subscribe(event => { if (event.type === "compaction_start") compactions.push(event.reason); });
      // The fixture echoes the prompt. In the tool case only the 60k result crosses 49,152 tokens.
      await h.session.prompt("a".repeat(withTool ? 70_000 : 110_000));
      assert.equal(h.lastAssistant().stopReason, "stop", h.lastAssistant().errorMessage);
      if (withTool) {
        assert.ok(h.session.messages.reduce((total, message) => total + estimateTokens(message), 0) < 49_152);
        await h.session.prompt("test profile read");
        assert.equal(textOf(h.lastAssistant()), "PROFILE_TOOL_ROUNDTRIP_OK", h.lastAssistant().errorMessage);
      }
      assert.ok(h.session.messages.reduce((total, message) => total + estimateTokens(message), 0) > 49_152);
      await h.session.prompt("continue");
      assert.equal(h.lastAssistant().stopReason, "stop", h.lastAssistant().errorMessage);
      assert.deepEqual(compactions, []);
      const methods = methodsOf(await h.log());
      assert.equal(methods.filter(m => m === "session/new").length, 1);
      assert.equal(methods.filter(m => m === "session/prompt").length, withTool ? 3 : 2);
      assert.ok(!methods.includes("session/cancel"));
      assert.equal(h.altCalls.length, 0);
    } finally { await h.close(); }
  }
});

test("agy limit stops retain the reply and distinct notice without overflow recovery or ACP rebuild", async () => {
  for (const limitStop of ["max_tokens", "max_turn_requests"]) {
    const h = await harness({ ...NEON_SCENARIO, limitStop }, { combinations: [NEON] });
    try {
      await h.session.setModel(h.agy(NEON.id));
      h.session.setThinkingLevel("high");
      h.session.setAutoCompactionEnabled(true);
      const compactions: string[] = [];
      h.session.subscribe(event => { if (event.type === "compaction_start") compactions.push(event.reason); });
      await h.session.prompt("q".repeat(36_000)); // Echo makes the history too large to rebuild (>64 KiB).
      await h.session.prompt("reach limit");
      const reply = h.lastAssistant();
      assert.equal(reply.stopReason, "stop");
      assert.deepEqual(reply.usage, ZERO_USAGE);
      assert.match(textOf(reply), limitStop === "max_tokens" ? /^partial answer\s+\[agy: Token limit/ : /^partial answer\s+\[agy: Request limit/);
      await h.session.prompt("continue");
      assert.equal(textOf(h.lastAssistant()), `agy[${NEON.id}|high] echo: continue`, h.lastAssistant().errorMessage);
      assert.deepEqual(compactions, []);
      const methods = methodsOf(await h.log());
      assert.equal(methods.filter(m => m === "session/new").length, 1);
      assert.equal(methods.filter(m => m === "session/prompt").length, 3);
      assert.ok(!methods.includes("session/close"));
      await h.session.prompt("empty limit");
      assert.match(textOf(h.lastAssistant()), /^\[agy: /);
      assert.equal(h.altCalls.length, 0);
    } finally { await h.close(); }
  }
});

test("ACP usage_update raises Hydrogen's live window before the next barrier, never assistant usage", async () => {
  const id = "gemini-4-hydrogen";
  const models = [geminiCombination(id, ["high"]), NEON];
  const observations: Array<[string, number]> = [];
  const h = await harness({ ...NEON_SCENARIO, model: { current: NEON.id, options: [id, NEON.id] },
    usage: [{ size: 1_048_576, used: 0 }], staleUsage: true }, {
    combinations: models,
    onContextWindow(model, size) { observations.push([model, size]); }
  });
  try {
    await h.session.setModel(h.agy(id));
    h.session.setThinkingLevel("high");
    h.session.setAutoCompactionEnabled(true);
    const compactions: string[] = [];
    h.session.subscribe(event => { if (event.type === "compaction_start") compactions.push(event.reason); });
    assert.equal(h.session.model?.contextWindow, 65_536);
    await h.session.prompt("measure");
    assert.equal(h.lastAssistant().stopReason, "stop", h.lastAssistant().errorMessage);
    assert.deepEqual(h.lastAssistant().usage, ZERO_USAGE);
    assert.equal(h.agy(id).contextWindow, 1_048_576);
    assert.equal(h.session.model?.contextWindow, 1_048_576);
    assert.equal(h.session.thinkingLevel, "high");
    await h.session.prompt("a".repeat(110_000));
    assert.ok(h.session.messages.reduce((total, message) => total + estimateTokens(message), 0) > 49_152);
    await h.session.prompt("continue");
    assert.equal(textOf(h.lastAssistant()), `agy[${id}|high] echo: continue`);
    assert.deepEqual(compactions, []);
    await h.session.setModel(h.agy(NEON.id));
    await h.session.prompt("other model");
    assert.equal(h.lastAssistant().stopReason, "stop", h.lastAssistant().errorMessage);
    assert.equal(h.agy(NEON.id).contextWindow, 1_000_000);
    assert.deepEqual(observations, [[id, 1_048_576]]);
    assert.equal(methodsOf(await h.log()).filter(m => m === "session/new").length, 1);
    assert.equal(h.altCalls.length, 0);
  } finally { await h.close(); }
});

test("agy native context reports only the active session and model's latest snapshot, not cumulative usage", async () => {
  const reports: number[] = [];
  const h = await harness({ ...NEON_SCENARIO, usage: [{ size: 1_048_576, used: 0 }],
    laterUsage: [{ size: 1_048_576, used: 9000 }, { size: 1_048_576, used: 42 }] }, {
    combinations: [NEON], onContextWindow(_id, size) { reports.push(size); }
  });
  try {
    await h.session.setModel(h.agy(NEON.id));
    h.session.setThinkingLevel("high");
    const config = h.modelRuntime.getRegisteredProviderConfig("agy") as { providerManagedContext(session: string, id: string): unknown };
    const snapshot = () => config.providerManagedContext(h.session.sessionId, NEON.id);
    assert.equal(snapshot(), undefined);
    await h.session.prompt("first");
    assert.deepEqual(snapshot(), { used: 0, size: 1_048_576 });
    assert.equal(config.providerManagedContext("unrelated", NEON.id), undefined);
    assert.equal(config.providerManagedContext(h.session.sessionId, "gemini-4-hydrogen"), undefined);
    await h.session.prompt("second");
    assert.deepEqual(snapshot(), { used: 42, size: 1_048_576 });
    assert.deepEqual(reports, [1_048_576]);
    assert.deepEqual(h.lastAssistant().usage, ZERO_USAGE);
    assert.equal(h.session.getSessionStats().tokens.total, 0);
  } finally { await h.close(); }
});

test("scoped Ctrl+P restores the observed agy window before the next request", async () => {
  const id = "gemini-4-hydrogen";
  const h = await harness({ ...NEON_SCENARIO, model: { current: id, options: [id, NEON.id] },
    usage: [{ size: 1_048_576, used: 0 }] }, { combinations: [geminiCombination(id, ["high"]), NEON] });
  try {
    const stale = h.agy(id);
    h.session.setScopedModels([{ model: stale, thinkingLevel: "high" }, { model: h.agy(NEON.id), thinkingLevel: "high" }]);
    await h.session.setModel(stale);
    h.session.setThinkingLevel("high");
    h.session.setAutoCompactionEnabled(true);
    const compactions: string[] = [];
    h.session.subscribe(event => { if (event.type === "compaction_start") compactions.push(event.reason); });
    await h.session.prompt("measure");
    assert.equal(h.session.model?.contextWindow, 1_048_576);
    await h.session.prompt("a".repeat(110_000));
    assert.ok(h.session.messages.reduce((total, message) => total + estimateTokens(message), 0) > 49_152);
    assert.equal((await h.session.cycleModel())?.model.id, NEON.id);
    assert.equal((await h.session.cycleModel())?.model.id, id);
    assert.equal(stale.contextWindow, 65_536, "do not mutate scoped snapshots");
    assert.equal(h.session.model?.contextWindow, 1_048_576);
    assert.equal(h.session.thinkingLevel, "high");
    await h.session.prompt("continue");
    assert.equal(textOf(h.lastAssistant()), `agy[${id}|high] echo: continue`);
    assert.deepEqual(compactions, []);
    assert.equal(methodsOf(await h.log()).filter(m => m === "session/new").length, 1);
    assert.equal(h.altCalls.length, 0);
  } finally { await h.close(); }
});

test("agy refresh carries the latest live observation but not selectors or another enrollment", async () => {
  const ago = Date.now() - 1000;
  const observed = withObservedWindow(NEON, 1_048_576, ago);
  const refreshed = geminiCombination(NEON.id, ["low"]);
  const api = { on() {}, registerProvider() {} } as unknown as ExtensionAPI;
  const input = (): never => { throw new Error("no launch during metadata refresh"); };
  const update = registerLocalAgyPrimary(api, input, [observed, HYDROGEN]);
  assert.deepEqual(await update([refreshed]), [withObservedWindow(refreshed, 1_048_576, ago)]);
  const newer = withObservedWindow(refreshed, 900_000);
  assert.deepEqual(await update([newer]), [newer]);
  assert.deepEqual(await update([refreshed], input), [refreshed]);
});

test("re-observing the same agy window refreshes only its measurement timestamp", async () => {
  const ago = Date.now() - 1000;
  const measured = withObservedWindow(NEON, 1_048_576, ago);
  const h = await harness({ ...NEON_SCENARIO, usage: [{ size: measured.contextWindow, used: 0 }] }, {
    combinations: [measured],
    onContextWindow(id, size) { recordCatalogWindow(path.join(h.root, "catalog.json"), "seal", id, size); }
  });
  try {
    const cache = path.join(h.root, "catalog.json");
    saveCatalog(cache, "seal", [measured], ago);
    await h.session.setModel(h.agy(NEON.id));
    h.session.setThinkingLevel("high");
    await h.session.prompt("confirm");
    assert.equal(h.lastAssistant().stopReason, "stop", h.lastAssistant().errorMessage);
    assert.ok(readCatalog(cache, "seal")![0]!.windowObservedAt! > ago);
    assert.equal(JSON.parse(await readFile(cache, "utf8")).at, ago);
  } finally { await h.close(); }
});

test("ACP usage_update ignores malformed, foreign, drifted or stale-enrollment observations", async () => {
  const valid = { size: 1_048_576, used: 79 };
  const invalid = [{ ...valid, sessionId: "foreign" }, { size: 0, used: 0 }, { ...valid, size: 1.5 },
    { ...valid, used: -1 }, { ...valid, used: 1.5 }, { ...valid, size: 78 }, { ...valid, size: 1_000_000_000 }];
  for (const mode of ["invalid", "drift", "stale", "cache-error"]) {
    let checks = 0, observations = 0;
    const h = await harness({ ...NEON_SCENARIO, thought: { current: "high", options: ["high", "low"] },
      usage: mode === "invalid" ? invalid : [valid], driftDuringPrompt: mode === "drift" }, {
      combinations: [NEON],
      verifyEnrollment() { if (++checks > 2 && mode === "stale") throw new Error("switched enrollment"); },
      onContextWindow() { observations++; throw new Error("cache unavailable"); }
    });
    try {
      await h.session.setModel(h.agy(NEON.id));
      h.session.setThinkingLevel("high");
      await h.session.prompt("test");
      assert.equal(h.lastAssistant().stopReason, mode === "drift" ? "error" : "stop", mode);
      assert.equal(h.agy(NEON.id).contextWindow, mode === "cache-error" ? valid.size : 1_000_000, mode);
      assert.equal(observations, mode === "cache-error" ? 1 : 0, mode);
      assert.equal(h.altCalls.length, 0);
    } finally { await h.close(); }
  }
});

test("observed windows persist only in the bounded fresh catalog for that model, seal and binary", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalog-size-"));
  const file = path.join(root, "cache.json");
  try {
    const models = [NEON, geminiCombination("gemini-4-hydrogen", ["high"])];
    const at = Date.now() - 1000;
    saveCatalog(file, "seal", models, at);
    recordCatalogWindow(file, "other", NEON.id, 12345);
    recordCatalogWindow(file, "seal", "unknown", 12345);
    recordCatalogWindow(file, "seal", NEON.id, 999_999_999);
    assert.deepEqual(readCatalog(file, "seal"), models);
    recordCatalogWindow(file, "seal", NEON.id, 1_048_576);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const saved = JSON.parse(await readFile(file, "utf8"));
    assert.equal(saved.at, at);
    const decoded = readCatalog(file, "seal")!;
    assert.equal(decoded[0]!.contextWindow, 1_048_576);
    assert.doesNotMatch(decoded[0]!.name, /nominal/);
    assert.deepEqual(decoded[1], models[1]);
    assert.equal(readCatalog(file, "other"), undefined);
    for (const patch of [{ binary: "changed" }, { at: 0 }]) {
      await writeFile(file, JSON.stringify({ ...saved, ...patch }));
      recordCatalogWindow(file, "seal", NEON.id, 54321);
      assert.equal(readCatalog(file, "seal"), undefined);
    }
    for (const window of [{ size: 1_048_576, at: 0 }, { size: -2, at }, { size: 2.5, at }]) {
      saved.models[0].window = window;
      await writeFile(file, JSON.stringify(saved));
      assert.deepEqual(readCatalog(file, "seal"), models);
    }
    await chmod(file, 0o644);
    recordCatalogWindow(file, "seal", NEON.id, 54321);
    assert.equal(readCatalog(file, "seal"), undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("ACP catalog discovery uses per-model levels without inference and caches only for this seal", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalog-"));
  const log = path.join(root, "agent.log"), cache = path.join(root, "cache.json");
  const ids = ["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon"];
  const levels = [["low", "medium"], ["high", "xhigh"], ["high"]];
  const scenario = { model: { current: ids[0], options: [...ids, "claude-test", "gemini-../bad"] },
    thought: { current: "low", options: levels[0] }, levelsByModel: Object.fromEntries(ids.map((id, i) => [id, levels[i]])) };
  let cleaned = 0;
  const launch = { command: process.execPath, args: [fakeAgy], cwd: root, env: { PATH: process.env.PATH, PRIMARY_FAKE_AGY_LOG: log,
    PRIMARY_FAKE_AGY_SCENARIO: JSON.stringify(scenario) }, async cleanup() { cleaned++; } };
  try {
    const models = await discoverAgyCatalog(launch);
    assert.deepEqual(models, ids.map((id, i) => geminiCombination(id, levels[i]!)));
    assert.equal(cleaned, 1);
    const h = await harness(scenario, { combinations: models });
    try {
      assert.equal(h.session.model?.provider, "alt");
      const neon = h.agy("gemini-4-neon");
      assert.ok(offersAgyRoute([neon], "agy/gemini-4-neon:high"));
      assert.ok(!offersAgyRoute([neon], "agy/gemini-4-neon:low"));
      assert.ok(!offersAgyRoute([neon], "agy/gemini-4-carbon:high"));
      await h.session.setModel(neon);
      h.session.setThinkingLevel("high");
      await h.session.prompt("synthetic neon selection");
      assert.equal(h.lastAssistant().stopReason, "stop");
      assert.equal((await h.log()).find(row => row.event === "prompt-config")?.model, "gemini-4-neon");
      assert.equal(h.altCalls.length, 0);
    } finally { await h.close(); }
    saveCatalog(cache, "first", models);
    assert.deepEqual(readCatalog(cache, "first"), models);
    assert.equal(readCatalog(cache, "second"), undefined);
    const saved = JSON.parse(await readFile(cache, "utf8"));
    await writeFile(cache, JSON.stringify({ ...saved, at: 0 }));
    assert.equal(readCatalog(cache, "first"), undefined);
    await writeFile(cache, JSON.stringify({ ...saved, models: [{ id: "gemini-4-neon", levels: ["invented"] }] }));
    assert.equal(readCatalog(cache, "first"), undefined);
    const announced = { ...scenario, announce: { phase: "model" } };
    launch.env.PRIMARY_FAKE_AGY_SCENARIO = JSON.stringify(announced);
    const refreshed = await discoverAgyCatalog(launch);
    assert.deepEqual(refreshed, models, "a model can change the thought menu and default before acknowledging the setter");
    const selected = await harness(announced, { combinations: refreshed });
    try {
      await selected.session.setModel(selected.agy(ids[1]!));
      selected.session.setThinkingLevel("high");
      await selected.session.prompt("verified neon");
      assert.equal(textOf(selected.lastAssistant()), `agy[${ids[1]}|high] echo: verified neon`);
    } finally { await selected.close(); }
    const transitions = [
      { plainModels: [ids[1]] }, { plainModels: [ids[0]] }, { plainModels: [], thoughtIds: { [ids[1]!]: "neon-thought" } },
      { plainModels: [], announce: { phase: "model", fault: "extensions" } },
      { plainModels: [], announce: { phase: "model", fault: "item-extension" } }
    ];
    for (const variant of transitions) {
      launch.env.PRIMARY_FAKE_AGY_SCENARIO = JSON.stringify({ ...announced, ...variant });
      assert.deepEqual(await discoverAgyCatalog(launch), ids.map((id, i) =>
        geminiCombination(id, variant.plainModels.some(plain => plain === id) ? [] : levels[i]!)));
    }
    const faults = ["missing", "invalid", "dropped", "duplicate", "withdraw-model", "other-model", "contradict", "conflict", "rejected", "absent",
      "two-step", "veto-then-valid", "option-name", "item-name", "group-name", "group-loss", "group-change", "group-flat", "group-toggle",
      "extra-choice", "reply-id", "reply-order", "reply-category", "reply-values"];
    for (const fault of faults) {
      launch.env.PRIMARY_FAKE_AGY_SCENARIO = JSON.stringify({ ...scenario, announce: { phase: "model", fault } });
      await assert.rejects(discoverAgyCatalog(launch), /unexpected agy selector update|configuration not acknowledged/, fault);
    }
    launch.env.PRIMARY_FAKE_AGY_SCENARIO = JSON.stringify({ ...scenario, model: { ...scenario.model, confirm: false } });
    await assert.rejects(discoverAgyCatalog(launch), /unconfirmed discovery/);
    assert.equal(cleaned, 3 + transitions.length + faults.length);
    assert.doesNotMatch(await readFile(log, "utf8"), /session\/prompt|prompt-config/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

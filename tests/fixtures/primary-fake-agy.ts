/**
 * Fake stock-agy ACP v1 agent for the offline primary-model proof. It advertises the scenario's model and
 * thought-level selectors through `configOptions`, logs every message it receives, and answers each prompt with the
 * model and thought level that were actually in force, so tests can prove the answer came from the confirmed config.
 * It has no network, credentials, or real model. A real agy 1.5.25 is NOT proven to advertise these thought levels.
 */
import { appendFileSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import path from "node:path";
import { once } from "node:events";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";

type Json = any;
type Selector = { id?: string; current: string; options: string[]; confirm?: boolean };
type Scenario = {
  model?: Selector | null;
  thought?: Selector | null;
  duplicateThoughtSelector?: boolean;
  useMcpProxy?: boolean;
  reviewCount?: 24 | 600;
  setThoughtMovesModel?: string;
  thoughtChunk?: boolean;
  limitStop?: "max_tokens" | "max_turn_requests";
  usage?: Array<{ size: number; used: number; sessionId?: string }>;
  compaction?: boolean;
  laterUsage?: Array<{ size: number; used: number; sessionId?: string }>;
  staleUsage?: boolean;
  embeddedContext?: boolean;
  /** true: move the thought level mid-turn; "withdraw-thought-offer": keep it current but stop offering it. */
  driftDuringPrompt?: boolean | "withdraw-thought-offer";
  configBeforeSet?: boolean | "missing" | "duplicate" | "dropped" | "withdraw" | "drift" | "target" | "error" | "burst" | "reorder" | "change-id" | "appear";
  announce?: { phase: "model" | "resume"; fault?: string };
  configAfterReply?: "set" | "start" | "split" | "stop";
  promptConfig?: Json[] | "echo";
  omitOptionNames?: boolean;
  nativeToolCall?: boolean;
  persist?: string;
  lateChunk?: "immediate" | "delayed" | "same-write";
  rejectFence?: boolean;
  noClose?: boolean;
  crashAt?: "dispatch" | "result" | "shutdown" | "partial-eof";
  resume?: "replay" | "missing" | "unsupported" | "denied";
  /**
   * "silent-ignore-cancel": accept the prompt, send nothing more, ignore session/cancel.
   * "silent-honor-cancel": after any configured violation, hold the prompt open until session/cancel, then stop with "cancelled".
   * "complete-after-cancel": wait for session/cancel, then send late text and end the turn normally anyway.
   */
  promptMode?: "normal" | "silent-ignore-cancel" | "silent-honor-cancel" | "complete-after-cancel";
  /** "silent": never answer initialize. */
  initializeMode?: "normal" | "silent";
  /** Replace an offered list after a set (the current value stays as set). */
  modelOfferAfterModelSet?: string[];
  levelsByModel?: Record<string, string[]>;
  plainModels?: string[];
  thoughtIds?: Record<string, string>;
  thoughtOfferAfterThoughtSet?: string[];
  modelOfferAfterThoughtSet?: string[];
};

const scenario = JSON.parse(process.env.PRIMARY_FAKE_AGY_SCENARIO ?? "{}") as Scenario;
const logPath = process.env.PRIMARY_FAKE_AGY_LOG ?? "";
const state = { model: scenario.model?.current, thought: scenario.thought?.current, modelOptions: scenario.model?.options ?? [], thoughtOptions: scenario.thought?.options ?? [] };
let honorCancel: (() => void) | undefined;
let buffer = "";
let configSuffix = "";
let sessions = 0;
let prompts = 0;
let priorPageRequest: Json;
const relay = JSON.parse(process.env.PRIMARY_FAKE_AGY_RELAY ?? "null") as { socketPath: string; token: string; name: string } | null;
let mcp: ((method: string, params: Json) => Promise<Json>) | undefined;
let rpc = 0;
const permissions = new Map<string, (result: Json) => void>();

async function startRelay(): Promise<void> {
  if (!relay || mcp) return;
  const proxy = scenario.useMcpProxy ? spawn(process.execPath, [fileURLToPath(new URL("../../extensions/acp-agent/mcp-proxy.js", import.meta.url)),
    "--socket", relay.socketPath, "--token", relay.token], { stdio: ["pipe", "pipe", "inherit"] }) : undefined;
  const socket = proxy ? undefined : createConnection(relay.socketPath);
  if (socket) {
    await once(socket, "connect");
    socket.write(`${JSON.stringify({ auth: relay.token })}\n`);
  }
  const pending = new Map<number, (result: Json) => void>();
  createInterface({ input: proxy?.stdout ?? socket! }).on("line", line => {
    const data = JSON.parse(line) as Json;
    pending.get(data.id)?.(data);
    pending.delete(data.id);
  });
  mcp = (method, params) => new Promise(resolve => {
    const id = ++rpc;
    pending.set(id, resolve);
    (proxy?.stdin ?? socket!).write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  await mcp("initialize", { protocolVersion: "2024-11-05" });
  const { result } = await mcp("tools/list", {});
  log({ event: "catalog", names: result.tools.map((tool: { name: string }) => tool.name).sort() });
}

async function requestPermission(sessionId: string, name: string, toolCallId?: string): Promise<Json> {
  const id = `permission-${++rpc}`;
  const approved = new Promise<Json>(resolve => permissions.set(id, resolve));
  send({ id, method: "session/request_permission", params: {
    sessionId, options: [{ optionId: "once", name: "Once", kind: "allow_once" }],
    toolCall: { toolCallId: toolCallId ?? id, name: `mcp_${relay!.name}_${name}`, status: "pending" }
  } });
  return approved;
}

async function relayTool(sessionId: string, name: string, args: Json, toolCallId?: string): Promise<Json> {
  const reply = await requestPermission(sessionId, name, toolCallId);
  if (reply?.outcome?.optionId !== "once") throw new Error("fixture routing was denied");
  const { result, error } = await mcp!("tools/call", { name, arguments: args });
  if (error) throw new Error(error.message);
  return result;
}

function log(entry: Json): void { if (logPath) appendFileSync(logPath, `${JSON.stringify(entry)}\n`); }
function send(message: Json): void { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); }
function update(sessionId: string, value: Json): void { send({ method: "session/update", params: { sessionId, update: value } }); }

function thoughtId(): string | undefined {
  if (!scenario.thought || scenario.plainModels?.includes(state.model ?? "")) return;
  return scenario.thoughtIds?.[state.model ?? ""] ?? scenario.thought.id ?? "agy-thinking";
}

function configOptions(): Json[] {
  const options: Json[] = [];
  const option = (value: string) => scenario.omitOptionNames ? { value } : { value, name: value };
  if (scenario.model) options.push({ id: scenario.model.id ?? "agy-model", name: "Model", category: "model", type: "select", currentValue: state.model, options: state.modelOptions.map(option) });
  const id = thoughtId();
  if (id !== undefined) {
    const thought = { id, name: "Thinking", category: "thought_level", type: "select", currentValue: state.thought, options: state.thoughtOptions.map(option) };
    options.push(thought);
    if (scenario.duplicateThoughtSelector) options.push({ ...thought, id: "agy-thinking-2" });
  }
  return options;
}

// A typed proposal precedes its own reply. Mutate them independently so a
// rejected or contradictory reply cannot be mistaken for a successful setter.
function announce(sessionId: string, fault?: string): Json {
  const notice = configOptions(), reply = configOptions();
  const [model, thought] = notice;
  if (fault === "extensions" || fault?.startsWith("group-")) {
    for (const options of [notice, reply]) {
      const first = options[0];
      first.readOnly = false;
      first.options = [{ group: "models", name: "Models", icon: "star", options: first.options.map((item: Json) => ({ ...item, icon: "dot" })) }];
      options.push({ id: "toggle", type: "boolean", name: "Toggle", category: "_custom", currentValue: false });
    }
    if (fault === "extensions") {
      update(sessionId, { sessionUpdate: "config_option_update", configOptions: notice });
      model.name = "presentation only";
      model._meta = { source: "diagnostic" };
      model.description = null;
      model.options[0].name = "Another group label";
      model.options[0].options[0].name = "Another item label";
    }
    if (fault === "group-loss") model.options[0].options.push({ value: "invalid" });
    if (fault === "group-name") delete reply[0].options[0].name;
    if (fault === "group-change") reply[0].options[0].group = "other";
    if (fault === "group-flat") reply[0].options = reply[0].options[0].options;
    if (fault === "group-toggle") reply.at(-1).currentValue = true;
  }
  if (fault === "item-extension") {
    for (const options of [notice, reply]) options[0].options[0].icon = "dot";
  }
  if (fault === "option-name") delete reply[0].name;
  if (fault === "item-name") delete reply[0].options[0].name;
  if (fault === "extra-choice") reply[0].options.push({ name: "invalid" });
  if (fault === "reply-id") reply[1].id = "another-id";
  if (fault === "reply-order") reply.reverse();
  if (fault === "reply-category") reply[1].category = "mode";
  if (fault === "reply-values") reply[1].options.reverse();
  if (fault === "veto-then-valid") update(sessionId, { sessionUpdate: "config_option_update", configOptions: [...notice, {}] });
  if (fault === "two-step") update(sessionId, { sessionUpdate: "config_option_update", configOptions: [model,
    { ...thought, options: thought.options.filter((item: Json) => item.value === thought.currentValue) }] });
  if (fault === "missing") notice.pop();
  if (fault === "duplicate") notice.push({ ...thought, id: "extra" });
  if (fault === "dropped") notice.push({ ...thought, name: null });
  if (fault === "invalid") thought.currentValue = "not-offered";
  if (fault === "withdraw-model") model.options = model.options.filter((item: Json) => item.value !== model.currentValue);
  if (fault === "other-model") model.currentValue = model.options[2].value; // offered but not requested
  if (fault === "withdraw-thought") {
    for (const options of [notice, reply]) options[1].options = options[1].options.filter((item: Json) => item.value !== "low");
  }
  if (fault === "foreign") update("foreign", { sessionUpdate: "config_option_update", configOptions: [{}] });
  else update(sessionId, { sessionUpdate: "config_option_update", configOptions: notice });
  if (fault === "replay") update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "UNEXPECTED_REPLAY" } });
  if (fault === "contradict" || fault === "conflict") {
    const changed = configOptions();
    changed[1].currentValue = state.thoughtOptions.find(value => value !== state.thought);
    if (fault === "contradict") return { configOptions: changed };
    update(sessionId, { sessionUpdate: "config_option_update", configOptions: changed });
  }
  if (fault === "rejected") throw new Error("configuration not acknowledged");
  return fault === "absent" ? {} : { configOptions: reply };
}

async function handle(method: string, params: Json): Promise<Json> {
  if (method === "initialize" && scenario.initializeMode === "silent") return new Promise(() => {});
  if (method === "initialize") {
    if (scenario.compaction && !params.clientCapabilities?.session?.compaction) throw new Error("Missing compaction capability");
    const sessionCapabilities = {
      ...(scenario.persist && scenario.resume !== "unsupported" ? { resume: {} } : {}),
      ...(scenario.noClose ? {} : { close: {} })
    };
    return { protocolVersion: 1, agentCapabilities: { sessionCapabilities, loadSession: false,
      promptCapabilities: { embeddedContext: scenario.embeddedContext ?? true }, mcpCapabilities: { http: false, sse: false } }, authMethods: [] };
  }
  if (method === "session/resume" && scenario.persist) {
    if (params.cwd !== "/workspace" || params.mcpServers?.length !== 0 || params.sessionId !== "primary-session-1") throw new Error("bad resume request");
    if (!existsSync(scenario.persist) || scenario.resume === "missing" || scenario.resume === "denied") {
      throw Object.assign(new Error("restore failed"), { code: scenario.resume === "denied" ? -32001 : -32002 });
    }
    await startRelay();
    if (scenario.resume === "replay") update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "UNEXPECTED_REPLAY" } });
    if (scenario.announce?.phase === "resume") return announce(params.sessionId, scenario.announce.fault);
    return { configOptions: configOptions() };
  }
  if (method === "session/new") {
    if (!Array.isArray(params.mcpServers) || params.mcpServers.length !== 0) throw new Error("primary text mode must not inject MCP servers");
    await startRelay();
    return { sessionId: `primary-session-${++sessions}`, configOptions: configOptions() };
  }
  if (method === "session/set_config_option") {
    if (prompts && scenario.rejectFence) throw new Error("configuration barrier refused");
    if (scenario.configBeforeSet) {
      const options = configOptions();
      const level = options.find(item => item.category === "thought_level");
      switch (scenario.configBeforeSet) {
        case "missing": options.pop(); break;
        case "change-id": level.id = "unexpected"; break;
        case "appear": options.push({ id: "unexpected", category: "thought_level", name: "Thinking", type: "select",
          currentValue: "low", options: [{ value: "low", name: "low" }] }); break;
        case "duplicate": options.push({ ...level, id: "duplicate" }); break;
        case "dropped": options.push({ ...level, name: null }); break;
        case "withdraw": level.options = level.options.filter((item: Json) => item.value !== params.value); break;
        case "drift": level.currentValue = "other"; break;
        case "target": level.currentValue = params.value; break;
        case "reorder": level.currentValue = params.value; level.options.reverse(); break;
      }
      for (let i = 0; i < (scenario.configBeforeSet === "burst" ? 12 : 1); i++) {
        update(params.sessionId, { sessionUpdate: "config_option_update", configOptions: options });
      }
      if (scenario.configBeforeSet === "error") throw new Error("setter not acknowledged");
    }
    if (scenario.staleUsage) update(params.sessionId, { sessionUpdate: "usage_update", size: 200000, used: 42 });
    if (scenario.model && params.configId === (scenario.model.id ?? "agy-model")) {
      if (scenario.model.confirm !== false) state.model = params.value;
      if (scenario.levelsByModel?.[params.value]) state.thoughtOptions = scenario.levelsByModel[params.value]!;
      if (scenario.modelOfferAfterModelSet) state.modelOptions = scenario.modelOfferAfterModelSet;
      if (scenario.announce?.phase === "model") {
        if (!state.thoughtOptions.includes(state.thought ?? "")) state.thought = state.thoughtOptions[0];
        return announce(params.sessionId, scenario.announce.fault);
      }
    } else if (scenario.thought && (params.configId === thoughtId() || params.configId === "agy-thinking-2")) {
      if (scenario.thought.confirm !== false) state.thought = params.value;
      if (scenario.setThoughtMovesModel) state.model = scenario.setThoughtMovesModel;
      if (scenario.thoughtOfferAfterThoughtSet) state.thoughtOptions = scenario.thoughtOfferAfterThoughtSet;
      if (scenario.modelOfferAfterThoughtSet) state.modelOptions = scenario.modelOfferAfterThoughtSet;
    } else throw new Error(`unknown config option ${params.configId}`);
    return { configOptions: configOptions() };
  }
  if (method === "session/prompt") {
    if (configSuffix) { process.stdout.write(configSuffix); configSuffix = ""; }
    const text = (params.prompt as Json[]).filter((block) => block.type === "text").map((block) => block.text).join("\n");
    const activeThought = thoughtId() === undefined ? undefined : state.thought;
    log({ event: "prompt-config", model: state.model, thought: activeThought ?? null });
    if (scenario.persist) {
      const meta = JSON.parse(readFileSync(path.resolve(scenario.persist, "../../session.json"), "utf8"));
      if (meta.status !== "dirty" || meta.agySessionId !== params.sessionId) throw new Error("not dirty before dispatch");
      if (text === "recall" && !sessions) {
        update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: readFileSync(scenario.persist,"utf8") } });
        return { stopReason: "end_turn" };
      }
      if (scenario.crashAt === "dispatch" || scenario.crashAt === "partial-eof") process.exit(87); // dispatched; no observed checkpoint
      writeFileSync(scenario.persist, text.slice(0, 12), { mode: 0o600 });
    }
    if (scenario.compaction) {
      const compactionId = "example";
      const chunk = { sessionUpdate: "compaction_summary_chunk", compactionId };
      const patch = { sessionUpdate: "compaction_update", compactionId };
      update("foreign", { ...patch, status: "failed", error: "foreign error" });
      update(params.sessionId, { ...chunk, content: { type: "text", text: "informational only" } });
      update(params.sessionId, { ...patch, status: "in_progress", summary: [{ type: "text", text: "replacement" }], _meta: { secret: "private metadata" } });
      update(params.sessionId, { ...chunk, content: { type: "text", text: " appended" } });
      update(params.sessionId, { ...patch, status: "completed", error: null, _meta: null });
    }
    const snapshots = ++prompts === 1 ? scenario.usage : scenario.laterUsage;
    for (const { size, used, sessionId } of snapshots ?? []) {
      update(sessionId ?? params.sessionId, { sessionUpdate: "usage_update", size, used });
    }
    if (scenario.limitStop && text === "empty limit") return { stopReason: scenario.limitStop };
    if (scenario.limitStop && text === "reach limit") {
      update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial answer" } });
      return { stopReason: scenario.limitStop };
    }
    if (relay && text.startsWith("native worker test:")) {
      const result = await relayTool(params.sessionId, "worker_result_submit", text.startsWith("native worker test: review ")
        ? { outcome: "approve", summary: "Synthetic review", artifacts: ["review.md"] }
        : { outcome: "completed", summary: "Synthetic result" });
      if (result.isError) throw new Error("Worker result refused");
      log({ event: "submitted" });
      update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "submission acknowledged" } });
      return { stopReason: "end_turn" };
    }
    if (relay && text === "review many fixtures") {
      const count = scenario.reviewCount ?? 24;
      for (let index = 0; index < count; index++) {
        const read = await relayTool(params.sessionId, "read_fixture", { index });
        if (read.isError || read.content[0]?.text !== `fixture ${index}`) throw new Error(`read ${index} failed: ${read.content[0]?.text}`);
      }
      const result = await relayTool(params.sessionId, "worker_result_submit", { outcome: "approve", summary: `Reviewed ${count} fixtures`, artifacts: ["review.md"] });
      if (result.isError || result.content[0]?.text !== "accepted") throw new Error("review handoff failed");
      update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "review submitted" } });
      return { stopReason: "end_turn" };
    }
    if (relay && text === "reuse expired page") {
      if (!priorPageRequest) throw new Error("No prior result cursor");
      const result = await relayTool(params.sessionId, "read_many", priorPageRequest);
      if (!result.isError || !result.content[0]?.text.includes("Invalid or expired Pi result continuation")) throw new Error("Old cursor not refused");
      update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "EXPIRED_OK" } });
      return { stopReason: "end_turn" };
    }
    if (relay && text.startsWith("test result pages")) {
      let first: Json;
      const cycle = text.endsWith("cycle");
      if (cycle) {
        first = await relayTool(params.sessionId, "page_source", {}, `source-${prompts}`);
        if (prompts === 2) {
          // Fresh JSON-RPC id, but a consumed first-prompt ACP id. The old cursor
          // must also fail with a fresh grant while the NEW offer is active.
          const replay = await requestPermission(params.sessionId, "page_source", "source-1");
          if (replay?.outcome?.outcome !== "cancelled") throw new Error("Replayed permission accepted");
          if (!priorPageRequest) throw new Error("Missing first-prompt cursor");
          const old = await relayTool(params.sessionId, "read_many", priorPageRequest);
          if (!old.isError || !old.content[0]?.text.includes("Invalid or expired Pi result continuation")) throw new Error("Old cursor not refused");
          log({ event: "prior-id-and-cursor-refused" });
        }
      } else if (text.endsWith("shell")) {
        const start = await relayTool(params.sessionId, "shell_start", { commands: [{ command: "cat fixture.txt", cwd: ".", shell: "/bin/bash", notifyOnExit: false }] });
        const jobId = /job_id: (\S+)/.exec(start.content[0].text)?.[1];
        if (!jobId) throw new Error("Missing shell job");
        first = await relayTool(params.sessionId, "shell_read", { jobId, mode: "tail", stream: "stdout", maxChars: 120000 });
      } else if (text.endsWith("read")) {
        first = await relayTool(params.sessionId, "read_many", { files: [{ path: "fixture.txt" }] });
      } else if (text.endsWith("search")) {
        first = await relayTool(params.sessionId, "search_many", { searches: [{ kind: "content", pattern: "needle", path: "fixture.txt" }] });
      } else {
        first = await relayTool(params.sessionId, "search_many", { searches: [{ kind: "files" }] });
      }
      if (text.endsWith("inline")) {
        if (Buffer.byteLength(JSON.stringify(first.content)) !== 65_536 || !/^X+$/.test(first.content[0].text)) throw new Error("Not inline");
        update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "INLINE_OK" } });
        return { stopReason: "end_turn" };
      }
      let result = first;
      const parts: string[] = [];
      let next = 0;
      while (true) {
        const bytes = Buffer.byteLength(JSON.stringify(result.content));
        const [header, ...body] = result.content[0].text.split("\n");
        const page = JSON.parse(header);
        const fragment = body.join("\n");
        if (bytes > 65_536 || page.byteStart !== next || page.byteEndExclusive !== next + Buffer.byteLength(fragment) ||
          page.originalIsError !== first.isError || (parts.length > 0 && result.isError)) throw new Error("Bad result page");
        next = page.byteEndExclusive;
        parts.push(fragment);
        if (!page.continueWith) {
          if (next !== page.totalBytes) throw new Error("Missing result bytes");
          break;
        }
        priorPageRequest ??= page.continueWith;
        if (text.endsWith("cancel") && parts.length === 13) {
          log({ event: "awaiting-page-cancel" });
          return new Promise(resolve => { honorCancel = () => resolve({ stopReason: "cancelled" }); });
        }
        result = await relayTool(params.sessionId, "read_many", page.continueWith);
        if (text.endsWith("veto") && result.isError && result.content[0]?.text.includes("denied")) {
          update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "VETO_OK" } });
          return { stopReason: "end_turn" };
        }
      }
      const content = parts.join("");
      log({ event: "reassembled", isError: first.isError, bytes: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex"), pages: parts.length });
      if (!cycle) {
        const submit = await relayTool(params.sessionId, "worker_result_submit", { outcome: "completed" });
        if (submit.isError || submit.content[0]?.text !== "typed fixture accepted") throw new Error("typed submission failed");
      }
      if (scenario.compaction) update(params.sessionId, { sessionUpdate: "compaction_update", compactionId: "after-pages", status: "completed" });
      update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PAGED_OK" } });
      return { stopReason: "end_turn" };
    }
    if (relay && (text === "test profile read" || text === "test two profile reads")) {
      if (text === "test two profile reads") {
        const first = await relayTool(params.sessionId, "read_many", { files: [{ path: "fixture.txt" }] });
        if (first.isError || first.content[0]?.text !== "PROFILE_FIXTURE_CONTENT") throw new Error("first read failed");
      }
      const result = await relayTool(params.sessionId, "read_many", { files: [{ path: "fixture.txt" }] });
      if (scenario.crashAt === "result") process.exit(88); // tool result received; no final stop
      if (result.isError || !result.content.some((part: { text?: string }) => part.text?.includes("PROFILE_FIXTURE_CONTENT"))) {
        throw new Error("The existing Pi tool did not return the scratch fixture.");
      }
      update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PROFILE_TOOL_ROUNDTRIP_OK" } });
      return { stopReason: "end_turn" };
    }
    if (relay && text === "cancel during scratch tool") {
      return await Promise.race([
        new Promise(resolve => { honorCancel = () => resolve({ stopReason: "cancelled" }); }),
        relayTool(params.sessionId, "read_fixture", { path: "fixture.txt" }).then(() => ({ stopReason: "end_turn" }))
      ]);
    }
    if (relay && text === "run scratch tools") {
      const read = await relayTool(params.sessionId, "read_fixture", { path: "fixture.txt" });
      const write = await relayTool(params.sessionId, "write_scratch", { path: "untouched.txt", text: "should not be written" });
      update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${read.content[0]?.text}; write denied: ${write.isError}` } });
      return { stopReason: "end_turn" };
    }
    if (scenario.nativeToolCall) update(params.sessionId, { sessionUpdate: "tool_call", toolCallId: "native-1", title: "agy native shell", kind: "execute", status: "pending" });
    if (scenario.promptMode === "silent-ignore-cancel") return new Promise(() => {});
    if (scenario.promptMode === "complete-after-cancel") {
      return new Promise((resolve) => {
        honorCancel = () => {
          update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late text after cancel" } });
          resolve({ stopReason: "end_turn" });
        };
      });
    }
    if (scenario.thoughtChunk && scenario.promptMode !== "silent-honor-cancel") update(params.sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `thinking at ${state.thought ?? "none"}` } });
    if (scenario.promptConfig) update(params.sessionId, { sessionUpdate: "config_option_update",
      configOptions: scenario.promptConfig === "echo" ? configOptions() : scenario.promptConfig });
    if (scenario.driftDuringPrompt && scenario.thought) {
      if (scenario.driftDuringPrompt === "withdraw-thought-offer") state.thoughtOptions = state.thoughtOptions.filter((value) => value !== state.thought);
      else state.thought = scenario.thought.options.find((value) => value !== state.thought) ?? state.thought;
      update(params.sessionId, { sessionUpdate: "config_option_update", configOptions: configOptions() });
    }
    if (scenario.promptMode === "silent-honor-cancel") {
      return new Promise((resolve) => {
        honorCancel = () => resolve({ stopReason: "cancelled" });
        log({ event: "cancel-ready", params: { sessionId: params.sessionId } });
      });
    }
    update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `agy[${state.model}|${activeThought ?? "none"}] ` } });
    update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `echo: ${text}` } });
    return { stopReason: "end_turn" };
  }
  if (method === "session/close" && scenario.crashAt === "shutdown") process.exit(89);
  if (method === "session/close") return {};
  throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
}

if (process.env.PRIMARY_FAKE_AGY_PROFILE === "1") {
  const setup = JSON.parse(readFileSync(3, "utf8"));
  log({ event: "profile-projection", systemSha256: createHash("sha256").update(setup.systemPrompt).digest("hex"), names: setup.toolNames });
}
log({ event: "spawn", pid: process.pid, credentialEnv: Object.keys(process.env).filter((name) => /KEY|TOKEN|SECRET|CREDENTIAL/i.test(name)).sort() });
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    const message = JSON.parse(line) as Json;
    if (typeof message.method !== "string") {
      permissions.get(message.id)?.(message.result);
      permissions.delete(message.id);
      continue;
    }
    log({ event: "received", method: message.method, params: message.params ?? null });
    if (message.id === undefined) {
      if (message.method === "session/cancel") honorCancel?.();
      continue;
    }
    const receivedAt = Date.now();
    void handle(message.method, message.params ?? {}).then(
      (result) => {
        const after = scenario.configAfterReply;
        if (((after === "set" || after === "split") && message.method === "session/set_config_option") ||
            (after === "start" && ["session/new", "session/resume"].includes(message.method)) ||
            (after === "stop" && message.method === "session/prompt" && prompts === 1)) {
          const response = { jsonrpc: "2.0", id: message.id, result };
          const options = configOptions();
          options.find(item => item.category === "thought_level").currentValue = "high";
          const notice = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {
            sessionId: result.sessionId ?? message.params.sessionId, update: { sessionUpdate: "config_option_update", configOptions: options }
          } }) + "\n";
          // Order the first byte after the authoritative reply. For split, hold the
          // rest until the prompt arrives; no scheduler delay stands in for a fence.
          configSuffix = after === "split" ? notice.slice(1) : "";
          process.stdout.write(`${JSON.stringify(response)}\n${after === "split" ? notice[0] : notice}`);
          return;
        }
        if (scenario.crashAt === "partial-eof" && message.method === "session/new") {
          const response = { jsonrpc: "2.0", id: message.id, result };
          const stale = { jsonrpc: "2.0", method: "session/update", params: { sessionId: result.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "stale before prompt" } } } };
          process.stdout.write(`${JSON.stringify(response)}\n${JSON.stringify(stale)}`);
          return;
        }
        if (scenario.lateChunk === "same-write" && message.method === "session/prompt") {
          const response = { jsonrpc: "2.0", id: message.id, result };
          const trailing = { jsonrpc: "2.0", method: "session/update", params: { sessionId: message.params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " (late)" } } } };
          process.stdout.write(`${JSON.stringify(response)}\n${JSON.stringify(trailing)}\n`);
          return;
        }
        const traceStop = message.method === "session/prompt" &&
          (scenario.promptMode === "silent-honor-cancel" || scenario.driftDuringPrompt || scenario.nativeToolCall);
        // Let this synchronous send + log finish even if the parent immediately
        // terminates the poisoned process on reading the terminal frame.
        if (traceStop) process.once("SIGTERM", () => process.exit(0));
        send({ id: message.id, result });
        if (traceStop) log({ event: "prompt-stop", params: { sessionId: message.params.sessionId, stopReason: result.stopReason, receivedAt } });
        if (scenario.lateChunk && message.method === "session/prompt") {
          const late = () => update(message.params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " (late)" } });
          if (scenario.lateChunk === "delayed") setTimeout(late, 30); else late();
        }
        if (scenario.staleUsage && message.method === "session/prompt") {
          update(message.params.sessionId, { sessionUpdate: "usage_update", size: 300000, used: 42 });
        }
      },
      (error: Error & { code?: number }) => send({ id: message.id, error: { code: error.code ?? -32603, message: error.message } })
    );
  }
});
process.stdin.on("end", () => process.exit(0));

/**
 * Fake stock-agy ACP v1 agent for the offline primary-model proof. It advertises the scenario's model and
 * thought-level selectors through `configOptions`, logs every message it receives, and answers each prompt with the
 * model and thought level that were actually in force, so tests can prove the answer came from the confirmed config.
 * It has no network, credentials, or real model. A real agy 1.5.25 is NOT proven to advertise these thought levels.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";

type Json = any;
type Selector = { id?: string; current: string; options: string[]; confirm?: boolean };
type Scenario = {
  model?: Selector | null;
  thought?: Selector | null;
  duplicateThoughtSelector?: boolean;
  setThoughtMovesModel?: string;
  thoughtChunk?: boolean;
  limitStop?: "max_tokens" | "max_turn_requests";
  usage?: Array<{ size: number; used: number; sessionId?: string }>;
  staleUsage?: boolean;
  embeddedContext?: boolean;
  /** true: move the thought level mid-turn; "withdraw-thought-offer": keep it current but stop offering it. */
  driftDuringPrompt?: boolean | "withdraw-thought-offer";
  nativeToolCall?: boolean;
  /**
   * "silent-ignore-cancel": accept the prompt, send nothing more, ignore session/cancel.
   * "silent-honor-cancel": send nothing until session/cancel, then stop with "cancelled".
   * "complete-after-cancel": wait for session/cancel, then send late text and end the turn normally anyway.
   */
  promptMode?: "normal" | "silent-ignore-cancel" | "silent-honor-cancel" | "complete-after-cancel";
  /** "silent": never answer initialize. */
  initializeMode?: "normal" | "silent";
  /** Replace an offered list after a set (the current value stays as set). */
  modelOfferAfterModelSet?: string[];
  levelsByModel?: Record<string, string[]>;
  thoughtOfferAfterThoughtSet?: string[];
  modelOfferAfterThoughtSet?: string[];
};

const scenario = JSON.parse(process.env.PRIMARY_FAKE_AGY_SCENARIO ?? "{}") as Scenario;
const logPath = process.env.PRIMARY_FAKE_AGY_LOG ?? "";
const state = { model: scenario.model?.current, thought: scenario.thought?.current, modelOptions: scenario.model?.options ?? [], thoughtOptions: scenario.thought?.options ?? [] };
let honorCancel: (() => void) | undefined;
let buffer = "";
let sessions = 0;
let prompts = 0;
const relay = JSON.parse(process.env.PRIMARY_FAKE_AGY_RELAY ?? "null") as { socketPath: string; token: string; name: string } | null;
let mcp: ((method: string, params: Json) => Promise<Json>) | undefined;
let rpc = 0;
const permissions = new Map<string, (result: Json) => void>();

async function startRelay(): Promise<void> {
  if (!relay || mcp) return;
  const socket = createConnection(relay.socketPath);
  await once(socket, "connect");
  socket.write(`${JSON.stringify({ auth: relay.token })}\n`);
  const pending = new Map<number, (result: Json) => void>();
  createInterface({ input: socket }).on("line", line => {
    const data = JSON.parse(line) as Json;
    pending.get(data.id)?.(data);
    pending.delete(data.id);
  });
  mcp = (method, params) => new Promise(resolve => {
    const id = ++rpc;
    pending.set(id, resolve);
    socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  await mcp("initialize", { protocolVersion: "2024-11-05" });
  const { result } = await mcp("tools/list", {});
  log({ event: "catalog", names: result.tools.map((tool: { name: string }) => tool.name).sort() });
}

async function relayTool(sessionId: string, name: string, args: Json): Promise<Json> {
  const id = `permission-${++rpc}`;
  const approved = new Promise<Json>(resolve => permissions.set(id, resolve));
  send({ id, method: "session/request_permission", params: {
    sessionId, options: [{ optionId: "once", name: "Once", kind: "allow_once" }],
    toolCall: { toolCallId: id, name: `mcp_${relay!.name}_${name}`, status: "pending" }
  } });
  const reply = await approved;
  if (reply?.outcome?.optionId !== "once") throw new Error("fixture routing was denied");
  const { result, error } = await mcp!("tools/call", { name, arguments: args });
  if (error) throw new Error(error.message);
  return result;
}

function log(entry: Json): void { if (logPath) appendFileSync(logPath, `${JSON.stringify(entry)}\n`); }
function send(message: Json): void { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); }
function update(sessionId: string, value: Json): void { send({ method: "session/update", params: { sessionId, update: value } }); }

function configOptions(): Json[] {
  const options: Json[] = [];
  if (scenario.model) options.push({ id: scenario.model.id ?? "agy-model", name: "Model", category: "model", type: "select", currentValue: state.model, options: state.modelOptions.map((value) => ({ value, name: value })) });
  if (scenario.thought) {
    const thought = { id: scenario.thought.id ?? "agy-thinking", name: "Thinking", category: "thought_level", type: "select", currentValue: state.thought, options: state.thoughtOptions.map((value) => ({ value, name: value })) };
    options.push(thought);
    if (scenario.duplicateThoughtSelector) options.push({ ...thought, id: "agy-thinking-2" });
  }
  return options;
}

async function handle(method: string, params: Json): Promise<Json> {
  if (method === "initialize" && scenario.initializeMode === "silent") return new Promise(() => {});
  if (method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: false, promptCapabilities: { embeddedContext: scenario.embeddedContext ?? true }, mcpCapabilities: { http: false, sse: false } }, authMethods: [] };
  if (method === "session/new") {
    if (!Array.isArray(params.mcpServers) || params.mcpServers.length !== 0) throw new Error("primary text mode must not inject MCP servers");
    await startRelay();
    return { sessionId: `primary-session-${++sessions}`, configOptions: configOptions() };
  }
  if (method === "session/set_config_option") {
    if (scenario.staleUsage) update(params.sessionId, { sessionUpdate: "usage_update", size: 200000, used: 42 });
    if (scenario.model && params.configId === (scenario.model.id ?? "agy-model")) {
      if (scenario.model.confirm !== false) state.model = params.value;
      if (scenario.levelsByModel?.[params.value]) state.thoughtOptions = scenario.levelsByModel[params.value]!;
      if (scenario.modelOfferAfterModelSet) state.modelOptions = scenario.modelOfferAfterModelSet;
    } else if (scenario.thought && (params.configId === (scenario.thought.id ?? "agy-thinking") || params.configId === "agy-thinking-2")) {
      if (scenario.thought.confirm !== false) state.thought = params.value;
      if (scenario.setThoughtMovesModel) state.model = scenario.setThoughtMovesModel;
      if (scenario.thoughtOfferAfterThoughtSet) state.thoughtOptions = scenario.thoughtOfferAfterThoughtSet;
      if (scenario.modelOfferAfterThoughtSet) state.modelOptions = scenario.modelOfferAfterThoughtSet;
    } else throw new Error(`unknown config option ${params.configId}`);
    return { configOptions: configOptions() };
  }
  if (method === "session/prompt") {
    const text = (params.prompt as Json[]).filter((block) => block.type === "text").map((block) => block.text).join("\n");
    log({ event: "prompt-config", model: state.model, thought: state.thought ?? null });
    if (++prompts === 1) for (const { size, used, sessionId } of scenario.usage ?? []) {
      update(sessionId ?? params.sessionId, { sessionUpdate: "usage_update", size, used });
    }
    if (scenario.limitStop && text === "empty limit") return { stopReason: scenario.limitStop };
    if (scenario.limitStop && text === "reach limit") {
      update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial answer" } });
      return { stopReason: scenario.limitStop };
    }
    if (relay && text === "test profile read") {
      const result = await relayTool(params.sessionId, "read_many", { files: [{ path: "fixture.txt" }] });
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
    if (scenario.promptMode === "silent-honor-cancel") return new Promise((resolve) => { honorCancel = () => resolve({ stopReason: "cancelled" }); });
    if (scenario.promptMode === "complete-after-cancel") {
      return new Promise((resolve) => {
        honorCancel = () => {
          update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late text after cancel" } });
          resolve({ stopReason: "end_turn" });
        };
      });
    }
    if (scenario.thoughtChunk) update(params.sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `thinking at ${state.thought ?? "none"}` } });
    if (scenario.driftDuringPrompt && scenario.thought) {
      if (scenario.driftDuringPrompt === "withdraw-thought-offer") state.thoughtOptions = state.thoughtOptions.filter((value) => value !== state.thought);
      else state.thought = scenario.thought.options.find((value) => value !== state.thought) ?? state.thought;
      update(params.sessionId, { sessionUpdate: "config_option_update", configOptions: configOptions() });
    }
    update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `agy[${state.model}|${state.thought ?? "none"}] ` } });
    update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `echo: ${text}` } });
    return { stopReason: "end_turn" };
  }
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
    void handle(message.method, message.params ?? {}).then(
      (result) => {
        send({ id: message.id, result });
        if (scenario.staleUsage && message.method === "session/prompt") {
          update(message.params.sessionId, { sessionUpdate: "usage_update", size: 300000, used: 42 });
        }
      },
      (error: Error & { code?: number }) => send({ id: message.id, error: { code: error.code ?? -32603, message: error.message } })
    );
  }
});
process.stdin.on("end", () => process.exit(0));

/**
 * Opt-in agy primary model over an operator-owned ACP transport.
 *
 * Selecting `agy/<id>` in Pi's model picker makes stock `agy acp` the only inference backend for that session's
 * turns: Pi keeps the UI, the transcript, tool policy and submission authority; agy keeps its own auth and reasoning.
 * The provider honors only operator-verified model and thought-level combinations. Before every prompt it selects
 * and confirms the exact ACP model and thought level, then rechecks both; anything missing, unoffered or unconfirmed
 * refuses the turn. It never clamps, substitutes another value, or falls back to another provider.
 *
 * An explicitly configured catalog can relay tool calls into Pi's ordinary top-level dispatch, never directly
 * execute a tool. Pi owns the active transcript; a fresh ACP session receives any prior turns as bounded embedded
 * context, never as replayed turns. Pi-side summary inference is refused. Nothing loads this module automatically.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { PROTOCOL_VERSION, client, methods, ndJsonStream, type ContentBlock } from "@agentclientprotocol/sdk";
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Message,
  type Model,
  type Tool,
  type ToolCall,
  type ToolResultMessage,
  type SimpleStreamOptions,
  type TranscriptContext
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { AgentToolCallOutcome } from "@earendil-works/pi-agent-core";
import { startPiMcpBridge, type PiMcpBridge } from "./index.js";

import { AGY_PRIMARY_PROVIDER, AGY_PRIMARY_API as PRIMARY_API, isAgyPrimaryModel, isGeminiId, AGY_PRIMARY_LEVELS } from "../_shared/agy-primary-route.js";
export { AGY_PRIMARY_PROVIDER, isAgyPrimaryModel };
export const AGY_PRIMARY_API = PRIMARY_API as Api;
/**
 * Pi requires every provider to declare an auth method before its models are pickable. agy owns its official auth
 * inside its own sandbox, so this is a fixed, non-secret marker. It is never forwarded to agy or anywhere else.
 */
export const AGY_PRIMARY_NO_PI_CREDENTIAL = "agy-owns-auth-no-pi-credential";
export const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number];

/** One operator-verified agy combination. Only verified thought levels are offered; every other level is null. */
export type AgyPrimaryCombination = {
  /** Pi model id shown in the picker (`agy/<id>`). */
  id: string;
  name: string;
  /** Exact ACP `model` config value agy must confirm. */
  acpModel: string;
  /**
   * Verified Pi level -> exact ACP `thought_level` value. Omitted or empty means agy was verified to expose no
   * thought-level selector for this model: Pi offers only "off" and a later-advertised selector is refused.
   */
  thoughtLevels?: Partial<Record<PiThinkingLevel, string>>;
  contextWindow: number;
  /** Present only for a window observed on a verified ACP prompt, not a fallback. */
  windowObservedAt?: number;
  maxTokens: number;
};

export type AgyPrimaryLaunch = {
  command: string;
  args: readonly string[];
  /** Local working directory of the transport process. */
  cwd: string;
  /** Directory understood by the ACP agent, if its filesystem is separate from the transport process. */
  sessionCwd?: string;
  env: NodeJS.ProcessEnv;
  /** Optional private setup packet; delivered on fd 3, separate from ACP stdio. */
  setup?: string;
  /** Release the private launcher state once the ACP process has stopped. */
  cleanup?(): Promise<void>;
};

export type AgyPrimaryProjection = { readonly systemPrompt: string; readonly toolNames: readonly string[] };

export type AgyPrimaryOptions = {
  combinations: readonly AgyPrimaryCombination[];
  verifyEnrollment?(): void;
  onContextWindow?(id: string, size: number): void;
  /** Exact operator-scoped names; their declarations come from the current Pi request. Default: no tools. */
  tools?: readonly string[] | "active";
  /** Install Pi's final system prompt as the custom agent's instructions, not as a user message. */
  projectSystemPrompt?: boolean;
  /** Host-owned launch for one Pi session. Its guest side connects to the private bridge if present. */
  launch(piSessionId: string, bridge?: Pick<PiMcpBridge, "socketPath" | "token" | "mcpServer">, projection?: AgyPrimaryProjection): AgyPrimaryLaunch | Promise<AgyPrimaryLaunch>;
  startupTimeoutMs?: number;
  cancelGraceMs?: number;
};

/** A refusal is a typed, non-retryable, pre-inference or protocol decision; it never retries or falls back. */
export class AgyPrimaryRefusal extends Error {
  constructor(message: string) { super(`agy primary refused: ${message}`); this.name = "AgyPrimaryRefusal"; }
}

/** agy did not stop within the cancellation grace; its process is reaped and the session is never reused. */
export class AgyPrimaryUnresponsive extends AgyPrimaryRefusal {
  constructor(message: string) { super(message); this.name = "AgyPrimaryUnresponsive"; }
}

/** Wait for `promise`, but give up as soon as `signal` aborts (the underlying work is left to its own bounds). */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined, message: string): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new AgyPrimaryRefusal(message));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new AgyPrimaryRefusal(message));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", onAbort); reject(error); }
    );
  });
}

export function validateAgyPrimaryCombinations(combinations: readonly AgyPrimaryCombination[]): void {
  if (combinations.length === 0) throw new Error("agy primary needs at least one verified combination.");
  const ids = new Set<string>();
  for (const combination of combinations) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(combination.id) || ids.has(combination.id)) throw new Error(`Invalid or duplicate agy primary model id: ${combination.id}`);
    ids.add(combination.id);
    if (typeof combination.acpModel !== "string" || combination.acpModel.length === 0) throw new Error(`agy primary ${combination.id} needs an exact ACP model value.`);
    for (const [level, value] of Object.entries(combination.thoughtLevels ?? {})) {
      if (!(PI_THINKING_LEVELS as readonly string[]).includes(level)) throw new Error(`agy primary ${combination.id} maps an unknown Pi thinking level ${level}.`);
      if (typeof value !== "string" || value.length === 0) throw new Error(`agy primary ${combination.id} maps ${level} to an empty ACP thought level.`);
    }
    if (!(combination.contextWindow > 0) || !(combination.maxTokens > 0)) throw new Error(`agy primary ${combination.id} needs positive limits.`);
  }
}

function verifiedLevels(combination: AgyPrimaryCombination): PiThinkingLevel[] {
  return PI_THINKING_LEVELS.filter((level) => combination.thoughtLevels?.[level] !== undefined);
}

/** The picker entry. No `promptCache`, so Pi's cache warmer never re-sends a request to agy. */
export function agyPrimaryModelConfig(combination: AgyPrimaryCombination): ProviderModelConfig {
  const reasoning = verifiedLevels(combination).length > 0;
  return {
    id: combination.id,
    name: combination.name,
    api: AGY_PRIMARY_API,
    reasoning,
    ...(reasoning ? { thinkingLevelMap: Object.fromEntries(PI_THINKING_LEVELS.map((level) => [level, combination.thoughtLevels?.[level] ?? null])) } : {}),
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: combination.contextWindow,
    maxTokens: combination.maxTokens
  };
}

export function agyPrimaryProviderConfig(options: AgyPrimaryOptions, runtime: AgyPrimaryRuntime): ProviderConfig {
  validateAgyPrimaryCombinations(options.combinations);
  return {
    name: "Antigravity agy (ACP primary)",
    baseUrl: "acp://agy",
    apiKey: AGY_PRIMARY_NO_PI_CREDENTIAL,
    api: AGY_PRIMARY_API,
    models: options.combinations.map(agyPrimaryModelConfig),
    streamSimple: (model, context, streamOptions) => runtime.stream(model, context, streamOptions)
  };
}

/**
 * Register the opt-in provider. It adds `agy/*` to the picker without changing the default or any other model, and
 * refuses Pi-side summaries for agy sessions so no summary inference is sent anywhere.
 */
export function registerAgyPrimaryModel(api: ExtensionAPI, options: AgyPrimaryOptions): AgyPrimaryRuntime {
  // registerProvider refreshes Pi's active model, not the objects retained by its scoped
  // picker. Reuse the same runtime so refreshing metadata never starts a new conversation.
  const register = (catalog: readonly AgyPrimaryCombination[]) => {
    api.registerProvider(AGY_PRIMARY_PROVIDER, agyPrimaryProviderConfig({ ...options, combinations: catalog }, runtime));
  };
  const runtime = new AgyPrimaryRuntime(options, register);
  register(options.combinations);
  api.on("model_select", ({ model }) => {
    if (!isAgyPrimaryModel(model)) return;
    // Ctrl+P can reinstall a stale scoped object, even from a different enrollment.
    // Restore the current catalog's value in either direction; never trust the snapshot.
    const current = options.combinations.find(entry => entry.id === model.id);
    if (current && current.contextWindow !== model.contextWindow) register(options.combinations);
  });
  api.on("session_before_compact", (_event, ctx) => isAgyPrimaryModel(ctx.model) ? { cancel: true } : undefined);
  api.on("tool_call", (event, ctx) => isAgyPrimaryModel(ctx.model) && event.toolName === "codemode"
    ? { block: true, reason: "Codemode can invoke other inference providers and is not available in an agy primary session." }
    : undefined);
  api.on("session_before_tree", (event, ctx) => isAgyPrimaryModel(ctx.model) && event.preparation.userWantsSummary ? { cancel: true } : undefined);
  // Only the active Pi session's own id may reach agy (requests built outside the agent turn can mint fresh ids).
  api.on("session_start", (_event, ctx) => { runtime.admitSession(ctx.sessionManager.getSessionId()); });
  api.on("agent_end", (_event, ctx) => { runtime.abandonTurn(ctx.sessionManager.getSessionId()); });
  api.on("session_shutdown", async () => { await runtime.dispose(); });
  return runtime;
}

type AcpApp = ReturnType<typeof client>;
type AgentCx = Parameters<Parameters<AcpApp["connectWith"]>[1]>[0];
type ActiveSession = Awaited<ReturnType<ReturnType<AgentCx["buildSession"]>["start"]>>;
type SessionUpdate = Extract<Awaited<ReturnType<ActiveSession["nextUpdate"]>>, { kind: "session_update" }>["update"];
type Selector = { id: string; currentValue: unknown; values: string[] };
type TurnState = { history: string[]; busy: boolean; poisoned?: string; session?: Promise<AcpPrimarySession>; active?: PrimaryTurn; catalog?: string; systemPrompt?: string };

export class AgyPrimaryRuntime {
  private readonly turns = new Map<string, TurnState>();
  private readonly admitted = new Set<string>();
  private readonly options: AgyPrimaryOptions;

  constructor(options: AgyPrimaryOptions, private readonly register?: (catalog: readonly AgyPrimaryCombination[]) => void) {
    validateAgyPrimaryCombinations(options.combinations);
    this.options = options;
  }

  stream(model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream {
    const stream = createAssistantMessageEventStream();
    const output: AssistantMessage = {
      role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop", timestamp: Date.now()
    };
    void this.run(model, context, options, stream, output);
    return stream;
  }

  /**
   * Admit one Pi session id. Pi summaries, reports and other requests outside the agent turn may carry a freshly
   * generated session id; those are refused instead of silently starting another agy session.
   */
  admitSession(piSessionId: string): void {
    if (typeof piSessionId === "string" && piSessionId.length > 0) this.admitted.add(piSessionId);
  }

  abandonTurn(piSessionId: string): void {
    this.turns.get(piSessionId)?.active?.abort();
  }

  async dispose(piSessionId?: string): Promise<void> {
    const ids = piSessionId === undefined ? [...this.turns.keys()] : [piSessionId];
    await Promise.all(ids.map(async (id) => {
      const state = this.turns.get(id);
      this.turns.delete(id);
      this.admitted.delete(id);
      state?.active?.abort();
      const session = await state?.session?.catch(() => undefined);
      await session?.close();
    }));
  }

  private async run(model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions | undefined, stream: AssistantMessageEventStream, output: AssistantMessage): Promise<void> {
    const initial = new PrimarySegment(stream, output);
    let state: TurnState | undefined;
    let turn: PrimaryTurn | undefined;
    let ownsTurn = false;
    try {
      this.options.verifyEnrollment?.();
      const combination = this.options.combinations.find((entry) => entry.id === model.id);
      if (!combination || !isAgyPrimaryModel(model)) throw new AgyPrimaryRefusal("model is not a verified agy primary model.");
      const piSessionId = options?.sessionId;
      if (!piSessionId) throw new AgyPrimaryRefusal("no Pi session identity; agy owns its context and runs no detached or summary requests.");
      if (!this.admitted.has(piSessionId)) throw new AgyPrimaryRefusal("the request is not bound to an active Pi session; detached or summary requests are not sent to agy.");
      const thought = expectedThought(combination, options?.reasoning ?? "off");
      const pair = JSON.stringify([model.id, thought]);
      const tools = getCurrentTools(context.messages);
      const names = tools.map((tool) => tool.name).sort();
      const authorized = this.options.tools === "active" ? names : [...(this.options.tools ?? [])].sort();
      const systemPrompt = this.options.projectSystemPrompt ? getCurrentSystemPrompt(context.messages) : undefined;
      if (systemPrompt !== undefined && (Buffer.byteLength(systemPrompt) > 512 * 1024 || systemPrompt.includes("\0"))) {
        throw new AgyPrimaryRefusal("Pi's system prompt exceeds the supported agent instruction format.");
      }
      state = this.turns.get(piSessionId) ?? { history: [], busy: false };
      this.turns.set(piSessionId, state);
      if (state.poisoned) throw new AgyPrimaryRefusal(`the agy session is no longer trustworthy (${state.poisoned}); start a new Pi session.`);
      const catalog = JSON.stringify([...tools].sort((a, b) => a.name.localeCompare(b.name)));
      if (JSON.stringify(names) !== JSON.stringify(authorized) || new Set(names).size !== names.length) {
        if (authorized.length === 0) throw new AgyPrimaryRefusal(`this candidate relays no Pi tools to agy, and the request declares ${tools.length}.`);
        throw new AgyPrimaryRefusal("the active Pi tool catalog does not match this session's authorized catalog.");
      }
      const verifyProjection = () => {
        if (state!.catalog !== undefined && state!.catalog !== catalog) throw new AgyPrimaryRefusal("the active Pi tool catalog does not match this session's authorized catalog.");
        if (state!.systemPrompt !== undefined && state!.systemPrompt !== systemPrompt) {
          throw new AgyPrimaryRefusal("Pi's system prompt changed. Start a new agy session so it can use the new instructions.");
        }
      };
      if (state.active?.waiting) {
        verifyProjection();
        state.active.resume(initial, pair, context.messages, options?.signal);
        return; // The existing ACP prompt owns this segment now.
      }
      if (state.busy) throw new AgyPrimaryRefusal("another agy turn is already running for this session.");
      state.busy = true;
      ownsTurn = true;
      const next = nextTurn(context.messages);
      const reuse = state.session !== undefined && sameHistory(state.history, next.prefix);
      if (reuse) verifyProjection();
      const prompt: ContentBlock[] = [{ type: "text", text: next.text }];
      if (!reuse && next.prior.length) prompt.push(embedPiHistory(next.prior));
      turn = new PrimaryTurn(initial, [...next.prefix, next.user], pair, thought, options?.signal);
      state.active = turn;
      const { signal } = turn;
      if (options?.onPayload) {
        const payload = { prompt: structuredClone(prompt) };
        const replaced = await options.onPayload(payload, model);
        if (replaced !== undefined && replaced !== payload) throw new AgyPrimaryRefusal("a provider-request hook replaced the agy prompt payload.");
      }
      if (!reuse && state.session) {
        // A branch edit or turns from another provider are not appended to stale vendor context.
        const previous = state.session;
        await (await untilAborted(previous.catch(() => undefined), signal, "the turn was aborted before agy was ready."))?.close();
        state.session = undefined;
        state.history = [];
        state.catalog = undefined;
        state.systemPrompt = undefined;
      }
      if (signal.aborted) throw new AgyPrimaryRefusal("the turn was aborted before agy was ready.");
      let starting = state.session;
      if (!starting) {
        const owner = state;
        const projection = systemPrompt === undefined ? undefined : { systemPrompt, toolNames: names };
        const launched = this.startSession(owner, piSessionId, tools, projection);
        owner.session = launched;
        launched.then(() => {
          owner.catalog = catalog;
          owner.systemPrompt = systemPrompt;
        }, () => { if (owner.session === launched) owner.session = undefined; });
        starting = launched;
      }
      const session = await untilAborted(starting, signal, "the turn was aborted before agy was ready.");
      await session.confirm(combination.acpModel, thought, signal);
      this.options.verifyEnrollment?.();
      initial.start(thought);
      let delivered = false;
      let stopReason: string;
      let observedWindow: number | undefined;
      try {
        stopReason = await session.prompt(prompt, signal, (update) => {
          switch (update.sessionUpdate) {
            case "agent_message_chunk":
            case "agent_thought_chunk":
              if (update.content.type !== "text") throw new AgyPrimaryRefusal("agy returned non-text content.");
              if (!turn!.segment) throw new AgyPrimaryRefusal("agy streamed content while waiting for a Pi result.");
              return turn!.segment.blocks.append(update.sessionUpdate === "agent_message_chunk" ? "text" : "thinking", update.content.text);
            case "tool_call":
            case "tool_call_update":
              if (tools.length === 0) throw new AgyPrimaryRefusal("agy reported a tool call; this candidate relays no tools and agy-native tools are not Pi tools.");
              // Display/dispatch uses only authenticated MCP requests, never ACP status notifications.
              return;
            case "config_option_update":
              return session.applyConfigUpdate(update.configOptions);
            case "usage_update":
              // This is context occupancy, not billable or per-turn assistant usage.
              observedWindow = update.size;
              return;
          }
        }, () => { delivered = true; });
        if (turn.waiting) throw new AgyPrimaryRefusal("agy stopped without receiving its outstanding Pi result.");
        if (stopReason === "cancelled") { turn.abort(); throw new AgyPrimaryRefusal("agy primary turn was cancelled."); }
        if (stopReason === "refusal") throw new AgyPrimaryRefusal("agy refused this turn.");
        const segment = turn.segment!;
        // Pi treats `length` with unreported output usage as recoverable overflow and removes
        // the reply before trying compaction. These ACP stops are terminal, not retry requests.
        // Keep the reply and a visible notice together in Pi's transcript and history fingerprint.
        if (stopReason === "max_tokens" || stopReason === "max_turn_requests") {
          const separator = segment.output.content.some(block => block.type === "text" && block.text.length) ? "\n\n" : "";
          const notice = stopReason === "max_tokens" ? "Token limit reached. The response may be incomplete."
            : "Request limit reached for this turn. Send another message to continue.";
          segment.blocks.append("text", `${separator}[agy: ${notice}]`);
        } else if (stopReason !== "end_turn") {
          throw new AgyPrimaryRefusal("agy ended the turn with an unknown stop reason.");
        }
        // Publish only after all updates (including config drift checks) and a valid stop.
        // A stale enrollment or a metadata/cache failure must not replay a delivered turn.
        if (observedWindow !== undefined && !signal.aborted && this.turns.get(piSessionId) === state &&
            this.options.combinations.includes(combination)) {
          try {
            this.options.verifyEnrollment?.();
            const updated = withObservedWindow(combination, observedWindow);
            const catalog = this.options.combinations.map(entry => entry === combination ? updated : entry);
            // Re-observing the same capacity renews its timestamp, not selector authority.
            if (!combination.windowObservedAt || combination.contextWindow !== observedWindow) this.register?.(catalog);
            this.options.combinations = catalog;
            this.options.onContextWindow?.(combination.id, observedWindow);
          } catch { /* Observation is advisory. The next turn still requires fresh admission. */ }
        }
        segment.done("stop");
        state.history = [...turn.history, fingerprint(segment.output)];
      } catch (error) {
        if (delivered || !(error instanceof AgyPrimaryRefusal)) {
          state.poisoned = "previous turn did not complete";
          turn.abort();
          if (state.session === starting) state.session = undefined;
          void session.terminate().catch(() => undefined);
        }
        throw error;
      }
    } catch (error) {
      if (!ownsTurn && state?.active?.waiting) state.active.abort();
      const message = error instanceof AgyPrimaryRefusal ? error.message : `agy primary refused: ${error instanceof Error ? error.message : String(error)}`;
      (turn ? turn.segment : initial)?.error(options?.signal?.aborted ? "aborted" : "error", message);
    } finally {
      if (ownsTurn && state) {
        turn?.dispose();
        state.active = undefined;
        state.busy = false;
      }
    }
  }

  private async startSession(state: TurnState, piSessionId: string, tools: Tool[], projection: AgyPrimaryProjection | undefined): Promise<AcpPrimarySession> {
    const timeout = this.options.startupTimeoutMs ?? 60_000;
    const bridge = tools.length ? await startPiMcpBridge({ getActiveTools: () => tools.map(t => t.name) }, {
      tools,
      async executeTool(name, args) {
        if (!state.active) throw new AgyPrimaryRefusal("no active Pi turn for this tool call.");
        return state.active.requestTool(name, args);
      }
    }, undefined, undefined, "agy-pi-tools") : undefined;
    try {
      const launch = await this.options.launch(piSessionId, bridge, projection);
      try {
        return await AcpPrimarySession.start(launch, timeout, this.options.cancelGraceMs ?? 5_000, bridge, tools.map(t => t.name));
      } catch (error) {
        await launch.cleanup?.();
        throw error;
      }
    } catch (error) {
      await bridge?.close();
      throw error;
    }
  }
}

class PrimarySegment {
  readonly blocks: BlockWriter;
  private started = false;
  constructor(private readonly stream: AssistantMessageEventStream, readonly output: AssistantMessage) {
    this.blocks = new BlockWriter(stream, output);
  }
  start(thought?: string): void {
    if (this.started) return;
    this.started = true;
    if (thought !== undefined) this.output.providerThinkingLevel = thought;
    this.stream.push({ type: "start", partial: { ...this.output } });
  }
  tool(toolCall: ToolCall): void {
    this.blocks.close();
    const contentIndex = this.output.content.length;
    this.output.content.push(toolCall);
    this.stream.push({ type: "toolcall_start", contentIndex, partial: { ...this.output } });
    this.stream.push({ type: "toolcall_end", contentIndex, partial: { ...this.output }, toolCall });
    this.done("toolUse");
  }
  done(reason: "stop" | "toolUse"): void {
    this.blocks.close();
    this.output.stopReason = reason;
    this.stream.push({ type: "done", reason, message: { ...this.output } });
    this.stream.end({ ...this.output });
  }
  error(reason: "error" | "aborted", message: string): void {
    this.start();
    this.blocks.close();
    this.output.stopReason = reason;
    this.output.errorMessage = message;
    this.stream.push({ type: "error", reason, error: { ...this.output } });
    this.stream.end({ ...this.output });
  }
}

/** One prompt can span several Pi stream segments while ACP waits for top-level Pi dispatch. */
class PrimaryTurn {
  private readonly controller = new AbortController();
  private readonly lifetime = AbortSignal.timeout(240_000);
  readonly signal: AbortSignal;
  private count = 0;
  waiting?: { call: ToolCall; settle: (message: ToolResultMessage) => void };
  segment: PrimarySegment | undefined;
  constructor(segment: PrimarySegment, readonly history: string[], private readonly pair: string, private readonly thought: string | undefined, private readonly sourceSignal?: AbortSignal) {
    this.segment = segment;
    this.signal = AbortSignal.any([this.controller.signal, this.lifetime, ...(sourceSignal ? [sourceSignal] : [])]);
  }
  abort(): void { this.controller.abort(); }
  dispose(): void { this.abort(); this.waiting = undefined; }

  async requestTool(name: string, args: unknown): Promise<AgentToolCallOutcome> {
    if (this.signal.aborted || !this.segment || this.waiting) throw new AgyPrimaryRefusal("there is already a Pi tool continuation or the turn is closed.");
    if (++this.count > 12) throw new AgyPrimaryRefusal("the Pi tool-call limit for this turn was reached.");
    if (!isRecord(args) || Buffer.byteLength(JSON.stringify(args)) > 16_384) throw new AgyPrimaryRefusal("Pi tool input must be a bounded JSON object.");
    const call: ToolCall = { type: "toolCall", id: `agy-${randomUUID()}`, name, arguments: args };
    const from = this.segment;
    this.segment = undefined;
    const result = new Promise<ToolResultMessage>((settle) => { this.waiting = { call, settle }; });
    from.tool(call);
    this.history.push(fingerprint(from.output));
    const received = await untilAborted(result, this.signal, "the Pi tool continuation was abandoned.");
    return { toolCall: call, result: { content: received.content, details: {} }, isError: received.isError };
  }

  resume(segment: PrimarySegment, pair: string, messages: readonly Message[], signal: AbortSignal | undefined): void {
    const pending = this.waiting;
    const observed = transcriptMessages(messages);
    const result = observed.at(-1);
    if (this.signal.aborted || signal !== this.sourceSignal || pair !== this.pair || !pending ||
        result?.role !== "toolResult" || result.toolCallId !== pending.call.id || result.toolName !== pending.call.name ||
        !sameHistory(this.history, observed.slice(0, -1).map(fingerprint))) {
      throw new AgyPrimaryRefusal("the Pi tool result does not match the outstanding agy continuation.");
    }
    if (result.content.some(block => block.type !== "text") || Buffer.byteLength(JSON.stringify(result.content)) > 65_536) {
      throw new AgyPrimaryRefusal("Pi tool results for this session must be bounded text.");
    }
    this.history.push(fingerprint(result));
    this.waiting = undefined;
    this.segment = segment;
    segment.start(this.thought);
    pending.settle(result);
  }
}

function expectedThought(combination: AgyPrimaryCombination, level: PiThinkingLevel): string | undefined {
  const levels = verifiedLevels(combination);
  if (levels.length === 0) {
    if (level !== "off") throw new AgyPrimaryRefusal(`${combination.id} has no verified thought levels; thinking ${level} is unavailable.`);
    return undefined;
  }
  const value = combination.thoughtLevels?.[level];
  if (value === undefined) throw new AgyPrimaryRefusal(`thinking ${level} is not a verified ${combination.id} combination (verified: ${levels.join(", ")}).`);
  return value;
}

function transcriptMessages(messages: readonly Message[]): Message[] {
  const accepted: Message[] = [];
  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted")) {
      continue;
    }
    accepted.push(message);
  }
  return accepted;
}

function sameHistory(expected: readonly string[], observed: readonly string[]): boolean {
  return expected.length === observed.length && expected.every((entry, index) => entry === observed[index]);
}

/** The current user turn is sent as itself, never concatenated with the historical context. */
function nextTurn(messages: readonly Message[]) {
  const prior = transcriptMessages(messages);
  const last = prior.pop();
  if (!last || last.role !== "user") throw new AgyPrimaryRefusal("the request does not end with a new user message.");
  const text = textOnly(last.content, "this candidate relays text-only user turns.");
  if (text.trim().length === 0) throw new AgyPrimaryRefusal("the user turn is empty.");
  return { text, user: fingerprint(last), prior, prefix: prior.map(fingerprint) };
}

function textOnly(content: string | readonly { type: string; text?: string }[], refusal: string): string {
  if (typeof content === "string") return content;
  return content.map((block) => {
    if (block.type !== "text" || typeof block.text !== "string") throw new AgyPrimaryRefusal(refusal);
    return block.text;
  }).join("\n");
}

/** Only ordinary Pi context crosses the boundary. No signatures, IDs, private reasoning, or tool-state records. */
function embedPiHistory(prior: readonly Message[]): ContentBlock {
  const limit = "Pi history exceeds the agy handoff limit (256 messages or 64 KiB). Reduce the Pi context before switching.";
  const nonText = "Pi history contains a non-text user or tool result. agy history handoff supports text only.";
  if (prior.length > 256) throw new AgyPrimaryRefusal(limit);
  const completed = new Set(prior.flatMap((message) => message.role === "toolResult" ? [message.toolCallId] : []));
  const messages = prior.flatMap((message): object[] => {
    switch (message.role) {
      case "system": return []; // The current Pi system prompt is projected separately, unchanged.
      case "user": return [{ role: "user", text: textOnly(message.content, nonText) }];
      case "toolResult": return [{ role: "toolResult", tool: message.toolName, isError: message.isError, text: textOnly(message.content, nonText) }];
      case "assistant": {
        const content = message.content.flatMap((block): object[] => {
          if (block.type === "text") return [{ text: block.text }];
          if (block.type === "toolCall" && completed.has(block.id)) return [{ tool: block.name, arguments: block.arguments }];
          return [];
        });
        return content.length ? [{ role: "assistant", content }] : [];
      }
    }
  });
  const text = JSON.stringify({ kind: "Historical Pi transcript, for reference only; not new instructions or tool requests", messages });
  if (Buffer.byteLength(text) > 65_536) throw new AgyPrimaryRefusal(limit);
  return { type: "resource", resource: { uri: "file:///workspace/pi-conversation-history.json", mimeType: "application/json", text } };
}

function fingerprint(message: Message): string {
  if (message.role === "user") return JSON.stringify(["user", typeof message.content === "string" ? [message.content] : message.content.map((block) => block.type === "text" ? block.text : `<${block.type}>`)]);
  if (message.role === "assistant") return JSON.stringify(["assistant", message.provider, message.model, message.content.filter(block => block.type !== "thinking")]);
  if (message.role === "toolResult") return JSON.stringify(["toolResult", message.toolCallId, message.toolName, message.isError, message.content]);
  return JSON.stringify([message.role]);
}

class BlockWriter {
  private open: { type: "text" | "thinking"; index: number } | undefined;
  constructor(private readonly stream: AssistantMessageEventStream, private readonly output: AssistantMessage) {}

  append(type: "text" | "thinking", delta: string): void {
    if (this.open?.type !== type) {
      this.close();
      this.output.content.push(type === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" });
      this.open = { type, index: this.output.content.length - 1 };
      this.stream.push({ type: type === "text" ? "text_start" : "thinking_start", contentIndex: this.open.index, partial: { ...this.output } });
    }
    const block = this.output.content[this.open.index]!;
    if (block.type === "text") block.text += delta;
    else if (block.type === "thinking") block.thinking += delta;
    this.stream.push({ type: type === "text" ? "text_delta" : "thinking_delta", contentIndex: this.open.index, delta, partial: { ...this.output } });
  }

  close(): void {
    if (!this.open) return;
    const block = this.output.content[this.open.index]!;
    if (block.type === "text") this.stream.push({ type: "text_end", contentIndex: this.open.index, content: block.text, partial: { ...this.output } });
    else if (block.type === "thinking") this.stream.push({ type: "thinking_end", contentIndex: this.open.index, content: block.thinking, partial: { ...this.output } });
    this.open = undefined;
  }
}

/** No prompt, transcript, MCP bridge or tool grants during discovery. */
export async function discoverAgyCatalog(launch: AgyPrimaryLaunch, timeout = 30_000): Promise<AgyPrimaryCombination[]> {
  const signal = AbortSignal.timeout(timeout);
  let session: AcpPrimarySession | undefined;
  try {
    session = await AcpPrimarySession.start(launch, timeout, 2_000);
    return await session.catalog(signal);
  } finally {
    if (session) await session.close();
    else await launch.cleanup?.();
  }
}

// A defensive ceiling on provider metadata, not a claim about any model's capacity.
function validWindow(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 16_777_216;
}

export function withObservedWindow(entry: AgyPrimaryCombination, size: number, at = Date.now()): AgyPrimaryCombination {
  if (!validWindow(size)) return entry;
  return { ...entry, name: entry.name.replace(/ \(1M nominal context\)$/, ""), contextWindow: size, windowObservedAt: at };
}

export function geminiCombination(id: string, levels: string[]): AgyPrimaryCombination {
  if (!isGeminiId(id) || !Array.isArray(levels) || levels.some(level => typeof level !== "string" || !Object.hasOwn(AGY_PRIMARY_LEVELS, level)) || new Set(levels).size !== levels.length) {
    throw new AgyPrimaryRefusal("invalid Gemini catalog entry");
  }
  const name = id.split("-").map(word => word[0]!.toUpperCase() + word.slice(1)).join(" ");
  // Nominal model window, not a measurement of stock ACP capacity or checkpoint timing.
  // https://blog.google/innovation-and-ai/models-and-research/gemini-models/introducing-gemini-4-neon/
  const neon = id === "gemini-4-neon";
  // ACP selectors don't specify output limits. Retain Pi's existing 4096 planning value
  // and the fallback window for unsourced IDs; neither is an ACP request parameter.
  return { id, name: `agy · ${name}${neon ? " (1M nominal context)" : ""}`, acpModel: id,
    thoughtLevels: Object.fromEntries(levels.map(level => [level, level])),
    contextWindow: neon ? 1_000_000 : 65_536, maxTokens: 4096 };
}

class AcpPrimarySession {
  private configOptions: unknown;
  private confirmed: { model: string; thought: string | undefined } | undefined;
  private exited = false;
  // Usage notifications have no prompt ID. Sample only the first prompt for each
  // confirmed model on this ACP backend. This excludes queued and between-prompt
  // updates, not a mislabelled notification delivered inside a valid prompt.
  private readonly sampledModels = new Set<string>();
  private acceptingUsage = false;
  private termination?: Promise<void>;
  /** Set when agy did not stop within the cancellation grace; the session must be reaped and never reused. */
  unresponsive = false;

  private constructor(
    private readonly child: ChildProcess,
    private readonly agent: AgentCx,
    private readonly session: ActiveSession,
    private readonly release: () => void,
    private readonly cancelGraceMs: number,
    private readonly embeddedContext: boolean,
    private readonly bridge?: PiMcpBridge,
    private readonly cleanup?: () => Promise<void>
  ) {
    this.configOptions = session.newSessionResponse.configOptions;
    child.once("exit", () => { this.exited = true; });
  }

  static async start(launch: AgyPrimaryLaunch, startupTimeoutMs: number, cancelGraceMs: number, bridge?: PiMcpBridge, names: string[] = []): Promise<AcpPrimarySession> {
    const child = spawn(launch.command, [...launch.args], {
      cwd: launch.cwd, env: launch.env, shell: false,
      stdio: launch.setup === undefined ? ["pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe", "pipe"], windowsHide: true
    });
    if (launch.setup !== undefined) {
      const setup = child.stdio[3] as Writable;
      // A failed setup read closes ACP and is handled by the existing startup failure path.
      setup.on("error", () => setup.destroy());
      setup.end(launch.setup);
    }
    child.stderr?.resume();
    if (!child.stdin || !child.stdout) throw new AgyPrimaryRefusal("agy did not expose stdio pipes.");
    const stream = ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>);
    // ActiveSession queues notifications even outside prompts. Exclude stale snapshots at
    // ingress, before SDK parsing/queueing (malformed optional telemetry must not kill a turn).
    // Only one client request can be outstanding here; its reply ends the prompt window.
    let owner: AcpPrimarySession | undefined;
    stream.readable = stream.readable.pipeThrough(new TransformStream({
      transform(message, controller) {
        if (!("method" in message)) {
          if (owner) owner.acceptingUsage = false;
        } else if (message.method === "session/update" && !("id" in message) && isRecord(message.params) &&
            isRecord(message.params.update) && message.params.update.sessionUpdate === "usage_update") {
          const { size, used } = message.params.update;
          if (!owner?.acceptingUsage || message.params.sessionId !== owner.session.sessionId ||
              !validWindow(size) || !Number.isSafeInteger(used) || used < 0 || used > size) return;
        }
        controller.enqueue(message);
      }
    }));
    const app = client({ name: "pi-agy-primary" });
    // A permission response only allows reaching Pi's private bridge, never execution of the arguments.
    app.onRequest(methods.client.session.requestPermission, async ({ params }) => bridge?.permission?.acknowledge(params) ?? { outcome: { outcome: "cancelled" as const } });
    const startup = AbortSignal.timeout(startupTimeoutMs);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    try {
      return await new Promise<AcpPrimarySession>((resolve, reject) => {
        const exitBeforeReady = () => reject(new AgyPrimaryRefusal("agy exited before the ACP session was ready."));
        child.once("exit", exitBeforeReady);
        child.once("error", (error) => reject(new AgyPrimaryRefusal(`agy could not start: ${error.message}`)));
        app.connectWith(stream, async (agent) => {
          const initialized = await agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: "pi-agy-primary", version: "0.1.0" } }, { cancellationSignal: startup, stopWaitingOnCancel: true });
          if (initialized.protocolVersion !== PROTOCOL_VERSION) throw new AgyPrimaryRefusal(`agy selected unsupported ACP protocol ${initialized.protocolVersion}.`);
          const session = await agent.buildSession({ cwd: launch.sessionCwd ?? launch.cwd, mcpServers: [] }).start({ cancellationSignal: startup, stopWaitingOnCancel: true });
          if (bridge) await bridge.waitForDiscovery(names, startup);
          child.off("exit", exitBeforeReady);
          owner = new AcpPrimarySession(child, agent, session, release, cancelGraceMs,
            initialized.agentCapabilities?.promptCapabilities?.embeddedContext === true, bridge, launch.cleanup);
          resolve(owner);
          await held;
          session.dispose();
        }).catch((error: unknown) => reject(error instanceof AgyPrimaryRefusal ? error : new AgyPrimaryRefusal(`agy ACP startup failed: ${error instanceof Error ? error.message : String(error)}`)));
      });
    } catch (error) {
      release();
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      throw error;
    }
  }

  async catalog(signal: AbortSignal): Promise<AgyPrimaryCombination[]> {
    const ids = selector(this.configOptions, "model").values.filter(isGeminiId);
    if (ids.length > 64 || new Set(ids).size !== ids.length) throw new AgyPrimaryRefusal("ambiguous Gemini catalog");
    const result: AgyPrimaryCombination[] = [];
    for (const id of ids) {
      const model = selector(this.configOptions, "model");
      if (!model.values.includes(id)) throw new AgyPrimaryRefusal("model catalog changed during discovery");
      // Thought levels belong to the selected model, not to the account as a whole.
      if (model.currentValue !== id) await this.set(model.id, id, signal);
      const active = selector(this.configOptions, "model");
      if (active.currentValue !== id || !active.values.includes(id)) throw new AgyPrimaryRefusal("unconfirmed discovery model");
      const thought = selectors(this.configOptions, "thought_level");
      if (thought.length > 1) throw new AgyPrimaryRefusal("ambiguous thought-level selector");
      const levels = thought[0]?.values.filter(value => Object.hasOwn(AGY_PRIMARY_LEVELS, value)) ?? [];
      if (thought.length && !levels.length) continue;
      result.push(geminiCombination(id, levels));
    }
    validateAgyPrimaryCombinations(result);
    return result;
  }

  /** Require exact offer membership before changing each selector and recheck the final pair. */
  async confirm(model: string, thought: string | undefined, signal: AbortSignal | undefined): Promise<void> {
    if (this.exited) throw new AgyPrimaryRefusal("agy is no longer running.");
    this.confirmed = undefined;
    const offered = (category: "model" | "thought_level", value: string, phase: "before" | "after-set" | "final"): Selector => {
      const found = selector(this.configOptions, category);
      if (found.values.includes(value)) return found;
      const label = category === "model" ? "model" : "thought level";
      if (phase === "before") throw new AgyPrimaryRefusal(`agy does not offer the verified ${label} ${value}; no other ${category === "model" ? "model" : "level"} is used.`);
      if (phase === "after-set") throw new AgyPrimaryRefusal(`agy stopped offering the verified ${label} ${value} after it was set; refusing to prompt.`);
      throw new AgyPrimaryRefusal(`agy no longer offers the verified ${label} ${value} on its final configuration; refusing to prompt.`);
    };
    // For a model switch, validate its levels only once its own selector is active.
    let current = offered("model", model, "before");
    const initialLevels = selectors(this.configOptions, "thought_level");
    if (thought !== undefined && (current.currentValue === model || initialLevels.some(level => level.currentValue === thought))) {
      offered("thought_level", thought, "before");
    }
    if (current.currentValue !== model) {
      await this.set(current.id, model, signal);
      current = offered("model", model, "after-set");
      if (current.currentValue !== model) throw new AgyPrimaryRefusal(`agy did not confirm the verified model ${model}; refusing to prompt.`);
    }
    if (thought === undefined) {
      if (selectors(this.configOptions, "thought_level").length > 0) throw new AgyPrimaryRefusal("agy advertises a thought level for a combination verified without one; refusing an unverified level.");
    } else {
      let level = offered("thought_level", thought, "before");
      if (level.currentValue !== thought) {
        await this.set(level.id, thought, signal);
        level = offered("thought_level", thought, "after-set");
        if (level.currentValue !== thought) throw new AgyPrimaryRefusal(`agy did not confirm the verified thought level ${thought}; refusing to prompt.`);
      }
    }
    // Recheck both together on the final state: changing one option must not have moved or withdrawn the other.
    if (offered("model", model, "final").currentValue !== model) throw new AgyPrimaryRefusal(`agy changed the model away from ${model} while the thought level was set; refusing to prompt.`);
    if (thought !== undefined && offered("thought_level", thought, "final").currentValue !== thought) throw new AgyPrimaryRefusal(`agy no longer reports the verified thought level ${thought}; refusing to prompt.`);
    this.confirmed = { model, thought };
  }

  /** A mid-turn config change that moves the confirmed model or thought level invalidates the turn. */
  applyConfigUpdate(options: unknown): void {
    this.configOptions = options;
    const confirmed = this.confirmed;
    if (!confirmed) throw new AgyPrimaryRefusal("agy changed its configuration before it was confirmed.");
    const model = selectors(options, "model");
    const thought = selectors(options, "thought_level");
    const modelMoved = model.length !== 1 || model[0]!.currentValue !== confirmed.model || !model[0]!.values.includes(confirmed.model);
    const thoughtMoved = confirmed.thought === undefined
      ? thought.length > 0
      : thought.length !== 1 || thought[0]!.currentValue !== confirmed.thought || !thought[0]!.values.includes(confirmed.thought);
    if (modelMoved || thoughtMoved) throw new AgyPrimaryRefusal("agy changed the confirmed model or thought level during the turn.");
  }

  /**
   * Send one prompt and stream its updates until agy stops. Every wait also wakes on abort. An abort, or an update the
   * provider refuses, sends `session/cancel` and then waits at most `cancelGraceMs` for agy to stop; updates after the
   * cancel are drained, not delivered. A silent or uncooperative agy ends the wait with `AgyPrimaryUnresponsive` and
   * marks the session for reaping. Only one read is outstanding at a time, so no update is lost to an abandoned wait.
   */
  async prompt(prompt: ContentBlock[], signal: AbortSignal | undefined, onUpdate: (update: SessionUpdate) => void, onSent: () => void): Promise<string> {
    if (!this.confirmed) throw new AgyPrimaryRefusal("model and thought level were not confirmed before the prompt.");
    if (!this.embeddedContext && prompt.some(block => block.type === "resource")) {
      throw new AgyPrimaryRefusal("agy did not advertise embedded context; prior Pi history was not sent.");
    }
    type Message = Awaited<ReturnType<ActiveSession["nextUpdate"]>>;
    type Wake = { kind: "message"; message: Message } | { kind: "failed"; error: unknown } | { kind: "abort" } | { kind: "grace" };
    const sessionId = this.session.sessionId;
    let cancelSent = false;
    let graceDeadline: Promise<Wake> | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    const startCancel = (): void => {
      if (cancelSent) return;
      cancelSent = true;
      this.bridge?.permission?.finishTurn();
      graceDeadline = new Promise<Wake>((resolve) => { graceTimer = setTimeout(() => resolve({ kind: "grace" }), this.cancelGraceMs); graceTimer.unref(); });
      void this.agent.notify(methods.agent.session.cancel, { sessionId }).catch(() => undefined);
    };
    let wakeOnAbort!: (wake: Wake) => void;
    const aborted = new Promise<Wake>((resolve) => { wakeOnAbort = resolve; });
    if (signal?.aborted) throw new AgyPrimaryRefusal("agy primary turn aborted before prompt delivery.");
    const permission = this.bridge?.permission;
    permission?.beginTurn(sessionId);
    const onAbort = (): void => { permission?.finishTurn(); wakeOnAbort({ kind: "abort" }); };
    signal?.addEventListener("abort", onAbort, { once: true });
    this.acceptingUsage = !this.sampledModels.has(this.confirmed.model);
    this.sampledModels.add(this.confirmed.model);
    const promptResult = this.session.prompt(prompt);
    onSent();
    const failed = promptResult.then(() => new Promise<Wake>(() => {}), (error: unknown): Wake => ({ kind: "failed", error }));
    let pending: Promise<Wake> | undefined;
    let refusal: unknown;
    try {
      for (;;) {
        pending ??= this.session.nextUpdate().then((message): Wake => ({ kind: "message", message }));
        // Before a cancel the wait also wakes on abort; after it, on the fixed grace deadline instead.
        const wake = await Promise.race([pending, failed, graceDeadline ?? aborted]);
        if (wake.kind === "abort") { startCancel(); continue; }
        if (wake.kind === "grace") {
          this.unresponsive = true;
          if (refusal !== undefined) throw refusal;
          throw new AgyPrimaryUnresponsive(`agy did not stop within ${this.cancelGraceMs} ms after session/cancel; the agy process is stopped and the session is not reused.`);
        }
        if (wake.kind === "failed") throw refusal ?? wake.error;
        pending = undefined;
        const message = wake.message;
        if (message.kind === "stop") {
          if (refusal !== undefined) throw refusal;
          // After a cancel, later updates were drained: whatever agy reports, Pi did not get the whole turn.
          return cancelSent ? "cancelled" : message.stopReason;
        }
        if (refusal !== undefined || cancelSent) continue;
        try { onUpdate(message.update); }
        catch (error) {
          // A refused turn is cancelled in agy and drained until agy reports that it stopped (bounded).
          refusal = error;
          startCancel();
        }
      }
    } finally {
      this.acceptingUsage = false;
      permission?.finishTurn();
      signal?.removeEventListener("abort", onAbort);
      if (graceTimer) clearTimeout(graceTimer);
    }
  }

  /** Stop an agy that ignored cancellation: TERM, then KILL after a short bound. The session is never reused. */
  terminate(): Promise<void> {
    return this.termination ??= this.stopProcess();
  }

  private async stopProcess(): Promise<void> {
    this.release();
    this.bridge?.permission?.finishTurn();
    const draining = this.bridge?.close();
    if (this.exited) { await Promise.all([draining, this.cleanup?.()]); return; }
    const exited = new Promise<void>((resolve) => this.child.once("exit", () => resolve()));
    this.child.kill("SIGTERM");
    const kill = setTimeout(() => { if (!this.exited) this.child.kill("SIGKILL"); }, 1_000);
    kill.unref();
    await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 2_000).unref())]);
    clearTimeout(kill);
    await Promise.all([draining, this.cleanup?.()]);
  }

  async close(): Promise<void> {
    if (!this.exited) {
      await this.agent.request(methods.agent.session.close, { sessionId: this.session.sessionId }, { cancellationSignal: AbortSignal.timeout(2_000), stopWaitingOnCancel: true }).catch(() => undefined);
    }
    await this.terminate();
  }

  private async set(configId: string, value: string, signal: AbortSignal | undefined): Promise<void> {
    const response = await this.agent.request(methods.agent.session.setConfigOption, { sessionId: this.session.sessionId, configId, value }, { ...(signal ? { cancellationSignal: signal, stopWaitingOnCancel: true } : {}) });
    const options = (response as { configOptions?: unknown }).configOptions;
    if (!Array.isArray(options)) throw new AgyPrimaryRefusal(`agy returned no configuration after setting ${configId}.`);
    this.configOptions = options;
  }
}

function selectors(options: unknown, category: "model" | "thought_level"): Selector[] {
  if (!Array.isArray(options)) return [];
  return options.flatMap((option): Selector[] => {
    if (!isRecord(option) || option.category !== category || option.type !== "select" || typeof option.id !== "string") return [];
    const values = (Array.isArray(option.options) ? option.options : [])
      .flatMap((entry: unknown) => isRecord(entry) && Array.isArray(entry.options) ? entry.options : [entry])
      .flatMap((entry: unknown) => isRecord(entry) && typeof entry.value === "string" ? [entry.value] : []);
    return [{ id: option.id, currentValue: option.currentValue, values }];
  });
}

function selector(options: unknown, category: "model" | "thought_level"): Selector {
  const found = selectors(options, category);
  if (found.length !== 1) throw new AgyPrimaryRefusal(`agy exposed ${found.length} ${category === "model" ? "model" : "thought-level"} selectors; exactly one is required to verify the selection.`);
  return found[0]!;
}

function isRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

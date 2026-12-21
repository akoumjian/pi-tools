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
 * execute a tool. Pi mirrors turns; host ACP sessions restore natively at matching clean boundaries. A fresh
 * ACP session receives any prior turns as bounded embedded context, never as replayed turns. Pi-side summary inference is refused. Nothing loads this module automatically.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Readable, Writable } from "node:stream";
import { DEFAULT_MAX_MESSAGE_BYTES, PROTOCOL_VERSION, client, methods, ndJsonStream, type ContentBlock } from "@agentclientprotocol/sdk";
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
import type { ExtensionAPI, ExtensionContext, ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { AgentToolCallOutcome } from "@earendil-works/pi-agent-core";
import { startPiMcpBridge, type PiMcpBridge } from "./index.js";
import { MAX_PAGE_SOURCE_BYTES, MAX_RESULT_BYTES, ToolResultPages } from "../_shared/tool-result-pages.js";
import { admissionTail, hashProjection, type HostAgySession } from "./primary-session.js";
import { PrimaryChannel } from "./primary-resume.js";
import { AGY_COMPACTION_ENTRY, NativeCompactions } from "./primary-compaction.js";

import { AGY_CONTEXT_NOTICE, AGY_PRIMARY_PROVIDER, AGY_PRIMARY_API as PRIMARY_API, isAgyPrimaryModel, isGeminiId, AGY_PRIMARY_LEVELS } from "../_shared/agy-primary-route.js";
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
  /** Lock description held also by bwrap --sync-fd until the sandbox exits. */
  syncFd?: number;
  /** Release the private launcher state once the ACP process has stopped. */
  cleanup?(): Promise<void>;
};

export type AgyPrimaryProjection = { readonly systemPrompt: string; readonly toolNames: readonly string[] };

export type AgyPrimaryOptions = {
  combinations: readonly AgyPrimaryCombination[];
  verifyEnrollment?(): void;
  acquireSession?(piSessionId: string): HostAgySession | undefined;
  takeHandoff?(piSessionId: string): (() => Promise<boolean>) | undefined;
  onContextWindow?(id: string, size: number): void;
  /** Exact operator-scoped names; their declarations come from the current Pi request. Default: no tools. */
  tools?: readonly string[] | "active";
  /** Install Pi's final system prompt as the custom agent's instructions, not as a user message. */
  projectSystemPrompt?: boolean;
  /** Host-owned launch for one Pi session. Its guest side connects to the private bridge if present. */
  launch(piSessionId: string, bridge?: Pick<PiMcpBridge, "socketPath" | "token" | "mcpServer">, projection?: AgyPrimaryProjection, lease?: HostAgySession): AgyPrimaryLaunch | Promise<AgyPrimaryLaunch>;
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

type Occupancy = { used: number; size: number };

// Older Pi SDKs ignore the optional fork hook; keep the explicit compaction veto below.
export function agyPrimaryProviderConfig(options: AgyPrimaryOptions, runtime: AgyPrimaryRuntime): ProviderConfig & {
  providerManagedContext(sessionId: string, modelId: string): Occupancy | undefined;
  pendingToolContinuation(sessionId: string, modelId: string): string | undefined;
} {
  validateAgyPrimaryCombinations(options.combinations);
  return {
    name: "Antigravity agy (ACP primary)",
    baseUrl: "acp://agy",
    apiKey: AGY_PRIMARY_NO_PI_CREDENTIAL,
    api: AGY_PRIMARY_API,
    models: options.combinations.map(agyPrimaryModelConfig),
    providerManagedContext: (sessionId, modelId) => runtime.contextUsage(sessionId, modelId),
    pendingToolContinuation: runtime.pendingToolContinuation,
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
  const runtime = new AgyPrimaryRuntime(options, register, api.events, typeof api.appendEntry === "function");
  const flush = (ctx: ExtensionContext) => {
    const data = runtime.compactions(ctx.sessionManager.getSessionId())?.drain();
    if (data) api.appendEntry(AGY_COMPACTION_ENTRY, data);
  };
  register(options.combinations);
  api.on("model_select", ({ model }) => {
    if (!isAgyPrimaryModel(model)) return;
    // Ctrl+P can reinstall a stale scoped object, even from a different enrollment.
    // Restore the current catalog's value in either direction; never trust the snapshot.
    const current = options.combinations.find(entry => entry.id === model.id);
    if (current && current.contextWindow !== model.contextWindow) register(options.combinations);
  });
  api.on("session_before_compact", (event, ctx) => {
    if (!isAgyPrimaryModel(ctx.model)) return;
    if (event.reason === "manual") ctx.ui.notify(AGY_CONTEXT_NOTICE, "info");
    return { cancel: true };
  });
  api.on("tool_call", (event, ctx) => isAgyPrimaryModel(ctx.model) && event.toolName === "codemode"
    ? { block: true, reason: "Codemode can invoke other inference providers and is not available in an agy primary session." }
    : undefined);
  api.on("session_before_tree", (event, ctx) => isAgyPrimaryModel(ctx.model) && event.preparation.userWantsSummary ? { cancel: true } : undefined);
  // Only the active Pi session's own id may reach agy (requests built outside the agent turn can mint fresh ids).
  const admit = (_event: unknown, ctx: ExtensionContext) => {
    runtime.admitSession(ctx.sessionManager.getSessionId(), admissionTail(ctx.sessionManager));
  };
  api.on("session_start", admit);
  if (options.acquireSession) api.on("session_tree", admit);
  api.on("turn_end", (event, ctx) => {
    if (event.message.role === "assistant" && event.message.provider === AGY_PRIMARY_PROVIDER) {
      runtime.persisted(ctx.sessionManager.getSessionId(), event.messageEntryId, event.message);
      // A Pi toolUse segment is not the end of the native prompt.
      if (event.message.stopReason === "stop") flush(ctx);
    }
  });
  api.on("agent_end", (_event, ctx) => { runtime.abandonTurn(ctx.sessionManager.getSessionId()); flush(ctx); });
  api.on("session_shutdown", async (_event, ctx) => {
    try { flush(ctx); } finally { await runtime.dispose(); }
  });
  return runtime;
}

type AcpApp = ReturnType<typeof client>;
type AgentCx = Parameters<Parameters<AcpApp["connectWith"]>[1]>[0];
type SessionUpdate = Extract<Awaited<ReturnType<PrimaryChannel["nextUpdate"]>>, { kind: "session_update" }>["update"];
type Selector = { id: string; currentValue: unknown; values: string[] };
type TurnState = { compactions?: NativeCompactions; lease?: HostAgySession; pendingSync?: boolean; nativeId?: string; history: string[]; busy: boolean; occupancy?: Occupancy & { modelId: string }; poisoned?: string; session?: Promise<AcpPrimarySession>; active?: PrimaryTurn; catalog?: string; systemPrompt?: string };

export class AgyPrimaryRuntime {
  private readonly turns = new Map<string, TurnState>();
  private readonly admitted = new Map<string, string | null | undefined>();
  private readonly options: AgyPrimaryOptions;

  constructor(options: AgyPrimaryOptions, private readonly register?: (catalog: readonly AgyPrimaryCombination[]) => void,
    private readonly events?: ExtensionAPI["events"], private readonly recordCompactions = false) {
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
  admitSession(piSessionId: string, leaf?: string | null): void {
    if (typeof piSessionId === "string" && piSessionId.length > 0) this.admitted.set(piSessionId, leaf);
  }

  // turn_end supplies the ID of the persisted assistant entry. message_end runs before Pi appends it.
  persisted(piSessionId: string, leaf: string, message: AssistantMessage): void {
    const state = this.turns.get(piSessionId);
    if (!state?.lease) return;
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      state.lease.recordRefusal(leaf);
      return;
    }
    if (message.stopReason !== "stop" || !state.pendingSync) return;
    state.pendingSync = false;
    try {
      this.options.verifyEnrollment?.();
      if (state.history.at(-1) !== fingerprint(message)) throw new Error("Pi changed the completed agy reply.");
      state.lease.complete(leaf, state.history);
    } catch {
      state.poisoned = "the completed turn could not be synchronized with Pi";
      throw new Error(`agy reply was delivered but not synchronized. Check its effects; start ${state.lease.recovery}.`);
    }
  }

  compactions(piSessionId: string) { return this.turns.get(piSessionId)?.compactions; }

  contextUsage(piSessionId: string, modelId: string): Occupancy | undefined {
    const state = this.turns.get(piSessionId);
    const snapshot = state?.occupancy;
    if (state?.poisoned || snapshot?.modelId !== modelId) return;
    return { used: snapshot.used, size: snapshot.size };
  }

  /** Pi matches the pending call against its own completed tool batch before allowing queued input. */
  readonly pendingToolContinuation = (piSessionId: string, modelId: string): string | undefined => {
    const turn = this.turns.get(piSessionId)?.active;
    return turn?.modelId === modelId ? turn.waiting?.call.id : undefined;
  };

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
      try {
        if (session) await session.close(state?.lease);
      } finally { state?.lease?.close(); }
    }));
  }

  private async run(model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions | undefined, stream: AssistantMessageEventStream, output: AssistantMessage): Promise<void> {
    const initial = new PrimarySegment(stream, output);
    let state: TurnState | undefined;
    let turn: PrimaryTurn | undefined;
    let ownsTurn = false;
    let attempted = false;
    try {
      const combination = this.options.combinations.find((entry) => entry.id === model.id);
      if (!combination || !isAgyPrimaryModel(model)) throw new AgyPrimaryRefusal("model is not a verified agy primary model.");
      const piSessionId = options?.sessionId;
      if (!piSessionId) throw new AgyPrimaryRefusal("no Pi session identity; agy owns its context and runs no detached or summary requests.");
      if (!this.admitted.has(piSessionId)) throw new AgyPrimaryRefusal("the request is not bound to an active Pi session; detached or summary requests are not sent to agy.");
      state = this.turns.get(piSessionId) ?? { history: [], busy: false };
      this.turns.set(piSessionId, state);
      // Leave positive first-use evidence even when the first verification or startup fails.
      if (!state.lease) {
        const lease = this.options.acquireSession?.(piSessionId);
        try { lease?.noteFirstInput(this.admitted.get(piSessionId)); }
        catch (error) { lease?.close(); throw error; }
        state.lease = lease;
      }
      this.options.verifyEnrollment?.();
      const thought = expectedThought(combination, options?.reasoning ?? "off");
      const pair = JSON.stringify([model.id, thought]);
      const tools = getCurrentTools(context.messages);
      const names = tools.map((tool) => tool.name).sort();
      const authorized = this.options.tools === "active" ? names : [...(this.options.tools ?? [])].sort();
      const systemPrompt = this.options.projectSystemPrompt ? getCurrentSystemPrompt(context.messages) : undefined;
      if (systemPrompt !== undefined && (Buffer.byteLength(systemPrompt) > 512 * 1024 || systemPrompt.includes("\0"))) {
        throw new AgyPrimaryRefusal("Pi's system prompt exceeds the supported agent instruction format.");
      }
      if (state.poisoned) throw new AgyPrimaryRefusal(`the agy session is no longer trustworthy (${state.poisoned}); start ${state.lease?.recovery ?? "a new Pi session"}.`);
      const catalog = JSON.stringify([...tools].sort((a, b) => a.name.localeCompare(b.name)));
      if (JSON.stringify(names) !== JSON.stringify(authorized) || new Set(names).size !== names.length) {
        if (authorized.length === 0) throw new AgyPrimaryRefusal(`this candidate relays no Pi tools to agy, and the request declares ${tools.length}.`);
        throw new AgyPrimaryRefusal("the active Pi tool catalog does not match this session's authorized catalog.");
      }
      const verifyProjection = () => {
        if (state!.catalog !== undefined && state!.catalog !== catalog) throw new AgyPrimaryRefusal("the active Pi tool catalog does not match this session's authorized catalog.");
        if (state!.systemPrompt !== undefined && state!.systemPrompt !== systemPrompt) {
          throw new AgyPrimaryRefusal(`Pi's system prompt changed. Start ${state!.lease?.recovery ?? "a new agy session"} so it can use the new instructions.`);
        }
      };
      if (state.active?.waiting) {
        verifyProjection();
        state.active.resume(initial, pair, context.messages, options?.signal,
          this.events && names.includes("read_many") ? { events: this.events, piSessionId, modelId: model.id } : undefined);
        return; // The existing ACP prompt owns this segment now.
      }
      if (state.busy) throw new AgyPrimaryRefusal("another agy turn is already running for this session.");
      state.busy = true;
      ownsTurn = true;
      const next = nextTurn(context.messages);
      const history = [...next.prefix, next.user];
      const selection = { model: model.id, thought: thought ?? null, systemHash: hashProjection(systemPrompt ?? ""), toolsHash: hashProjection(catalog) };
      const leaf = state.lease?.leaf;
      const approve = this.options.takeHandoff?.(piSessionId);
      const plan = state.lease?.match(selection, [...next.prior, next.last], history);
      const resumeId = plan?.resumeId;
      // Unleased workers can also receive context immediately before a trigger.
      // Reuse only a live exact prefix followed solely by new user input. Never
      // infer delivery across failures, filtered messages or a different branch.
      let synchronized = plan ? history.slice(0, plan.boundary) : next.prefix;
      let texts = plan?.texts ?? [next.text];
      if (!state.lease && state.session && state.history.length && next.prefix.length > state.history.length) {
        const prefix = next.prefix.slice(0, state.history.length);
        const count = history.length - prefix.length;
        const boundary = context.messages.at(-count - 1);
        const inputs = context.messages.slice(-count);
        if (boundary?.role === "assistant" && boundary.stopReason === "stop" && boundary.provider === model.provider &&
            boundary.model === model.id && fingerprint(boundary) === state.history.at(-1) && sameHistory(state.history, prefix) &&
            inputs.every(input => input.role === "user")) {
          synchronized = prefix;
          texts = inputs.map(input => textOnly(input.content, "queued agy input must be text"));
        }
      }
      const reuse = state.session !== undefined && sameHistory(state.history, synchronized) &&
        (!state.lease || (!!plan && state.nativeId === resumeId));
      if (reuse) verifyProjection();
      if (!reuse || state.occupancy?.modelId !== model.id) state.occupancy = undefined;
      // One native request, one text block per known-undelivered input, in Pi order.
      const prompt: ContentBlock[] = texts.map(text => ({ type: "text", text }));
      if (state.lease && !plan) state.lease.checkHandoffInput(this.admitted.get(piSessionId), next.text);
      if (!reuse && !plan && next.prior.length) {
        if (state.lease) assertSettledHandoff(next.prior);
        prompt.push(embedPiHistory(next.prior));
      }
      turn = new PrimaryTurn(initial, history, pair, thought, options?.signal);
      state.active = turn;
      const { signal } = turn;
      if (state.lease && !plan && !state.lease.switchConfirmed) {
        if (!approve || !await untilAborted(approve(), signal, "agy handoff cancelled.")) {
          const target = state.lease.isWorker ? "a new worker" : "a new Pi session or explicitly fork for handoff";
          throw new AgyPrimaryRefusal(`Cannot prove agy continuity. Check the previous turn and choose ${target}. No prompt sent.`);
        }
      }
      if (options?.onPayload) {
        const payload = { prompt: structuredClone(prompt) };
        const replaced = await options.onPayload(payload, model);
        if (replaced !== undefined && replaced !== payload) throw new AgyPrimaryRefusal("a provider-request hook replaced the agy prompt payload.");
      }
      if (leaf !== state.lease?.leaf) throw new AgyPrimaryRefusal("Pi branch changed before agy startup.");
      if (!reuse && state.session) {
        // A branch edit or turns from another provider are not appended to stale vendor context.
        const previous = state.session;
        await (await untilAborted(previous.catch(() => undefined), signal, "the turn was aborted before agy was ready."))?.close(state.lease);
        state.session = undefined;
        state.nativeId = undefined;
        state.history = [];
        state.catalog = undefined;
        state.systemPrompt = undefined;
      }
      if (signal.aborted) throw new AgyPrimaryRefusal("the turn was aborted before agy was ready.");
      let starting = state.session;
      if (!starting) {
        const owner = state;
        const projection = systemPrompt === undefined ? undefined : { systemPrompt, toolNames: names };
        const launched = this.startSession(owner, piSessionId, tools, projection, resumeId);
        owner.session = launched;
        launched.then(() => {
          owner.catalog = catalog;
          owner.systemPrompt = systemPrompt;
          if (plan) {
            owner.nativeId = resumeId;
            owner.history = synchronized;
          }
        }, () => { if (owner.session === launched) owner.session = undefined; });
        starting = launched;
      }
      const session = await untilAborted(starting, signal, "the turn was aborted before agy was ready.");
      await session.confirm(combination.acpModel, thought, signal, !!state.lease && reuse);
      this.options.verifyEnrollment?.();
      if (this.turns.get(piSessionId) !== state || signal.aborted) throw new AgyPrimaryRefusal("Pi session changed before dispatch.");
      if (state.lease) {
        if (leaf !== state.lease.leaf) throw new AgyPrimaryRefusal("Pi branch changed during agy startup.");
        state.lease.verify();
        session.checkReady(prompt, signal);
      }
      initial.start(thought);
      let delivered = false;
      let stopReason: string;
      let occupancy: Occupancy | undefined;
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
              occupancy = { used: update.used, size: update.size };
              return;
          }
        }, () => { delivered = true; }, () => {
          attempted = true;
          state!.lease?.begin(session.id, selection);
          state!.nativeId = session.id;
        });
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
        state.occupancy = undefined;
        if (occupancy && !signal.aborted && this.turns.get(piSessionId) === state && this.options.combinations.includes(combination)) {
          try {
            this.options.verifyEnrollment?.();
            state.occupancy = { ...occupancy, modelId: model.id };
            // Display current occupancy each turn; only the first sample can update the catalog.
            if (session.samplingWindow) {
              const updated = withObservedWindow(combination, occupancy.size);
              const catalog = this.options.combinations.map(entry => entry === combination ? updated : entry);
              if (!combination.windowObservedAt || combination.contextWindow !== occupancy.size) this.register?.(catalog);
              this.options.combinations = catalog;
              this.options.onContextWindow?.(combination.id, occupancy.size);
            }
          } catch { /* Observation is advisory. The next turn still requires fresh admission. */ }
        }
        segment.done("stop");
        state.history = [...turn.history, fingerprint(segment.output)];
        state.pendingSync = !!state.lease;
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
      const failed = turn ? turn.segment : initial;
      failed?.error(options?.signal?.aborted ? "aborted" : "error", message);
      if (!attempted && failed === initial && state?.lease && !state.poisoned && (ownsTurn || !state.busy)) {
        state.lease.expectRefusal(output);
      }
    } finally {
      if (ownsTurn && state) {
        turn?.dispose();
        state.active = undefined;
        state.busy = false;
      }
    }
  }

  private async startSession(state: TurnState, piSessionId: string, tools: Tool[], projection: AgyPrimaryProjection | undefined, resumeId?: string): Promise<AcpPrimarySession> {
    const timeout = this.options.startupTimeoutMs ?? 60_000;
    const bridge = tools.length ? await startPiMcpBridge({ getActiveTools: () => tools.map(t => t.name) }, {
      tools,
      async executeTool(name, args) {
        if (!state.active) throw new AgyPrimaryRefusal("no active Pi turn for this tool call.");
        return state.active.requestTool(name, args);
      }
    }, undefined, undefined, "agy-pi-tools") : undefined;
    try {
      const launch = await this.options.launch(piSessionId, bridge, projection, state.lease);
      try {
        state.lease?.opening(resumeId);
        if (this.recordCompactions) state.compactions ??= new NativeCompactions();
        const session = await AcpPrimarySession.start(launch, timeout, this.options.cancelGraceMs ?? 5_000,
          bridge, tools.map(t => t.name), resumeId, state.lease, state.compactions);
        state.lease?.attached(session.id);
        return session;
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
  readonly modelId: string;
  private readonly controller = new AbortController();
  readonly signal: AbortSignal;
  private pages?: ToolResultPages;
  waiting?: { call: ToolCall; settle: (message: ToolResultMessage) => void };
  segment: PrimarySegment | undefined;
  constructor(segment: PrimarySegment, readonly history: string[], private readonly pair: string, private readonly thought: string | undefined, private readonly sourceSignal?: AbortSignal) {
    this.modelId = segment.output.model;
    this.segment = segment;
    this.signal = sourceSignal ? AbortSignal.any([this.controller.signal, sourceSignal]) : this.controller.signal;
  }
  abort(): void { this.controller.abort(); }
  dispose(): void { this.abort(); this.waiting = undefined; }

  async requestTool(name: string, args: unknown): Promise<AgentToolCallOutcome> {
    if (this.signal.aborted || !this.segment || this.waiting) throw new AgyPrimaryRefusal("there is already a Pi tool continuation or the turn is closed.");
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

  resume(segment: PrimarySegment, pair: string, messages: readonly Message[], signal: AbortSignal | undefined,
    reader?: { events: ExtensionAPI["events"]; piSessionId: string; modelId: string }): void {
    const pending = this.waiting;
    const observed = transcriptMessages(messages);
    const result = observed.at(-1);
    if (this.signal.aborted || signal !== this.sourceSignal || pair !== this.pair || !pending ||
        result?.role !== "toolResult" || result.toolCallId !== pending.call.id || result.toolName !== pending.call.name ||
        !sameHistory(this.history, observed.slice(0, -1).map(fingerprint))) {
      throw new AgyPrimaryRefusal("the Pi tool result does not match the outstanding agy continuation.");
    }
    const content = boundedResultContent(result);
    const bytes = Buffer.byteLength(content);
    // Keep history append-only: signed cursors address immutable fingerprint suffixes.
    // Record the full Pi result, never its transport projection. A page read is
    // another independently authorized Pi call, not a retry of this call.
    this.history.push(fingerprint(result));
    let reply = result;
    if (bytes > MAX_RESULT_BYTES) {
      if (reader) this.pages ??= new ToolResultPages(reader.events, reader.piSessionId, reader.modelId, this.signal, this.history, () => this.waiting?.call);
      const page = this.pages?.first(content, result.isError);
      if (!page) throw new AgyPrimaryRefusal("Pi tool results for this session must be bounded text. Larger results require the active native read_many page reader.");
      reply = { ...result, content: [{ type: "text", text: page.text }] };
    }
    this.waiting = undefined;
    this.segment = segment;
    segment.start(this.thought);
    pending.settle(reply);
  }
}

// Only final, ordinary text crosses this boundary. Reject grossly oversized
// or malformed values before building a serialized copy of the whole result.
function boundedResultContent(result: ToolResultMessage): string {
  const unsupported = "Pi tool results for this session must be bounded text.";
  const limit = `Pi tool result exceeds the ${MAX_PAGE_SOURCE_BYTES}-byte paging source limit.`;
  if (!Array.isArray(result.content) || typeof result.isError !== "boolean") throw new AgyPrimaryRefusal(unsupported);
  let remaining = MAX_PAGE_SOURCE_BYTES;
  for (const block of result.content) {
    if (block?.type !== "text" || typeof block.text !== "string" || Object.keys(block).some(key => key !== "type" && key !== "text")) {
      throw new AgyPrimaryRefusal(unsupported);
    }
    remaining -= Buffer.byteLength(block.text) + 25; // minimum object overhead, before JSON escaping
    if (remaining < 0) throw new AgyPrimaryRefusal(limit);
  }
  const serialized = JSON.stringify(result.content);
  if (Buffer.byteLength(serialized) > MAX_PAGE_SOURCE_BYTES) throw new AgyPrimaryRefusal(limit);
  return serialized;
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
  return { text, last, user: fingerprint(last), prior, prefix: prior.map(fingerprint) };
}

function textOnly(content: string | readonly { type: string; text?: string }[], refusal: string): string {
  if (typeof content === "string") return content;
  return content.map((block) => {
    if (block.type !== "text" || typeof block.text !== "string") throw new AgyPrimaryRefusal(refusal);
    return block.text;
  }).join("\n");
}

/** Never infer a missing tool outcome, or transfer a partially dispatched group as settled history. */
function assertSettledHandoff(prior: readonly Message[]) {
  const pending = new Map<string, string>();
  const seen = new Set<string>();
  const refused = () => new AgyPrimaryRefusal("A tool outcome in this Pi branch is ambiguous. Check its effects before handoff.");
  for (const message of prior) {
    if (message.role === "toolResult") {
      if (pending.get(message.toolCallId) !== message.toolName) throw refused();
      pending.delete(message.toolCallId);
    } else {
      if (pending.size) throw refused();
      if (message.role === "assistant") for (const block of message.content) {
        if (block.type !== "toolCall") continue;
        if (seen.has(block.id)) throw refused();
        seen.add(block.id);
        pending.set(block.id, block.name);
      }
    }
  }
  if (pending.size) throw refused();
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

/** Attribute content at the child's stdout read, *before* SDK message dispatch. The SDK
 * consumes one JSON-RPC message per task; an ordinary web transform can run a turn late.
 * Keep the SDK codec for protocol handling, including malformed input and size limits. */
export function primaryInput(stdout: Readable, gate: { window?: { id: unknown } }) {
  let lineWindow: typeof gate.window;
  let fragments: Buffer[] = [];
  let size = 0;
  let terminal = false;
  // The Node pipe may report error, EOF and close in succession. Only the first
  // terminal event (including SDK cancellation) owns the web stream transition.
  function stop() {
    if (terminal) return false;
    terminal = true;
    fragments = [];
    size = 0;
    return true;
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      function fail(error: unknown) {
        if (!stop()) return;
        controller.error(error);
        stdout.destroy();
      }
      function finish() {
        const line = fragments.length === 1 ? fragments[0]! : Buffer.concat(fragments, size);
        fragments = [];
        size = 0;
        let frame: unknown;
        try { frame = JSON.parse(line.toString("utf8").trim()); } catch { /* leave invalid frames to the SDK */ }
        if (isRecord(frame)) {
          if (!("method" in frame) && gate.window && frame.id === gate.window.id) gate.window = undefined;
          if (frame.method === methods.client.session.update && !("id" in frame) && isRecord(frame.params?.update)) {
            const kind = frame.params.update.sessionUpdate;
            const content = ["user_message_chunk", "agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"];
            // A frame beginning outside this request cannot belong to its reply, even
            // when the newline is delivered later. Resume replay still goes to the refusal gate.
            if (content.includes(kind)) {
              if (!gate.window) return;
              if (lineWindow !== gate.window) {
                // Partial content spanning two request windows has no reliable owner.
                throw new Error("Ambiguous agy content across requests.");
              }
            }
          }
        }
        controller.enqueue(line);
      }
      stdout.on("error", fail);
      stdout.once("close", () => fail(new Error("agy ACP stdout closed before EOF.")));
      stdout.once("end", () => {
        if (terminal) return;
        try {
          if (size) finish();
        } catch (error) { fail(error); return; }
        if (stop()) controller.close();
      });
      stdout.on("data", (chunk: Buffer) => {
        if (terminal) return;
        try {
          for (let offset = 0; offset < chunk.length;) {
            if (!size) lineWindow = gate.window;
            const lf = chunk.indexOf(10, offset);
            const end = lf < 0 ? chunk.length : lf + 1;
            size += end - offset;
            if (size > DEFAULT_MAX_MESSAGE_BYTES + 2) throw new Error("Oversized agy ACP frame.");
            fragments.push(chunk.subarray(offset, end));
            if (lf !== -1) finish();
            offset = end;
          }
          // Classify this entire OS read synchronously, then apply byte backpressure
          // before receiving another. Partial lines keep the existing SDK byte limit.
          if ((controller.desiredSize ?? 0) <= 0) stdout.pause();
        } catch (error) { fail(error); }
      });
    },
    pull() { if (!terminal) stdout.resume(); },
    cancel() { if (stop()) stdout.destroy(); }
  }, { highWaterMark: stdout.readableHighWaterMark, size: bytes => bytes.byteLength });
}

function primaryWire(stdin: Writable, stdout: Readable) {
  const gate: { window?: { id: unknown } } = {};
  const input = primaryInput(stdout, gate);
  const stream = ndJsonStream(Writable.toWeb(stdin) as WritableStream<Uint8Array>, input);
  const writer = stream.writable.getWriter();
  stream.writable = new WritableStream({
    write(message) {
      if ("method" in message && "id" in message &&
          (message.method === methods.agent.session.prompt || message.method === methods.agent.session.resume)) {
        gate.window = { id: message.id };
      }
      return writer.write(message);
    },
    close: () => writer.close(),
    abort: error => writer.abort(error)
  });
  return stream;
}

/** SDK v1 strips extension fields on notifications but returns raw replies. Bind
 * the same ordered authority fields on both sides. Required display names must
 * be strings, but their contents, descriptions and opaque metadata are not authority.
 * Do not use selectors() here: it flattens groups and skips invalid entries. */
function configAuthority(options: unknown): unknown[] | undefined {
  if (!Array.isArray(options)) return;
  const result: unknown[] = [];
  for (const option of options) {
    if (!isRecord(option) || typeof option.id !== "string" || typeof option.name !== "string" ||
        (option.category != null && typeof option.category !== "string")) return;
    const { id, type, category, currentValue } = option;
    if (type === "boolean" && typeof currentValue === "boolean") {
      result.push({ id, type, category, currentValue });
      continue;
    }
    if (type !== "select" || typeof currentValue !== "string" || !Array.isArray(option.options)) return;
    const choices: unknown[] = [];
    let grouped: boolean | undefined;
    for (const entry of option.options) {
      if (!isRecord(entry) || typeof entry.name !== "string") return;
      const group = "group" in entry || "options" in entry;
      if (grouped !== undefined && grouped !== group) return;
      grouped = group;
      if (!group) {
        if (typeof entry.value !== "string") return;
        choices.push(entry.value);
        continue;
      }
      if (typeof entry.group !== "string" || !Array.isArray(entry.options) || "value" in entry) return;
      const values: string[] = [];
      for (const item of entry.options) {
        if (!isRecord(item) || typeof item.name !== "string" || typeof item.value !== "string") return;
        values.push(item.value);
      }
      choices.push({ group: entry.group, values });
    }
    result.push({ id, type, category, currentValue, choices });
  }
  return result;
}

/** One in-flight resume or setter, never a queue. A provisional SDK-typed projection
 * is only a constraint on the later response, not a source of configuration. */
class ConfigBoundary {
  private vetoed = false;
  entries?: number;
  private provisional?: unknown[];

  constructor(private readonly recovery: string) {}

  get invalid() { return this.vetoed; }

  veto() {
    this.vetoed = true;
    this.provisional = undefined;
  }

  observe(options: unknown[], proposed: boolean) {
    if (this.invalid || (!proposed && !this.provisional)) return;
    const observed = configAuthority(options);
    if (!observed || (this.provisional && !isDeepStrictEqual(this.provisional, observed))) this.veto();
    else this.provisional = observed;
  }

  reply(options: unknown) {
    if (this.provisional && !isDeepStrictEqual(this.provisional, configAuthority(options))) this.veto();
    this.check();
    this.provisional = undefined;
  }

  check() {
    if (this.invalid || this.entries !== undefined) {
      this.veto();
      throw new AgyPrimaryRefusal(`unexpected agy selector update before prompt; no prompt sent. Check prior effects and start ${this.recovery}.`);
    }
  }
}

class AcpPrimarySession {
  private configOptions: unknown;
  private confirmed: { model: string; thought: string | undefined } | undefined;
  private configDuringConfirm = false;
  private setting?: { category: "model" | "thought_level"; id: string; value: string };
  private exited = false;
  // Usage notifications have no prompt ID. Keep durable size sampling limited to the
  // first confirmed prompt per model, even though each turn can update the display.
  private readonly sampledModels = new Set<string>();
  samplingWindow = false;
  private acceptingUsage = false;
  private termination?: Promise<void>;
  /** Set when agy did not stop within the cancellation grace; the session must be reaped and never reused. */
  unresponsive = false;

  private constructor(
    private readonly child: ChildProcess,
    private readonly agent: AgentCx,
    private readonly session: PrimaryChannel,
    private readonly config: ConfigBoundary,
    private readonly release: () => void,
    private readonly cancelGraceMs: number,
    readonly embeddedContext: boolean,
    private readonly canClose: boolean,
    private readonly bridge?: PiMcpBridge,
    private readonly cleanup?: () => Promise<void>
  ) {
    this.configOptions = session.newSessionResponse.configOptions;
    child.once("exit", () => { this.exited = true; });
  }

  get id() { return this.session.sessionId; }

  static async start(launch: AgyPrimaryLaunch, startupTimeoutMs: number, cancelGraceMs: number, bridge?: PiMcpBridge, names: string[] = [], resumeId?: string, lease?: HostAgySession, compactions?: NativeCompactions): Promise<AcpPrimarySession> {
    const child = spawn(launch.command, [...launch.args], {
      // Keep the host bwrap monitor out of the terminal's foreground process group. It remains
      // owned/reaped by Pi, with --die-with-parent. This does not immunize it from cgroup kills.
      cwd: launch.cwd, env: launch.env, shell: false, detached: launch.syncFd !== undefined,
      stdio: ["pipe", "pipe", "pipe", launch.setup === undefined ? "ignore" : "pipe", launch.syncFd ?? "ignore"], windowsHide: true
    });
    if (launch.setup !== undefined) {
      const setup = child.stdio[3] as Writable;
      // A failed setup read closes ACP and is handled by the existing startup failure path.
      setup.on("error", () => setup.destroy());
      setup.end(launch.setup);
    }
    child.stderr?.resume();
    if (!child.stdin || !child.stdout) throw new AgyPrimaryRefusal("agy did not expose stdio pipes.");
    const stream = primaryWire(child.stdin, child.stdout);
    // Keep the existing optional usage validation before SDK dispatch. This lazy
    // transform is NOT a wire-arrival timestamp or an identifier for content.
    // Only one client request can be outstanding here; its reply ends the prompt window.
    let owner: AcpPrimarySession | undefined;
    let channel: PrimaryChannel | undefined;
    const config = new ConfigBoundary(lease?.recovery ?? "a separate Pi session");
    stream.readable = stream.readable.pipeThrough(new TransformStream({
      transform(message, controller) {
        if (!("method" in message)) {
          if (owner) owner.acceptingUsage = false;
        } else if (message.method === "session/update" && !("id" in message) && isRecord(message.params) && isRecord(message.params.update)) {
          if (message.params.update.sessionUpdate === "usage_update") {
            const { size, used } = message.params.update;
            if (!owner?.acceptingUsage || message.params.sessionId !== owner.session.sessionId ||
                !validWindow(size) || !Number.isSafeInteger(used) || used < 0 || used > size) return;
          }
          if (message.params.update.sessionUpdate === "config_option_update" && channel && message.params.sessionId === channel.sessionId) {
            if (owner && !owner.confirmed) owner.configDuringConfirm = true; // Diagnostic only.
            // A dropped entry must not make an ambiguous snapshot look like an exact echo.
            // No raw payload is saved; this count can only disqualify a notification.
            const options = message.params.update.configOptions;
            // The SDK can also skip malformed children *inside* a group. Reject
            // malformed pre-reply shapes even if the top-level count survives.
            if (config.entries !== undefined || ((!owner || owner.setting) && !configAuthority(options))) config.veto();
            config.entries = Array.isArray(options) ? options.length : -1;
          }
        }
        controller.enqueue(message);
      }
    }, undefined, { highWaterMark: 0 })); // No read-ahead between the frame count and SDK dispatch.
    const app = client({ name: "pi-agy-primary" });
    // SDK 2.12 dispatches one message per task, in order. This handler must stay
    // synchronous: an earlier notification takes effect before a setter resolves,
    // and its await continuation runs before a later notification is dispatched.
    app.onNotification(methods.client.session.update, ({ params }) => {
      if (!channel || params.sessionId !== channel.sessionId) return;
      if (params.update.sessionUpdate === "config_option_update") {
        const options = params.update.configOptions;
        if (config.entries !== options.length || new Set(options.map(option => option.id)).size !== options.length) config.veto();
        config.entries = undefined;
        if (!channel.inPrompt) {
          // Only resume has a known session ID before the open reply. Leave all
          // content/history notifications on the channel's replay refusal path.
          if (!validIdleSelectors(options)) config.veto();
          else if (!owner) config.observe(options, true);
          else owner.observeIdleConfig(options);
          return;
        }
      }
      channel.notify(params);
      compactions?.observe(params);
    });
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
          const initialized = await agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: compactions ? { session: { compaction: {} } } : {}, clientInfo: { name: "pi-agy-primary", version: "0.1.0" } }, { cancellationSignal: startup, stopWaitingOnCancel: true });
          if (initialized.protocolVersion !== PROTOCOL_VERSION) throw new AgyPrimaryRefusal(`agy selected unsupported ACP protocol ${initialized.protocolVersion}.`);
          const cwd = launch.sessionCwd ?? launch.cwd;
          const canClose = !!initialized.agentCapabilities?.sessionCapabilities?.close;
          if (lease && !canClose) throw new AgyPrimaryRefusal("agy did not advertise session/close. No durable prompt sent.");
          if (resumeId) {
            if (!initialized.agentCapabilities?.sessionCapabilities?.resume) {
              throw new AgyPrimaryRefusal(`Native agy resume is unavailable. Check prior effects and use ${lease?.recovery ?? "a separate Pi session"}; no prompt sent.`);
            }
            channel = new PrimaryChannel(resumeId);
            await channel.attach(agent, cwd, startup, lease?.recovery);
            config.reply(channel.newSessionResponse.configOptions);
          } else {
            channel = await PrimaryChannel.create(agent, cwd, startup);
          }
          owner = new AcpPrimarySession(child, agent, channel, config, release, cancelGraceMs,
            initialized.agentCapabilities?.promptCapabilities?.embeddedContext === true, canClose, bridge, launch.cleanup);
          if (bridge) await bridge.waitForDiscovery(names, startup);
          child.off("exit", exitBeforeReady);
          resolve(owner);
          await held;
          channel.dispose();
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
      if (model.currentValue !== id) await this.set("model", model.id, id, signal);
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
  async confirm(model: string, thought: string | undefined, signal: AbortSignal | undefined, reusedHostChannel: boolean): Promise<void> {
    if (this.exited) throw new AgyPrimaryRefusal("agy is no longer running.");
    this.config.check();
    this.confirmed = undefined;
    this.configDuringConfirm = false;
    // The agent can finish its last write in a separate OS read, after Pi has already
    // prepared another turn. Re-confirm an unchanged selector on a reused channel too:
    // the config response is ordered after those earlier bytes, unlike a timer or a
    // lazy SDK read. Never infer or retry when that acknowledgement is missing.
    let needsFence = reusedHostChannel;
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
    if (current.currentValue !== model || (needsFence && thought === undefined)) {
      await this.set("model", current.id, model, signal);
      needsFence = false;
      current = offered("model", model, "after-set");
      if (current.currentValue !== model) throw new AgyPrimaryRefusal(`agy did not confirm the verified model ${model}; refusing to prompt.`);
    }
    if (thought === undefined) {
      if (selectors(this.configOptions, "thought_level").length > 0) throw new AgyPrimaryRefusal("agy advertises a thought level for a combination verified without one; refusing an unverified level.");
    } else {
      let level = offered("thought_level", thought, "before");
      if (level.currentValue !== thought || needsFence) {
        await this.set("thought_level", level.id, thought, signal);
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
    const previous = this.configOptions;
    this.configOptions = options;
    const confirmed = this.confirmed;
    if (!confirmed) throw new AgyPrimaryRefusal("agy changed its configuration before it was confirmed.");
    // ACP updates are full snapshots. Use prior IDs only to diagnose absent categories,
    // never to fill in missing selectors. Only fixed labels may enter the transcript.
    function status(category: "model" | "thought_level", expected: string | undefined) {
      const found = selectors(options, category);
      if (expected === undefined) return found.length ? "unexpected" : "match";
      if (!found.length) {
        const id = selectors(previous, category)[0]?.id;
        return id !== undefined && Array.isArray(options) && options.some(option => isRecord(option) &&
          option.type === "select" && option.id === id && option.category == null) ? "prior-id-uncategorized" : "missing";
      }
      if (found.length !== 1) return "multiple";
      const offered = found[0]!.values.includes(expected);
      if (found[0]!.currentValue !== expected) return offered ? "current-mismatch" : "current-mismatch+not-offered";
      return offered ? "match" : "not-offered";
    }
    const model = status("model", confirmed.model);
    const thought = status("thought_level", confirmed.thought);
    if (model !== "match" || thought !== "match") {
      // These are SDK-decoded selectors: notification validation may have discarded raw entries.
      const channel = this.session.kind;
      throw new AgyPrimaryRefusal("agy changed the confirmed model or thought level during the turn. " +
        `model=${model}; thought_level=${thought}; channel=${channel}; config-seen-during-confirm=${this.configDuringConfirm ? "yes" : "no"}.`);
    }
  }

  /** All known local refusals must precede the durable dirty marker. */
  checkReady(prompt: ContentBlock[], signal: AbortSignal | undefined) {
    if (this.exited || signal?.aborted) throw new AgyPrimaryRefusal("agy is not ready; no prompt sent.");
    this.session.checkReady();
    this.config.check();
    if (!this.confirmed) throw new AgyPrimaryRefusal("model and thought level were not confirmed before the prompt.");
    if (!this.embeddedContext && prompt.some(block => block.type === "resource")) {
      throw new AgyPrimaryRefusal("agy did not advertise embedded context; prior Pi history was not sent.");
    }
    return this.confirmed.model;
  }

  /** One pending read at a time. Abort or refused content triggers cancel and bounded drain, never replay. */
  async prompt(prompt: ContentBlock[], signal: AbortSignal | undefined, onUpdate: (update: SessionUpdate) => void,
    onSent: () => void, beforeSend: () => void): Promise<string> {
    const confirmedModel = this.checkReady(prompt, signal);
    type Message = Awaited<ReturnType<PrimaryChannel["nextUpdate"]>>;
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
    // Final synchronous gate. No await between checking the channel, publishing dirty
    // and calling the SDK. Once that call is attempted, a send fault stays ambiguous.
    beforeSend();
    const permission = this.bridge?.permission;
    permission?.beginTurn(sessionId);
    const onAbort = (): void => { permission?.finishTurn(); wakeOnAbort({ kind: "abort" }); };
    signal?.addEventListener("abort", onAbort, { once: true });
    this.samplingWindow = !this.sampledModels.has(confirmedModel);
    this.acceptingUsage = true;
    this.sampledModels.add(confirmedModel);
    let pending: Promise<Wake> | undefined;
    let refusal: unknown;
    try {
      // The SDK's promise means a possible dispatch, not acknowledgement or proof of delivery.
      const promptResult = this.session.prompt(prompt);
      onSent();
      const failed = promptResult.then(() => new Promise<Wake>(() => {}), (error: unknown): Wake => ({ kind: "failed", error }));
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
          if (this.config.invalid || this.config.entries !== undefined) throw new AgyPrimaryRefusal("invalid agy configuration notification during the turn.");
          // After a cancel, later updates were drained: whatever agy reports, Pi did not get the whole turn.
          return cancelSent ? "cancelled" : message.stopReason;
        }
        if (refusal !== undefined || cancelSent) continue;
        try {
          onUpdate(message.update);
          if (this.config.invalid) throw new AgyPrimaryRefusal("invalid agy configuration notification during the turn.");
        } catch (error) {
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

  async close(lease?: HostAgySession): Promise<void> {
    let acknowledged = false;
    if (this.canClose && !this.exited) {
      try {
        await this.agent.request(methods.agent.session.close, { sessionId: this.session.sessionId },
          { cancellationSignal: AbortSignal.timeout(lease ? 10_000 : 2_000), stopWaitingOnCancel: true });
        acknowledged = true;
      } catch { /* ordinary teardown must still run */ }
    }
    // Require both an acknowledged close and an observed clean process exit before
    // reopening a durable thread. Neither alone is a vendor durability receipt.
    if (lease?.needsDetach && acknowledged && !this.exited) {
      const exited = new Promise<void>(resolve => this.child.once("exit", () => resolve()));
      this.child.stdin?.end();
      await Promise.race([exited, new Promise<void>(resolve => setTimeout(resolve, 30_000).unref())]);
    }
    const cleanExit = acknowledged && this.exited && this.child.exitCode === 0;
    await this.terminate();
    if (lease?.needsDetach) {
      if (!cleanExit) throw new AgyPrimaryRefusal(`No clean native shutdown observed; inspect the prior turn and start ${lease.recovery}.`);
      lease.detached(this.id);
    }
  }

  // Only an actual, requested model change can replace the whole thought
  // selector. validIdleSelectors already checked the new selector if present;
  // its presence, ID and choices must still agree with the authoritative reply.
  private observeIdleConfig(options: unknown[]) {
    let proposed = false;
    for (const category of ["model", "thought_level"] as const) {
      if (category === "thought_level" && proposed) break; // model changed above
      const before = selectors(this.configOptions, category);
      const seen = selectors(options, category);
      if (category === "thought_level" && !before.length && !seen.length) continue;
      const old = before[0], next = seen[0];
      if (before.length !== 1 || !old || !next || old.id !== next.id) {
        this.config.veto();
        return;
      }
      if (next.values.length !== old.values.length || next.values.some((value, i) => value !== old.values[i])) this.config.veto();
      if (next.currentValue !== old.currentValue) {
        if (this.setting?.category !== category || this.setting.id !== next.id || this.setting.value !== next.currentValue) this.config.veto();
        else proposed = true;
      }
    }
    this.config.observe(options, proposed);
  }

  private async set(category: "model" | "thought_level", configId: string, value: string, signal: AbortSignal | undefined): Promise<void> {
    this.config.check();
    this.setting = { category, id: configId, value };
    try {
      const response = await this.agent.request(methods.agent.session.setConfigOption, { sessionId: this.session.sessionId, configId, value }, { ...(signal ? { cancellationSignal: signal, stopWaitingOnCancel: true } : {}) });
      const options = (response as { configOptions?: unknown })?.configOptions;
      this.config.reply(options);
      if (!Array.isArray(options)) throw new AgyPrimaryRefusal(`agy returned no configuration after setting ${configId}.`);
      this.configOptions = options;
    } catch (error) {
      this.config.veto(); // Never trust the pre-request snapshot after a failed setter.
      throw error;
    } finally { this.setting = undefined; }
  }
}

function validIdleSelectors(options: unknown[]) {
  for (const category of ["model", "thought_level"] as const) {
    const tagged = options.filter(option => isRecord(option) && option.category === category);
    if (category === "thought_level" && !tagged.length) continue;
    const selected = selectors(tagged, category)[0];
    if (tagged.length !== 1 || !selected || typeof selected.currentValue !== "string" ||
        !selected.values.includes(selected.currentValue) || new Set(selected.values).size !== selected.values.length) return false;
  }
  return true;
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

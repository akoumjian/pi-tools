import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import net, { type Server, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  PROTOCOL_VERSION,
  client,
  methods,
  ndJsonStream,
  type McpServer
} from "@agentclientprotocol/sdk";
import type { AgentTool, AgentToolCallOutcome } from "@earendil-works/pi-agent-core";
import {
  defineTool,
  type AgentToolResult,
  type ExtensionAPI,
  type ExtensionToolContext,
  type ToolDefinition
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { asyncJobProcessStartToken, asyncJobTokenProcessIds } from "../_shared/async-job-process.js";
import { beginAcpDelegateActivity } from "../_shared/acp-delegate-activity.js";
import {
  runWithAsyncCompletionOrigin,
  type AsyncCompletionOrigin,
  type RoutedAsyncCompletionClaim,
  type RoutedAsyncCompletionRequest
} from "../_shared/async-completion-route.js";
import { createPiToolPermission } from "./pi-tool-permission.js";
import { confirmExactModel, prepareIsolatedAgyLaunch, type IsolatedAgyLaunch, type IsolatedAgyLaunchConfig } from "./isolated-agy.js";

const MAX_BRIDGE_LINE_BYTES = 1_048_576;
const MAX_STDERR_CHARS = 65_536;
const MAX_RESPONSE_CHARS = 50_000;
const MAX_ASYNC_COMPLETION_PAYLOAD_CHARS = 12_000;
const MAX_ASYNC_COMPLETION_PROMPT_CHARS = 48_000;
const POST_INITIAL_COMPLETION_BUDGET_MS = 30_000;
const DEFAULT_TIMEOUT_MINUTES = 15;
const BRIDGE_DRAIN_TIMEOUT_MS = 2_000;
const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"] as const;
const MCP_FALLBACK_PROTOCOL_VERSION = "2025-03-26";
const FORBIDDEN_AGENT_ARGS = new Set(["--dangerously-skip-permissions", "--approval-mode=yolo"]);

const AcpDelegateParams = Type.Object({
  prompt: Type.String({ minLength: 1, maxLength: 100_000, description: "Self-contained task for the configured ACP coding agent." }),
  timeoutMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 60, description: "Hard deadline for this delegated turn. Defaults to 15 minutes." }))
}, { additionalProperties: false });

type AcpDelegateInput = Static<typeof AcpDelegateParams>;
export type AcpAgentProcessConfig = {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  // Only set by a host for a qualified agent that uses the agy MCP name format.
  permissionPolicy?: "agy-pi-tools";
  // Private, host-only opt-in: stock agy as a stripped custom agent in a Linux namespace (see isolated-agy.ts).
  isolatedAgy?: IsolatedAgyLaunchConfig;
  // Host-only guard: the bridge exposes, discovers, grants and dispatches only these live Pi tools (never more).
  exposedTools?: readonly string[];
};
export type AcpDelegateDetails = {
  sessionId?: string;
  stopReason?: string;
  command: string;
  stderr: string;
  stderrTruncated: boolean;
};
type McpRequest = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
type BridgeConnection = { socket: Socket; buffer: string; authenticated: boolean };
type AcpProcessOwnership = {
  pid?: number;
  processToken: string;
  processStartToken?: string;
  ownsProcessGroup: boolean;
  exitObserved: boolean;
};
type BridgeState = {
  closing: boolean;
  signal: AbortSignal;
  lifetime: AbortController;
  pending: Set<Promise<void>>;
  completionOrigin?: AsyncCompletionOrigin;
  mcpName: string;
  permission?: ReturnType<typeof createPiToolPermission>;
  discovery: { initialized: boolean; listed?: string[]; listeners: Set<() => void> };
  toolAllowlist?: readonly string[];
};

type AcpCompletionSessionState = "busy" | "idle" | "detached";
type AcpCompletionEnvelope = {
  source: RoutedAsyncCompletionRequest["source"];
  id: string;
  payload: Readonly<Record<string, unknown>>;
};
type AcpCompletionTurn = { text: string; stopReason: string };
export type AcpUndeliveredCompletion = {
  source: RoutedAsyncCompletionRequest["source"];
  id: string;
  state: "pending" | "unconfirmed";
};

/**
 * Exact in-memory ownership and serialization for durable Pi completions that
 * originated in one Pi session and one attached ACP session. It intentionally
 * has no reconnect/replay path: a started prompt whose result is uncertain is
 * never submitted again.
 */
export class AcpAsyncCompletionSession implements AsyncCompletionOrigin {
  private acpSessionIdValue: string | undefined;
  private stateValue: AcpCompletionSessionState = "busy";
  private readonly open = new Map<string, Pick<AcpCompletionEnvelope, "source" | "id">>();
  private readonly seen = new Set<string>();
  private readonly ready: AcpCompletionEnvelope[] = [];
  private inFlight: AcpCompletionEnvelope[] = [];
  private undeliveredValue: AcpUndeliveredCompletion[] = [];
  private readonly waiters = new Set<() => void>();
  private deliveredValue = 0;
  private drainActive = false;

  constructor(readonly piSessionId: string) {
    if (!piSessionId) throw new Error("ACP async completion routing requires an exact Pi session ID.");
  }

  get acpSessionId(): string | undefined { return this.acpSessionIdValue; }
  get state(): AcpCompletionSessionState { return this.stateValue; }
  get deliveredCount(): number { return this.deliveredValue; }
  get outstandingCount(): number { return this.open.size + this.ready.length + this.inFlight.length; }
  get undeliveredCompletions(): AcpUndeliveredCompletion[] { return this.undeliveredValue.map((item) => ({ ...item })); }

  bindAcpSession(sessionId: string): void {
    if (!sessionId) throw new Error("ACP async completion routing requires an exact ACP session ID.");
    if (this.acpSessionIdValue !== undefined && this.acpSessionIdValue !== sessionId) {
      throw new Error("ACP async completion route cannot be rebound to a different session.");
    }
    if (this.stateValue === "detached") throw new Error("ACP async completion route is detached.");
    this.acpSessionIdValue = sessionId;
  }

  claim(request: RoutedAsyncCompletionRequest): RoutedAsyncCompletionClaim | undefined {
    if (
      this.stateValue === "detached" ||
      request.piSessionId !== this.piSessionId ||
      !request.id ||
      this.acpSessionIdValue === undefined
    ) return undefined;
    const key = `${request.source}:${request.id}`;
    if (this.seen.has(key)) return undefined;
    this.seen.add(key);
    this.open.set(key, { source: request.source, id: request.id });
    this.notify();
    let live = true;
    const finish = (payload?: Readonly<Record<string, unknown>>): boolean => {
      if (!live || this.stateValue === "detached" || !this.open.delete(key)) return false;
      live = false;
      if (payload !== undefined) {
        this.ready.push({ source: request.source, id: request.id, payload: boundedCompletionPayload(payload, request.source, request.id) });
      }
      this.notify();
      return true;
    };
    return {
      complete: (payload) => finish(payload),
      release: () => finish()
    };
  }

  async drain(
    submit: (prompt: string, sessionId: string) => Promise<AcpCompletionTurn>,
    signal: AbortSignal,
    onConfirmed?: (turn: AcpCompletionTurn) => void
  ): Promise<AcpCompletionTurn[]> {
    if (this.drainActive) throw new Error("ACP async completion prompts are already being drained.");
    this.drainActive = true;
    try { return await this.drainExclusive(submit, signal, onConfirmed); }
    finally { this.drainActive = false; }
  }

  private async drainExclusive(
    submit: (prompt: string, sessionId: string) => Promise<AcpCompletionTurn>,
    signal: AbortSignal,
    onConfirmed?: (turn: AcpCompletionTurn) => void
  ): Promise<AcpCompletionTurn[]> {
    const sessionId = this.acpSessionIdValue;
    if (sessionId === undefined) throw new Error("ACP async completion route has no bound ACP session.");
    if (this.stateValue === "detached") return [];
    const turns: AcpCompletionTurn[] = [];
    this.stateValue = "idle";
    this.notify();
    for (;;) {
      if (signal.aborted) {
        this.detach();
        throw abortReason(signal);
      }
      if (this.ready.length > 0) {
        const prompt = this.takePrompt();
        // Removing the batch and entering busy state is the non-replay send
        // boundary. Rejection is ambiguous and therefore detaches the route.
        this.stateValue = "busy";
        this.notify();
        try {
          const turn = await submit(prompt, sessionId);
          turns.push(turn);
          onConfirmed?.(turn);
          this.deliveredValue += 1;
          this.inFlight = [];
          this.stateValue = "idle";
          this.notify();
        } catch (error) {
          this.detach();
          throw new Error("ACP asynchronous completion submission was not confirmed and will not be retried.", { cause: error });
        }
        continue;
      }
      if (this.open.size === 0) return turns;
      try { await this.waitForChange(signal); }
      catch (error) { this.detach(); throw error; }
    }
  }

  detach(): void {
    if (this.stateValue === "detached") return;
    this.stateValue = "detached";
    this.captureUndelivered();
    this.open.clear();
    this.ready.splice(0);
    this.inFlight = [];
    this.notify();
  }

  private takePrompt(): string {
    const completions: AcpCompletionEnvelope[] = [];
    while (this.ready.length > 0) {
      const candidate = this.ready[0]!;
      const next = [...completions, candidate];
      const text = completionPrompt(next);
      if (completions.length > 0 && text.length > MAX_ASYNC_COMPLETION_PROMPT_CHARS) break;
      this.ready.shift();
      completions.push(candidate);
      if (text.length >= MAX_ASYNC_COMPLETION_PROMPT_CHARS) break;
    }
    this.inFlight = completions;
    return completionPrompt(completions);
  }

  private captureUndelivered(): void {
    const items = [
      ...this.inFlight.map((item): AcpUndeliveredCompletion => ({ source: item.source, id: item.id, state: "unconfirmed" })),
      ...this.ready.map((item): AcpUndeliveredCompletion => ({ source: item.source, id: item.id, state: "pending" })),
      ...[...this.open.values()].map((item): AcpUndeliveredCompletion => ({ ...item, state: "pending" }))
    ];
    const seen = new Set<string>();
    this.undeliveredValue = items.filter((item) => {
      const key = `${item.state}:${item.source}:${item.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  private waitForChange(signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const wake = (): void => {
        signal.removeEventListener("abort", aborted);
        this.waiters.delete(wake);
        resolve();
      };
      const aborted = (): void => {
        this.waiters.delete(wake);
        reject(abortReason(signal));
      };
      this.waiters.add(wake);
      signal.addEventListener("abort", aborted, { once: true });
      if (signal.aborted) aborted();
    });
  }

  private notify(): void {
    for (const wake of [...this.waiters]) wake();
  }
}

function boundedCompletionPayload(
  payload: Readonly<Record<string, unknown>>,
  source: RoutedAsyncCompletionRequest["source"],
  id: string
): Readonly<Record<string, unknown>> {
  let cloned: unknown;
  try { cloned = JSON.parse(JSON.stringify(payload)); }
  catch { return { payloadTruncated: true, summary: "Completion payload was not JSON serializable." }; }
  if (!isRecord(cloned)) return { payloadTruncated: true, summary: "Completion payload was not an object." };
  const serialized = JSON.stringify(cloned);
  if (JSON.stringify({ ...cloned, source, id }).length <= MAX_ASYNC_COMPLETION_PAYLOAD_CHARS) return cloned;
  const retained: Record<string, unknown> = {};
  for (const key of ["event", "jobId", "runId", "workerId", "status", "outcome", "outcomeSource", "exitCode", "signal"]) {
    const value = cloned[key];
    if (typeof value === "string") retained[key] = value.slice(0, 512);
    else if (typeof value === "number" || typeof value === "boolean" || value === null) retained[key] = value;
  }
  let summary = serialized.slice(0, Math.floor(MAX_ASYNC_COMPLETION_PAYLOAD_CHARS * 0.75));
  let bounded = { ...retained, payloadTruncated: true, summary };
  while (summary.length > 0 && JSON.stringify({ ...bounded, source, id }).length > MAX_ASYNC_COMPLETION_PAYLOAD_CHARS) {
    summary = summary.slice(0, Math.floor(summary.length * 0.8));
    bounded = { ...retained, payloadTruncated: true, summary };
  }
  return bounded;
}

function completionPrompt(completions: AcpCompletionEnvelope[]): string {
  return JSON.stringify({
    label: "pi_async_completion",
    completions: completions.map((completion) => ({
      ...completion.payload,
      source: completion.source,
      id: completion.id
    }))
  });
}

export function acpCompletionWindowDeadlineForTesting(firstSuccessAtMs: number, overallDeadlineAtMs: number): number {
  return Math.min(firstSuccessAtMs + POST_INITIAL_COMPLETION_BUDGET_MS, overallDeadlineAtMs);
}

type BridgeTool = Pick<AgentTool, "name" | "description" | "parameters"> & Partial<Pick<AgentTool, "label" | "outputSchema">>;
type BridgeToolContext = { tools: readonly BridgeTool[]; executeTool: ExtensionToolContext["executeTool"] };

export type PiMcpBridge = {
  mcpServer: McpServer;
  socketPath: string;
  token: string;
  proxyPath: string;
  permission?: ReturnType<typeof createPiToolPermission>;
  /**
   * Resolve once the single authenticated connection has completed MCP `initialize` and `tools/list` served exactly
   * `expected`. Reject on a different catalog, bridge disconnect or closure, or abort of `signal`.
   */
  waitForDiscovery(expected: string[], signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
};

export default function acpAgentExtension(api: ExtensionAPI): void {
  api.registerTool(createAcpDelegateTool(api));
}

export function createAcpDelegateTool(
  api: ExtensionAPI,
  processConfig = readAgentProcessConfig
): ToolDefinition<typeof AcpDelegateParams, AcpDelegateDetails> {
  return defineTool({
    name: "acp_delegate",
    label: "Delegate to ACP Agent",
    description: "Delegate one self-contained task to the host-configured ACP coding agent. The ACP agent receives the currently enabled Pi tools through a private per-call MCP bridge, and every bridged call runs through Pi's nested tool pipeline. After the first confirmed ACP turn, Pi waits at most 30 seconds (clipped to the overall deadline) for already-claimed async completions; later work remains available through ordinary Pi notices and logs.",
    promptSnippet: "Delegate a bounded task to the configured ACP coding agent while Pi remains the tool host.",
    promptGuidelines: [
      "acp_delegate use: Give the delegated agent a self-contained goal and acceptance criteria. Pi remains the interaction and tool-execution boundary.",
      "acp_delegate constraints: The host selects the ACP executable. The bridge is private to this call and never auto-approves agent permission requests. Post-turn async completion handling has one fixed 30-second maximum window and never blindly retries an unconfirmed prompt. Use notifyOnExit:false for intentionally long-lived shell jobs that should not hold this bounded delegate open; inspect them later through ordinary Pi notifications and logs."
    ],
    parameters: AcpDelegateParams,
    exposure: "model-only",
    reachesTools: () => "all",
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      onUpdate?.({ content: [{ type: "text", text: "Starting isolated ACP session..." }], details: { command: "", stderr: "", stderrTruncated: false } });
      return runAcpDelegate(api, ctx, params, signal, processConfig());
    }
  });
}

export async function runAcpDelegate(
  api: Pick<ExtensionAPI, "getActiveTools">,
  ctx: ExtensionToolContext,
  input: AcpDelegateInput,
  callerSignal: AbortSignal | undefined,
  processConfig: AcpAgentProcessConfig
): Promise<AgentToolResult<AcpDelegateDetails>> {
  if (callerSignal?.aborted) throw abortReason(callerSignal);
  validateProcessConfig(processConfig);
  const piSessionId = ctx.sessionManager.getSessionId();
  const completionSession = new AcpAsyncCompletionSession(piSessionId);

  const deadline = new AbortController();
  const transport = new AbortController();
  const lifetime = new AbortController();
  const timeoutMinutes = input.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES;
  const overallDeadlineAt = Date.now() + timeoutMinutes * 60_000;
  const timer = setTimeout(() => deadline.abort(new Error(`ACP delegation timed out after ${timeoutMinutes} minutes.`)), Math.max(0, overallDeadlineAt - Date.now()));
  timer.unref();
  const signals = [deadline.signal, transport.signal, lifetime.signal, ...(callerSignal ? [callerSignal] : [])];
  const runSignal = AbortSignal.any(signals);
  let bridge: PiMcpBridge | undefined;
  let child: ChildProcess | undefined;
  let exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
  let ownership: AcpProcessOwnership | undefined;
  let stderr = "";
  let stderrTruncated = false;
  let sessionId: string | undefined;
  let stopReason: string | undefined;
  let confirmedInitial: AcpCompletionTurn | undefined;
  const confirmedFollowUps: AcpCompletionTurn[] = [];
  let confirmedOutput: string | undefined;
  let isolated: IsolatedAgyLaunch | undefined;
  const startup = new AbortController();
  let startupTimer: NodeJS.Timeout | undefined;
  const delegateActivity = beginAcpDelegateActivity(piSessionId);
  try {
    bridge = await startPiMcpBridge(api, ctx, runSignal, completionSession, processConfig.permissionPolicy, processConfig.exposedTools);
    const processToken = randomBytes(32).toString("hex");
    if (processConfig.isolatedAgy) {
      // Generated from the same role-filtered live exposure that tools/list serves; validated before any spawn.
      isolated = await prepareIsolatedAgyLaunch({
        config: processConfig.isolatedAgy,
        agyCommand: processConfig.command,
        agyArgs: processConfig.args,
        piWorkspace: ctx.cwd,
        serverName: bridge.mcpServer.name,
        bridgeToken: bridge.token,
        bridgeSocket: bridge.socketPath,
        proxyPath: bridge.proxyPath,
        nodePath: process.execPath,
        catalog: enabledCallableTools(api, ctx, processConfig.exposedTools).map((tool) => tool.name),
        processToken
      });
      const startupTimeoutMs = isolated.startupTimeoutMs;
      startupTimer = setTimeout(
        () => startup.abort(new Error(`Isolated agy did not complete startup, model confirmation and authenticated Pi MCP discovery within ${startupTimeoutMs} ms; no prompt was sent.`)),
        startupTimeoutMs
      );
      startupTimer.unref();
    }
    const startupSignal = isolated ? AbortSignal.any([runSignal, startup.signal]) : runSignal;
    child = spawn(isolated?.command ?? processConfig.command, isolated?.args ?? processConfig.args, {
      cwd: isolated?.hostCwd ?? ctx.cwd,
      env: isolated?.env ?? { ...(processConfig.env ?? safeAgentEnvironment(process.env)), PI_WORKER_JOB_TOKEN: processToken },
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });
    ownership = {
      pid: child.pid,
      processToken,
      processStartToken: child.pid ? asyncJobProcessStartToken(child.pid) : undefined,
      ownsProcessGroup: process.platform !== "win32" && child.pid !== undefined,
      exitObserved: false
    };
    exit = childExit(child, () => { ownership!.exitObserved = true; });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length >= MAX_STDERR_CHARS) return void (stderrTruncated = true);
      const available = MAX_STDERR_CHARS - stderr.length;
      stderr += chunk.slice(0, available);
      if (chunk.length > available) stderrTruncated = true;
    });
    if (!child.stdin || !child.stdout) throw new Error("ACP agent did not expose stdio pipes.");
    const stream = ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
    );
    const app = client({ name: "pi-acp-tool-bridge" });
    const permission = bridge.permission;
    app.onRequest(methods.client.session.requestPermission, async ({ params }) =>
      permission?.acknowledge(params) ?? { outcome: { outcome: "cancelled" } }
    );
    let workflowCompleted = false;
    const workflow = app.connectWith(stream, async (agent) => {
      const establish = async () => {
        const initialized = await agent.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
          clientInfo: { name: "pi-acp-tool-bridge", version: "0.1.0" }
        }, { cancellationSignal: startupSignal, stopWaitingOnCancel: true });
        if (initialized.protocolVersion !== PROTOCOL_VERSION) throw new Error(`ACP agent selected unsupported protocol version ${initialized.protocolVersion}.`);
        // Isolated mode injects no session MCP servers: the bridge comes only from the generated, isolated config.
        const started = await agent.buildSession({
          cwd: isolated?.sessionCwd ?? path.resolve(ctx.cwd),
          mcpServers: isolated ? [] : [bridge!.mcpServer]
        }).start({ cancellationSignal: startupSignal, stopWaitingOnCancel: true });
        sessionId = started.sessionId;
        completionSession.bindAcpSession(started.sessionId);
        if (!isolated) return started;
        // Fail before the first prompt unless the exact model and the exact authenticated Pi catalog are confirmed.
        if (startupSignal.aborted) throw abortReason(startupSignal);
        const model = processConfig.isolatedAgy?.model;
        if (model) {
          await confirmExactModel(started.newSessionResponse.configOptions, model, (configId, value) => agent.request(
            methods.agent.session.setConfigOption,
            { sessionId: started.sessionId, configId, value },
            { cancellationSignal: startupSignal, stopWaitingOnCancel: true }
          ));
        }
        await bridge!.waitForDiscovery(isolated.catalog, startupSignal);
        const current = enabledCallableTools(api, ctx, processConfig.exposedTools).map((tool) => tool.name);
        if (!sameNames(current, [...isolated.catalog].sort())) throw new Error("Pi tool exposure changed after MCP discovery; no prompt was sent.");
        clearTimeout(startupTimer);
        return started;
      };
      let session: Awaited<ReturnType<typeof establish>>;
      try { session = await establish(); }
      catch (error) {
        if (startup.signal.aborted && !runSignal.aborted) throw abortReason(startup.signal);
        throw error;
      }
      const cancel = (): void => { void agent.notify(methods.agent.session.cancel, { sessionId: session.sessionId }).catch(() => undefined); };
      const promptTurn = async (
        prompt: string,
        exactSessionId: string,
        turnSignal: AbortSignal = runSignal
      ): Promise<AcpCompletionTurn> => {
        if (exactSessionId !== session.sessionId) throw new Error("ACP async completion route session identity changed.");
        if (turnSignal.aborted) throw abortReason(turnSignal);
        permission?.beginTurn(session.sessionId);
        const endPermission = () => permission?.finishTurn();
        turnSignal.addEventListener("abort", endPermission, { once: true });
        try {
          const responsePromise = session.prompt(prompt, { cancellationSignal: turnSignal, stopWaitingOnCancel: true });
          const textPromise = session.readText();
          const [response, text] = await Promise.all([responsePromise, textPromise]);
          stopReason = response.stopReason;
          return { text: boundAcpResponseText(text), stopReason: response.stopReason };
        } finally {
          turnSignal.removeEventListener("abort", endPermission);
          endPermission();
        }
      };
      runSignal.addEventListener("abort", cancel, { once: true });
      try {
        const initial = await promptTurn(input.prompt, session.sessionId);
        confirmedInitial = initial;
        const firstSuccessAt = Date.now();
        const completionDeadlineAt = acpCompletionWindowDeadlineForTesting(firstSuccessAt, overallDeadlineAt);
        const completionBudgetMs = Math.max(0, completionDeadlineAt - firstSuccessAt);
        const completionBudget = new AbortController();
        const completionBudgetTimer = completionBudgetMs === 0
          ? undefined
          : setTimeout(() => completionBudget.abort(new Error("ACP post-first-turn completion window expired.")), completionBudgetMs);
        completionBudgetTimer?.unref();
        if (completionBudgetMs === 0) completionBudget.abort(new Error("ACP post-first-turn completion window expired."));
        const completionSignal = AbortSignal.any([runSignal, completionBudget.signal]);
        const cancelCompletion = (): void => { void agent.notify(methods.agent.session.cancel, { sessionId: session.sessionId }).catch(() => undefined); };
        completionSignal.addEventListener("abort", cancelCompletion, { once: true });
        try {
          await completionSession.drain(
            (prompt, exactSessionId) => promptTurn(prompt, exactSessionId, completionSignal),
            completionSignal,
            (turn) => confirmedFollowUps.push(turn)
          );
          return combineAcpTurnText(initial, confirmedFollowUps);
        } catch (error) {
          if (callerSignal?.aborted) throw abortReason(callerSignal);
          return combineAcpTurnText(
            initial,
            confirmedFollowUps,
            formatPartialCompletionNotice(
              partialCompletionReason(error, completionBudget.signal, deadline.signal, transport.signal),
              completionSession.undeliveredCompletions
            )
          );
        } finally {
          if (completionBudgetTimer) clearTimeout(completionBudgetTimer);
          completionSignal.removeEventListener("abort", cancelCompletion);
        }
      } finally {
        completionSession.detach();
        runSignal.removeEventListener("abort", cancel);
        session.dispose();
        await agent.request(
          methods.agent.session.close,
          { sessionId: session.sessionId },
          { cancellationSignal: runSignal, stopWaitingOnCancel: true }
        ).catch(() => undefined);
      }
    }).then((text) => {
      workflowCompleted = true;
      return text;
    }).catch(async (error: unknown) => {
      const exited = await Promise.race([
        exit!.then((value) => value, () => undefined),
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 100))
      ]);
      const failure = exited
        ? new Error(`ACP agent exited before completing the turn (${formatExit(exited.code, exited.signal)}).${stderr ? `\n${stderr}` : ""}`)
        : error;
      if (exited) transport.abort(failure);
      if (confirmedInitial && !callerSignal?.aborted) {
        completionSession.detach();
        return combineAcpTurnText(
          confirmedInitial,
          confirmedFollowUps,
          formatPartialCompletionNotice(
            partialCompletionReason(failure, new AbortController().signal, deadline.signal, transport.signal),
            completionSession.undeliveredCompletions
          )
        );
      }
      throw failure;
    });
    const prematureExit: Promise<never> = exit.then(
      ({ code, signal }) => {
        if (workflowCompleted) return new Promise<never>(() => {});
        const error = new Error(`ACP agent exited before completing the turn (${formatExit(code, signal)}).${stderr ? `\n${stderr}` : ""}`);
        transport.abort(error);
        if (confirmedInitial) return new Promise<never>(() => {});
        throw error;
      },
      (error: unknown) => {
        const failure = error instanceof Error ? error : new Error(String(error));
        transport.abort(failure);
        if (confirmedInitial) return new Promise<never>(() => {});
        throw failure;
      }
    );
    const text = await Promise.race([workflow, prematureExit]);
    confirmedOutput = text;
    return {
      content: [{ type: "text", text }],
      details: { sessionId, stopReason, command: processConfig.command, stderr, stderrTruncated }
    };
  } catch (error) {
    if (runSignal.aborted) throw abortReason(runSignal);
    throw error;
  } finally {
    clearTimeout(timer);
    clearTimeout(startupTimer);
    completionSession.detach();
    lifetime.abort(new Error("ACP delegation lifetime ended."));
    const teardownErrors: unknown[] = [];
    if (bridge) {
      try { await bridge.close(); }
      catch (error) { teardownErrors.push(error); }
    }
    if (child && exit && ownership) {
      try { await stopChild(child, exit, ownership); }
      catch (error) { teardownErrors.push(error); }
    }
    if (isolated) {
      try { await isolated.cleanup(); }
      catch (error) { teardownErrors.push(error); }
    }
    if (teardownErrors.length > 0) {
      delegateActivity.unresolved();
      throw unsafeTeardownError(teardownErrors, confirmedOutput);
    }
    delegateActivity.complete();
  }
}

export async function startPiMcpBridge(
  api: Pick<ExtensionAPI, "getActiveTools">,
  ctx: BridgeToolContext,
  signal?: AbortSignal,
  completionOrigin?: AsyncCompletionOrigin,
  permissionPolicy?: AcpAgentProcessConfig["permissionPolicy"],
  toolAllowlist?: AcpAgentProcessConfig["exposedTools"]
): Promise<PiMcpBridge> {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-acp-mcp-"));
  await chmod(root, 0o700);
  const socketPath = path.join(root, "bridge.sock");
  const token = randomBytes(32).toString("hex");
  const connections = new Set<BridgeConnection>();
  const lifetime = new AbortController();
  const bridgeSignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
  // Match a server name chosen privately per run, not a static tool prefix which unrelated MCP servers could share.
  const mcpName = permissionPolicy === "agy-pi-tools" ? `pi-tools-${randomBytes(8).toString("hex")}` : "pi-tools";
  const permission = permissionPolicy === "agy-pi-tools"
    ? createPiToolPermission(mcpName, () => enabledCallableTools(api, ctx, toolAllowlist).map((tool) => tool.name), bridgeSignal)
    : undefined;
  const state: BridgeState = {
    closing: false, signal: bridgeSignal, lifetime, pending: new Set(), completionOrigin, mcpName, permission,
    discovery: { initialized: false, listeners: new Set() }, ...(toolAllowlist ? { toolAllowlist: [...toolAllowlist] } : {})
  };
  const notifyDiscovery = (): void => { for (const listener of [...state.discovery.listeners]) listener(); };
  bridgeSignal.addEventListener("abort", notifyDiscovery, { once: true });
  let claimed = false;
  const server = net.createServer((socket) => {
    if (claimed || state.closing) return socket.destroy();
    const connection: BridgeConnection = { socket, buffer: "", authenticated: false };
    connections.add(connection);
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      void consumeBridgeData(connection, chunk, token, api, ctx, state, () => {
        if (claimed || state.closing) return false;
        claimed = true;
        return true;
      });
    });
    socket.on("close", () => {
      connections.delete(connection);
      if (connection.authenticated && !state.closing) {
        state.closing = true;
        state.lifetime.abort(new Error("ACP MCP transport closed."));
      }
      notifyDiscovery();
    });
    socket.on("error", () => connections.delete(connection));
  });
  try {
    await listenUnix(server, socketPath);
    await chmod(socketPath, 0o600);
  } catch (error) {
    server.close();
    await rm(root, { recursive: true, force: true });
    throw error;
  }
  const proxy = fileURLToPath(new URL("./mcp-proxy.js", import.meta.url));
  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => closePromise ??= (async () => {
    state.closing = true;
    state.lifetime.abort(new Error("ACP MCP bridge is closing."));
    for (const connection of connections) connection.socket.destroy();
    let drainError: unknown;
    try { await drainPendingCalls(state.pending); }
    catch (error) { drainError = error; }
    await closeServer(server);
    await rm(root, { recursive: true, force: true });
    if (drainError) throw drainError;
  })();
  const waitForDiscovery = (expected: string[], signal: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
    const want = [...expected].sort();
    const finish = (error?: Error): void => {
      state.discovery.listeners.delete(check);
      signal.removeEventListener("abort", check);
      if (error) reject(error);
      else resolve();
    };
    function check(): void {
      if (signal.aborted) return finish(abortReason(signal));
      const listed = state.discovery.listed;
      if (listed && !sameNames(listed, want)) {
        return finish(new Error(`Pi MCP catalog drift before the first prompt: expected [${want.join(", ")}], served [${[...listed].sort().join(", ")}].`));
      }
      if (listed && state.discovery.initialized) return finish();
      if (state.closing || state.signal.aborted) return finish(new Error("Pi MCP bridge disconnected or closed before authenticated discovery completed."));
    }
    state.discovery.listeners.add(check);
    signal.addEventListener("abort", check, { once: true });
    check();
  });
  return {
    socketPath,
    token,
    proxyPath: proxy,
    permission,
    waitForDiscovery,
    mcpServer: {
      name: mcpName,
      command: process.execPath,
      args: [proxy, "--socket", socketPath, "--token", token],
      env: []
    },
    close
  };
}

function sameNames(left: string[], sortedRight: string[]): boolean {
  const sortedLeft = [...left].sort();
  return sortedLeft.length === sortedRight.length && sortedLeft.every((name, index) => name === sortedRight[index]);
}

async function consumeBridgeData(
  connection: BridgeConnection,
  chunk: string,
  token: string,
  api: Pick<ExtensionAPI, "getActiveTools">,
  ctx: BridgeToolContext,
  state: BridgeState,
  claim: () => boolean
): Promise<void> {
  connection.buffer += chunk;
  if (Buffer.byteLength(connection.buffer) > MAX_BRIDGE_LINE_BYTES) {
    connection.socket.destroy();
    return;
  }
  let newline;
  while ((newline = connection.buffer.indexOf("\n")) >= 0) {
    const line = connection.buffer.slice(0, newline);
    connection.buffer = connection.buffer.slice(newline + 1);
    if (!line) continue;
    let value: unknown;
    try { value = JSON.parse(line); }
    catch {
      connection.socket.destroy();
      return;
    }
    if (!connection.authenticated) {
      if (!isRecord(value) || value.auth !== token) {
        connection.socket.destroy();
        return;
      }
      if (!claim()) {
        connection.socket.destroy();
        return;
      }
      connection.authenticated = true;
      continue;
    }
    if (state.closing) {
      connection.socket.destroy();
      return;
    }
    const request = value as McpRequest;
    if (request.id === undefined) continue;
    try {
      const result = await handleMcpRequest(request, api, ctx, state);
      connection.socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
    } catch (error) {
      connection.socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } })}\n`);
    }
  }
}

async function handleMcpRequest(
  request: McpRequest,
  api: Pick<ExtensionAPI, "getActiveTools">,
  ctx: BridgeToolContext,
  state: BridgeState
): Promise<unknown> {
  if (request.method === "initialize") {
    const requested = isRecord(request.params) && typeof request.params.protocolVersion === "string" ? request.params.protocolVersion : undefined;
    const protocolVersion = requested && MCP_PROTOCOL_VERSIONS.includes(requested as typeof MCP_PROTOCOL_VERSIONS[number])
      ? requested
      : MCP_FALLBACK_PROTOCOL_VERSION;
    state.discovery.initialized = true;
    for (const listener of [...state.discovery.listeners]) listener();
    return { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: state.mcpName, version: "0.1.0" } };
  }
  if (request.method === "ping") return {};
  if (request.method === "tools/list") {
    const tools = enabledCallableTools(api, ctx, state.toolAllowlist);
    // The isolated first-prompt gate compares the most recent list served on this authenticated connection.
    state.discovery.listed = tools.map((tool) => tool.name);
    for (const listener of [...state.discovery.listeners]) listener();
    return { tools: tools.map(toMcpTool) };
  }
  if (request.method === "tools/call") {
    if (!isRecord(request.params) || typeof request.params.name !== "string") throw new Error("Invalid tools/call request.");
    const name = request.params.name;
    if (state.closing || state.signal.aborted) return mcpErrorResult(`Pi tool bridge is closing; call not started: ${name}`);
    const tool = enabledCallableTools(api, ctx, state.toolAllowlist).find((candidate) => candidate.name === name);
    if (!tool) return mcpErrorResult(`Pi tool is no longer enabled and callable: ${name}`);
    const args = request.params.arguments ?? {};
    if (state.permission && !state.permission.consume(name)) {
      return mcpErrorResult("Pi tool call has no one-time ACP routing grant.");
    }
    const execute = (): Promise<AgentToolCallOutcome> => ctx.executeTool(name, args, { signal: state.signal });
    const execution = state.completionOrigin
      ? runWithAsyncCompletionOrigin(state.completionOrigin, execute)
      : execute();
    const settled = execution.then(() => undefined, () => undefined);
    state.pending.add(settled);
    try {
      const outcome = await execution;
      return toMcpResult(outcome, tool);
    } finally {
      state.pending.delete(settled);
    }
  }
  throw new Error(`Unsupported MCP method: ${String(request.method)}`);
}

function enabledCallableTools(api: Pick<ExtensionAPI, "getActiveTools">, ctx: BridgeToolContext, allowlist?: readonly string[]): BridgeTool[] {
  const active = new Set(api.getActiveTools());
  const allowed = allowlist ? new Set(allowlist) : undefined;
  return ctx.tools.filter((tool) => active.has(tool.name) && (!allowed || allowed.has(tool.name)));
}

function toMcpTool(tool: BridgeTool): Record<string, unknown> {
  const outputSchema = mcpOutputSchema(tool.outputSchema);
  return {
    name: tool.name,
    title: tool.label,
    description: tool.description,
    inputSchema: mcpInputSchema(tool.parameters),
    ...(outputSchema ? { outputSchema } : {})
  };
}

function toMcpResult(outcome: AgentToolCallOutcome, tool: BridgeTool): Record<string, unknown> {
  const structured = outcome.result.structuredContent;
  const wrapStructured = tool.outputSchema !== undefined && !isObjectJsonSchema(tool.outputSchema);
  return {
    content: outcome.result.content,
    ...(structured === undefined ? {} : {
      structuredContent: wrapStructured || !isRecord(structured) ? { value: structured } : structured
    }),
    isError: outcome.isError || outcome.result.isError === true
  };
}

function mcpInputSchema(schema: unknown): Record<string, unknown> {
  const value = jsonRecord(schema);
  return value?.type === "object" ? value : { type: "object", additionalProperties: true };
}

function mcpOutputSchema(schema: unknown): Record<string, unknown> | undefined {
  if (schema === undefined) return undefined;
  const value = jsonRecord(schema) ?? {};
  if (value.type === "object") return value;
  return {
    type: "object",
    properties: { value },
    required: ["value"],
    additionalProperties: false
  };
}

function isObjectJsonSchema(schema: unknown): boolean {
  return jsonRecord(schema)?.type === "object";
}

function jsonRecord(value: unknown): Record<string, unknown> | undefined {
  try {
    const cloned: unknown = JSON.parse(JSON.stringify(value));
    return isRecord(cloned) ? cloned : undefined;
  } catch {
    return undefined;
  }
}

function mcpErrorResult(message: string): Record<string, unknown> {
  return { content: [{ type: "text", text: message }], isError: true };
}

function boundAcpResponseText(text: string): string {
  return text.length <= MAX_RESPONSE_CHARS ? text : `${text.slice(0, MAX_RESPONSE_CHARS)}\n[ACP response truncated]`;
}

function combineAcpTurnText(initial: AcpCompletionTurn, followUps: AcpCompletionTurn[], notice?: string): string {
  const pieces = [initial.text || `(ACP agent stopped with ${initial.stopReason} and returned no text.)`];
  for (const turn of followUps) {
    pieces.push(`[ACP follow-up after Pi asynchronous completion]\n${turn.text || `(ACP agent stopped with ${turn.stopReason} and returned no text.)`}`);
  }
  const confirmed = pieces.join("\n\n");
  if (!notice) return confirmed.length <= MAX_RESPONSE_CHARS ? confirmed : `${confirmed.slice(0, MAX_RESPONSE_CHARS)}\n[ACP response truncated]`;
  const suffix = `\n\n${notice}`;
  if (confirmed.length + suffix.length <= MAX_RESPONSE_CHARS) return `${confirmed}${suffix}`;
  const marker = "\n[Confirmed ACP output truncated to preserve the completion notice]";
  const available = Math.max(0, MAX_RESPONSE_CHARS - suffix.length - marker.length);
  return `${confirmed.slice(0, available)}${marker}${suffix}`;
}

function partialCompletionReason(
  error: unknown,
  completionBudget: AbortSignal,
  overallDeadline: AbortSignal,
  transport: AbortSignal
): string {
  if (overallDeadline.aborted) return "the overall delegation deadline expired during post-turn completion handling";
  if (completionBudget.aborted) return "the fixed post-first-turn completion window expired (30 seconds maximum, clipped to the overall deadline)";
  if (transport.aborted) return "the ACP transport was lost after the initial turn was confirmed";
  return `a completion follow-up was rejected or not confirmed: ${boundedDiagnostic(error)}`;
}

function formatPartialCompletionNotice(reason: string, undelivered: AcpUndeliveredCompletion[]): string {
  const visible = undelivered.slice(0, 8);
  const identities = visible.length === 0
    ? ["- no pending or unconfirmed job/run IDs were retained"]
    : visible.map((item) => `- ${item.source}:${item.id.slice(0, 256)} (${item.state})`);
  if (undelivered.length > visible.length) identities.push(`- +${undelivered.length - visible.length} additional IDs omitted`);
  return [
    "[Pi ACP asynchronous completion notice]",
    "Confirmed ACP output above is preserved, but post-turn completion handling stopped because " + reason + ".",
    "Known completion state:",
    ...identities,
    "Pending entries were not submitted in a completion prompt. An unconfirmed entry may or may not have been processed; it does not prove delivery or the absence of side effects.",
    "Ordinary Pi completion notices and full logs remain available through the normal Pi tools. Nothing was automatically retried."
  ].join("\n").slice(0, 4_000);
}

function boundedDiagnostic(error: unknown): string {
  const value = error instanceof Error ? error.message : String(error);
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 500) || "unknown completion error";
}

function unsafeTeardownError(errors: unknown[], confirmedText: string | undefined): Error {
  const diagnostics = errors.map((error, index) => `${index + 1}. ${boundedDiagnostic(error)}`).join("\n");
  const evidence = confirmedText
    ? `\n\nConfirmed ACP output before unsafe teardown:\n${confirmedText}`
    : "";
  return new AggregateError(
    errors,
    `ACP delegation completed with unsafe teardown failure(s); cleanup was not silently accepted.\n${diagnostics}${evidence}`
  );
}

function readAgentProcessConfig(): AcpAgentProcessConfig {
  const command = process.env.PI_ACP_AGENT_COMMAND?.trim() || "agy";
  const rawArgs = process.env.PI_ACP_AGENT_ARGS;
  let args: string[] = ["acp"];
  if (rawArgs) {
    const parsed: unknown = JSON.parse(rawArgs);
    if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== "string")) throw new Error("PI_ACP_AGENT_ARGS must be a JSON array of strings.");
    args = parsed;
  }
  return { command, args, env: safeAgentEnvironment(process.env) };
}

function safeAgentEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const allowed = new Set([
    "PATH", "HOME", "USER", "LOGNAME", "SHELL",
    "TMPDIR", "TMP", "TEMP", "LANG", "TERM", "COLORTERM",
    "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
    "http_proxy", "https_proxy", "all_proxy", "no_proxy",
    "SystemRoot", "ComSpec", "PATHEXT", "WINDIR"
  ]);
  return Object.fromEntries(
    Object.entries(source).filter(([name, value]) => value !== undefined && (allowed.has(name) || name.startsWith("LC_")))
  );
}

function validateProcessConfig(config: AcpAgentProcessConfig): void {
  if (!config.command.trim()) throw new Error("ACP agent command is empty.");
  for (const argument of config.args) {
    if (FORBIDDEN_AGENT_ARGS.has(argument) || argument.startsWith("--approval-mode=yolo")) throw new Error(`ACP agent blanket approval is forbidden: ${argument}`);
  }
  if (config.exposedTools !== undefined) {
    const names = config.exposedTools;
    if (!Array.isArray(names) || names.length < 1 || names.length > 64 || new Set(names).size !== names.length || names.some((name) => typeof name !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(name))) {
      throw new Error("ACP exposedTools must be a non-empty list of unique Pi tool names.");
    }
  }
  if (config.isolatedAgy) {
    if (config.permissionPolicy !== "agy-pi-tools") throw new Error("Isolated agy launch requires permissionPolicy \"agy-pi-tools\".");
    if (config.env !== undefined) throw new Error("Isolated agy launch builds its own environment and cannot accept an override.");
  }
}

function listenUnix(server: Server, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => { server.off("listening", onListening); reject(error); };
    const onListening = (): void => { server.off("error", onError); resolve(); };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(socketPath);
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
  });
}

async function drainPendingCalls(pending: Set<Promise<void>>): Promise<void> {
  if (pending.size === 0) return;
  const count = pending.size;
  const drained = await Promise.race([
    Promise.allSettled([...pending]).then(() => true),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), BRIDGE_DRAIN_TIMEOUT_MS))
  ]);
  if (!drained) throw new Error(`ACP MCP bridge teardown timed out draining ${count} nested Pi tool call${count === 1 ? "" : "s"}.`);
}

function childExit(child: ChildProcess, onObserved: () => void): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    child.once("error", (error) => { onObserved(); reject(error); });
    child.once("exit", (code, signal) => { onObserved(); resolve({ code, signal }); });
  });
}

async function stopChild(
  child: ChildProcess,
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>,
  ownership: AcpProcessOwnership
): Promise<void> {
  child.stdin?.end();
  await settlesWithin(exit, 500);
  let cleanupError: unknown;
  try { signalOwnedAcpProcesses(child, ownership, "SIGTERM"); }
  catch (error) { cleanupError = error; }
  let gone = false;
  try { gone = await waitForOwnedAcpProcesses(child, ownership, 1_500); }
  catch (error) { cleanupError ??= error; }
  if (!gone) {
    try { signalOwnedAcpProcesses(child, ownership, "SIGKILL"); }
    catch (error) { cleanupError ??= error; }
    try { gone = await waitForOwnedAcpProcesses(child, ownership, 750); }
    catch (error) { cleanupError ??= error; }
  }
  await settlesWithin(exit, 500);
  if (!gone) {
    throw new Error(
      "ACP-owned process boundary survived bounded SIGTERM/SIGKILL cleanup.",
      cleanupError === undefined ? undefined : { cause: cleanupError }
    );
  }
}

function signalOwnedAcpProcesses(child: ChildProcess, ownership: AcpProcessOwnership, signal: NodeJS.Signals): void {
  const failures: unknown[] = [];
  const liveness = acpLeaderLiveness(child, ownership);
  if (canSignalAcpProcessGroupForTesting(ownership.ownsProcessGroup, liveness) && ownership.pid !== undefined) {
    try { process.kill(-ownership.pid, signal); }
    catch (error) { if (!isProcessNotFound(error)) failures.push(error); }
  } else if (!ownership.ownsProcessGroup && liveness !== "gone") {
    try { if (!child.kill(signal) && acpLeaderLiveness(child, ownership) !== "gone") failures.push(new Error(`Unable to signal ACP process ${ownership.pid}.`)); }
    catch (error) { if (!isProcessNotFound(error)) failures.push(error); }
  }
  try {
    for (const pid of asyncJobTokenProcessIds(ownership.processToken)) {
      try { process.kill(pid, signal); }
      catch (error) { if (!isProcessNotFound(error)) failures.push(error); }
    }
  } catch (error) {
    failures.push(error);
  }
  if (failures.length > 0) throw new AggregateError(failures, `Unable to signal every owned ACP process with ${signal}.`);
}

async function waitForOwnedAcpProcesses(child: ChildProcess, ownership: AcpProcessOwnership, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  do {
    if (acpLeaderLiveness(child, ownership) === "gone" && asyncJobTokenProcessIds(ownership.processToken).length === 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  } while (Date.now() < deadline);
  return acpLeaderLiveness(child, ownership) === "gone" && asyncJobTokenProcessIds(ownership.processToken).length === 0;
}

function acpLeaderLiveness(child: ChildProcess, ownership: AcpProcessOwnership): AcpLeaderLiveness {
  const exitObserved = ownership.exitObserved || child.exitCode !== null || child.signalCode !== null;
  const currentStartToken = !exitObserved && ownership.pid !== undefined && ownership.processStartToken !== undefined
    ? asyncJobProcessStartToken(ownership.pid)
    : undefined;
  return classifyAcpLeaderLivenessForTesting({
    exitObserved,
    pid: ownership.pid,
    capturedStartToken: ownership.processStartToken,
    currentStartToken
  });
}

export type AcpLeaderLiveness = "alive" | "gone" | "unknown";

export function canSignalAcpProcessGroupForTesting(ownsProcessGroup: boolean, liveness: AcpLeaderLiveness): boolean {
  return ownsProcessGroup && liveness === "alive";
}

export function classifyAcpLeaderLivenessForTesting(input: {
  exitObserved: boolean;
  pid?: number;
  capturedStartToken?: string;
  currentStartToken?: string;
}): AcpLeaderLiveness {
  if (input.exitObserved) return "gone";
  if (input.pid === undefined || input.capturedStartToken === undefined || input.currentStartToken === undefined) return "unknown";
  return input.currentStartToken === input.capturedStartToken ? "alive" : "gone";
}

function isProcessNotFound(error: unknown): boolean {
  return !!error && typeof error === "object" && (error as NodeJS.ErrnoException).code === "ESRCH";
}

async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return Promise.race([promise.then(() => true, () => true), new Promise<false>((resolve) => setTimeout(() => resolve(false), ms))]);
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("ACP delegation cancelled.");
}

function formatExit(code: number | null, signal: NodeJS.Signals | null): string {
  return signal ? `signal ${signal}` : `exit ${code ?? "unknown"}`;
}

function isRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

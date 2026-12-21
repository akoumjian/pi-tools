import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runToolCall, type AgentTool, type AgentToolCallOutcome } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createReadTool,
  DefaultResourceLoader,
  defineTool,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionToolContext,
  type ExtensionUIContext,
  type ToolDefinition
} from "@earendil-works/pi-coding-agent";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Type } from "typebox";
import acpAgentExtension, { AcpAsyncCompletionSession, acpCompletionWindowDeadlineForTesting, canSignalAcpProcessGroupForTesting, classifyAcpLeaderLivenessForTesting, createAcpDelegateTool, runAcpDelegate, startPiMcpBridge } from "../extensions/acp-agent/index.js";
import { createPiToolPermission } from "../extensions/acp-agent/pi-tool-permission.js";
import { claimRoutedAsyncCompletion } from "../extensions/_shared/async-completion-route.js";
import { acpDelegateActivityStatus } from "../extensions/_shared/acp-delegate-activity.js";
import asyncShellExtension from "../extensions/async-shell/index.js";

const fakeAgent = fileURLToPath(new URL("./fixtures/fake-acp-agent.js", import.meta.url));

function tool(name: string, active: Set<string>): AgentTool {
  return {
    name,
    label: name,
    description: `${name} description`,
    parameters: Type.Object({ value: Type.Optional(Type.String()) }),
    async execute() {
      if (name === "blocked") throw new Error("blocked tool executed despite beforeToolCall veto");
      if (name === "echo") active.delete("echo");
      return { content: [{ type: "text", text: name === "echo" ? "echo-ok" : `${name}-ok` }], details: {} };
    }
  };
}

function fakeApi(active: Set<string>, registered: ToolDefinition[] = []): ExtensionAPI {
  const metadata = [
    { name: "echo", exposure: "direct" },
    { name: "blocked", exposure: "direct" },
    { name: "inactive", exposure: "direct" },
    { name: "worker_result_submit", exposure: "model-only" }
  ];
  return {
    registerTool(definition: ToolDefinition) { registered.push(definition); },
    getActiveTools() { return [...active]; },
    getAllTools() { return metadata as ReturnType<ExtensionAPI["getAllTools"]>; }
  } as unknown as ExtensionAPI;
}

function context(active: Set<string>, calls: string[], sessionId = "pi-test-session"): ExtensionToolContext {
  // Pi excludes model-only role-authority tools from ctx.tools before an orchestrator sees it.
  const tools = [tool("echo", active), tool("blocked", active), tool("inactive", active)];
  let nestedId = 0;
  return {
    cwd: process.cwd(),
    sessionManager: { getSessionId: () => sessionId },
    tools,
    async executeTool(name: string, args: unknown, options?: { signal?: AbortSignal }): Promise<AgentToolCallOutcome> {
      calls.push(name);
      const toolCall = { type: "toolCall" as const, id: `delegate-1/${++nestedId}`, name, arguments: args as any };
      const assistantMessage = { role: "assistant", content: [toolCall] } as any;
      return runToolCall(toolCall, {
        tools,
        assistantMessage,
        context: { messages: [assistantMessage], tools } as any,
        signal: options?.signal,
        beforeToolCall: async ({ toolCall: pending }) => pending.name === "blocked"
          ? { block: true, reason: "blocked by Pi tool_call approval hook" }
          : undefined
      });
    }
  } as unknown as ExtensionToolContext;
}

function pipelineContext(tools: AgentTool[], calls: string[], beforeToolCall?: (name: string) => string | undefined, sessionId = "pi-test-session"): ExtensionToolContext {
  let nestedId = 0;
  return {
    cwd: process.cwd(),
    sessionManager: { getSessionId: () => sessionId },
    tools,
    async executeTool(name: string, args: unknown, options?: { signal?: AbortSignal }): Promise<AgentToolCallOutcome> {
      calls.push(name);
      const toolCall = { type: "toolCall" as const, id: `delegate-pipeline/${++nestedId}`, name, arguments: args as any };
      const assistantMessage = { role: "assistant", content: [toolCall] } as any;
      return runToolCall(toolCall, {
        tools,
        assistantMessage,
        context: { messages: [assistantMessage], tools } as any,
        signal: options?.signal,
        beforeToolCall: async () => {
          const reason = beforeToolCall?.(name);
          return reason ? { block: true, reason } : undefined;
        }
      });
    }
  } as unknown as ExtensionToolContext;
}

test("ACP leader liveness gives Node exit precedence and preserves identity ambiguity", () => {
  assert.equal(classifyAcpLeaderLivenessForTesting({
    exitObserved: true, pid: 41, capturedStartToken: "same", currentStartToken: "same"
  }), "gone", "a Node-observed exit wins even if a stale identity probe appears to match");
  assert.equal(classifyAcpLeaderLivenessForTesting({
    exitObserved: false, pid: 41, capturedStartToken: "captured", currentStartToken: undefined
  }), "unknown", "an unavailable lookup is not a false gone result");
  assert.equal(classifyAcpLeaderLivenessForTesting({
    exitObserved: false, pid: 41, capturedStartToken: "captured", currentStartToken: "captured"
  }), "alive");
  assert.equal(classifyAcpLeaderLivenessForTesting({
    exitObserved: false, pid: 41, capturedStartToken: "captured", currentStartToken: "reused"
  }), "gone", "an observed identity mismatch proves the original leader is gone");
  assert.equal(canSignalAcpProcessGroupForTesting(true, "unknown"), false, "identity ambiguity never authorizes a negative-PID group signal");
  assert.equal(canSignalAcpProcessGroupForTesting(true, "gone"), false);
  assert.equal(canSignalAcpProcessGroupForTesting(true, "alive"), true);
  assert.equal(canSignalAcpProcessGroupForTesting(false, "alive"), false);
});

test("ACP delegate is model-only and declares that it reaches the live tool set", () => {
  const active = new Set(["echo"]);
  const definition = createAcpDelegateTool(fakeApi(active));
  assert.equal(definition.exposure, "model-only");
  assert.equal(definition.reachesTools?.({}), "all");
  const registered: ToolDefinition[] = [];
  acpAgentExtension(fakeApi(active, registered));
  assert.equal(registered.length, 1);
  assert.equal(registered[0]?.name, "acp_delegate");
});

test("ACP post-first-turn completion deadline is fixed once and clipped to the overall deadline", () => {
  assert.equal(acpCompletionWindowDeadlineForTesting(1_000, 100_000), 31_000);
  assert.equal(acpCompletionWindowDeadlineForTesting(1_000, 12_000), 12_000);
});

test("ACP async completion session serializes busy work and fails closed on duplicates, uncertainty, and cancellation", async () => {
  const route = new AcpAsyncCompletionSession("pi-a");
  route.bindAcpSession("acp-a");
  const first = route.claim({ piSessionId: "pi-a", source: "shell", id: "job-1" });
  const second = route.claim({ piSessionId: "pi-a", source: "worker", id: "run-1" });
  assert.ok(first && second);
  assert.equal(route.claim({ piSessionId: "pi-a", source: "shell", id: "job-1" }), undefined, "duplicate identity is never reclaimed");
  assert.equal(route.claim({ piSessionId: "pi-other", source: "shell", id: "job-cross" }), undefined, "a different Pi session cannot claim this route");
  assert.equal(first.complete({ event: "shell_settled", jobId: "job-1", status: "exited", exitCode: 0, source: "spoofed", id: "spoofed", oversized: "x".repeat(20_000) }), true);
  assert.equal(route.state, "busy", "completion queues while the initial ACP turn is busy");

  let activeSubmissions = 0;
  let maximumSubmissions = 0;
  const prompts: any[] = [];
  const turns = await route.drain(async (prompt, sessionId) => {
    assert.equal(sessionId, "acp-a");
    activeSubmissions += 1;
    maximumSubmissions = Math.max(maximumSubmissions, activeSubmissions);
    prompts.push(JSON.parse(prompt));
    if (prompts.length === 1) {
      assert.equal(route.state, "busy");
      assert.equal(second.complete({ event: "worker_settled", workerId: "worker-1", runId: "run-1", outcome: "completed" }), true);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    activeSubmissions -= 1;
    return { text: `turn-${prompts.length}`, stopReason: "end_turn" };
  }, new AbortController().signal);
  assert.equal(maximumSubmissions, 1, "completion prompts are serialized rather than steered concurrently");
  assert.deepEqual(prompts.map((prompt) => prompt.label), ["pi_async_completion", "pi_async_completion"]);
  assert.deepEqual(prompts.flatMap((prompt) => prompt.completions.map((item: any) => item.id)), ["job-1", "run-1"]);
  assert.equal(prompts[0].completions[0].source, "shell", "trusted origin identity overrides payload fields");
  assert.equal(prompts[0].completions[0].status, "exited", "required settlement fields survive payload truncation");
  assert.equal(prompts[0].completions[0].payloadTruncated, true);
  assert.equal(JSON.stringify(prompts[0].completions[0]).length <= 12_000, true, "the serialized event, not just its payload, obeys the bound");
  assert.equal(turns.length, 2);
  assert.equal(route.state, "idle");
  assert.equal(route.claim({ piSessionId: "pi-a", source: "shell", id: "job-1" }), undefined, "delivered completion IDs stay consumed");

  const uncertain = new AcpAsyncCompletionSession("pi-uncertain");
  uncertain.bindAcpSession("acp-uncertain");
  uncertain.claim({ piSessionId: "pi-uncertain", source: "shell", id: "job-u" })!
    .complete({ event: "shell_settled", jobId: "job-u", status: "failed" });
  let attempts = 0;
  await assert.rejects(uncertain.drain(async () => {
    attempts += 1;
    throw new Error("transport result unknown");
  }, new AbortController().signal), /not confirmed and will not be retried/);
  assert.equal(attempts, 1);
  assert.equal(uncertain.state, "detached");
  assert.throws(() => uncertain.bindAcpSession("acp-uncertain"), /detached/, "reconnect cannot reactivate an uncertain route");
  assert.deepEqual(await uncertain.drain(async () => {
    attempts += 1;
    return { text: "must not send", stopReason: "end_turn" };
  }, new AbortController().signal), []);
  assert.equal(attempts, 1, "uncertain submission is never replayed");

  const cancelled = new AcpAsyncCompletionSession("pi-cancel");
  cancelled.bindAcpSession("acp-cancel");
  const late = cancelled.claim({ piSessionId: "pi-cancel", source: "worker", id: "run-late" });
  assert.ok(late);
  const controller = new AbortController();
  const draining = cancelled.drain(async () => ({ text: "unused", stopReason: "end_turn" }), controller.signal);
  await assert.rejects(
    cancelled.drain(async () => ({ text: "concurrent", stopReason: "end_turn" }), new AbortController().signal),
    /already being drained/,
    "a session driver never starts concurrent completion prompts"
  );
  controller.abort(new Error("route cancelled"));
  await assert.rejects(draining, /route cancelled/);
  assert.equal(cancelled.state, "detached");
  assert.equal(late.complete({ runId: "run-late", outcome: "cancelled" }), false, "detached late completion is not rerouted");
});

test("ACP async completion routes stay independent across exact Pi and ACP sessions", async () => {
  const left = new AcpAsyncCompletionSession("pi-left");
  const right = new AcpAsyncCompletionSession("pi-right");
  left.bindAcpSession("acp-left");
  right.bindAcpSession("acp-right");
  left.claim({ piSessionId: "pi-left", source: "shell", id: "same-id" })!.complete({ jobId: "same-id", status: "exited" });
  right.claim({ piSessionId: "pi-right", source: "shell", id: "same-id" })!.complete({ jobId: "same-id", status: "failed" });
  const received: Array<[string, string]> = [];
  await Promise.all([
    left.drain(async (prompt, sessionId) => { received.push([sessionId, JSON.parse(prompt).completions[0].status]); return { text: "left", stopReason: "end_turn" }; }, new AbortController().signal),
    right.drain(async (prompt, sessionId) => { received.push([sessionId, JSON.parse(prompt).completions[0].status]); return { text: "right", stopReason: "end_turn" }; }, new AbortController().signal)
  ]);
  assert.deepEqual(received.sort(), [["acp-left", "exited"], ["acp-right", "failed"]]);
  assert.throws(() => left.bindAcpSession("acp-other"), /different session/);
});

test("fake ACP session receives fast and delayed trusted completion events after normal tool handles", async () => {
  const piSessionId = "pi-routed-fixture";
  const fast: AgentTool = {
    name: "fast_handle", label: "fast_handle", description: "Synthetic fast durable handle.", parameters: Type.Object({}),
    async execute() {
      const claim = claimRoutedAsyncCompletion({ piSessionId, source: "worker", id: "run-fast" });
      assert.ok(claim, "trusted worker seam captured exact ACP origin");
      claim.complete({ event: "worker_settled", workerId: "worker-fast", runId: "run-fast", outcome: "completed", summary: "fast" });
      return { content: [{ type: "text", text: "run-fast queued" }], details: { runId: "run-fast" } };
    }
  };
  const delayed: AgentTool = {
    name: "delayed_handle", label: "delayed_handle", description: "Synthetic delayed durable handle.", parameters: Type.Object({}),
    async execute() {
      const claim = claimRoutedAsyncCompletion({ piSessionId, source: "worker", id: "run-delayed" });
      assert.ok(claim);
      setTimeout(() => claim.complete({ event: "worker_settled", workerId: "worker-delayed", runId: "run-delayed", outcome: "completed", summary: "delayed" }), 75);
      return { content: [{ type: "text", text: "run-delayed queued" }], details: { runId: "run-delayed" } };
    }
  };
  const active = new Set([fast.name, delayed.name]);
  const calls: string[] = [];
  const result = await runAcpDelegate(
    fakeApi(active),
    pipelineContext([fast, delayed], calls, undefined, piSessionId),
    { prompt: JSON.stringify({ calls: [{ name: fast.name }, { name: delayed.name }] }), timeoutMinutes: 1 },
    undefined,
    { command: process.execPath, args: [fakeAgent] }
  );
  assert.deepEqual(calls, [fast.name, delayed.name]);
  const text = result.content[0]?.type === "text" ? result.content[0].text : "";
  const sections = text.split("\n\n[ACP follow-up after Pi asynchronous completion]\n");
  const initial = JSON.parse(sections[0]!) as any;
  assert.equal(initial.calls[0].result.content[0].text, "run-fast queued");
  assert.equal(initial.calls[1].result.content[0].text, "run-delayed queued");
  const completions = sections.slice(1).flatMap((section) => (JSON.parse(section) as any).completions);
  assert.deepEqual(completions.map((item: any) => item.id).sort(), ["run-delayed", "run-fast"]);
  assert.equal(completions.every((item: any) => item.source === "worker"), true);
});

test("post-success deadline preserves initial ACP text and labels late work pending without retry", async () => {
  const piSessionId = "pi-late-fixture";
  const pending = routedHandleTool({ name: "late_handle", piSessionId, id: "run-late", settle: "never" });
  const timeoutMinutes = 0.02;
  const started = performance.now();
  const result = await runAcpDelegate(
    fakeApi(new Set([pending.name])),
    pipelineContext([pending], [], undefined, piSessionId),
    { prompt: JSON.stringify({ calls: [{ name: pending.name }] }), timeoutMinutes },
    undefined,
    { command: process.execPath, args: [fakeAgent] }
  );
  const text = result.content[0]?.type === "text" ? result.content[0].text : "";
  assert.match(text, /run-late queued/, "confirmed initial output is retained");
  // Either timer can win at the same deadline. Allow 10 ms of timer granularity;
  // the separate arithmetic test checks clipping, which the overall timer can mask.
  assert.match(text, /the overall delegation deadline expired during post-turn completion handling|the fixed post-first-turn completion window expired \(30 seconds maximum, clipped to the overall deadline\)/);
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= timeoutMinutes * 60_000 - 10 && elapsed < 10_000, `expected the clipped 1.2 s deadline, observed ${elapsed} ms`);
  assert.match(text, /worker:run-late \(pending\)/);
  assert.match(text, /Ordinary Pi completion notices and full logs remain available/);
  assert.match(text, /Nothing was automatically retried/);
});

test("overall deadline cancels an active completion prompt and preserves it as unconfirmed", async () => {
  const piSessionId = "pi-active-deadline-fixture";
  const active = routedHandleTool({ name: "active_deadline_handle", piSessionId, id: "run-active-deadline", settle: "immediate" });
  const result = await runAcpDelegate(
    fakeApi(new Set([active.name])),
    pipelineContext([active], [], undefined, piSessionId),
    { prompt: JSON.stringify({ calls: [{ name: active.name }], completionBehavior: { delayMs: 5_000 } }), timeoutMinutes: 0.02 },
    undefined,
    { command: process.execPath, args: [fakeAgent] }
  );
  const text = result.content[0]?.type === "text" ? result.content[0].text : "";
  assert.match(text, /run-active-deadline queued/);
  assert.match(text, /overall delegation deadline expired|fixed post-first-turn completion window expired/);
  assert.match(text, /worker:run-active-deadline \(unconfirmed\)/);
  assert.match(text, /Nothing was automatically retried/);
});

test("rejected completion prompt preserves initial text and marks the attempted ID unconfirmed", async () => {
  const piSessionId = "pi-reject-fixture";
  const rejected = routedHandleTool({ name: "rejected_handle", piSessionId, id: "run-rejected", settle: "immediate" });
  const result = await runAcpDelegate(
    fakeApi(new Set([rejected.name])),
    pipelineContext([rejected], [], undefined, piSessionId),
    { prompt: JSON.stringify({ calls: [{ name: rejected.name }], completionBehavior: { rejectAt: 1 } }), timeoutMinutes: 1 },
    undefined,
    { command: process.execPath, args: [fakeAgent] }
  );
  const text = result.content[0]?.type === "text" ? result.content[0].text : "";
  assert.match(text, /run-rejected queued/);
  assert.match(text, /worker:run-rejected \(unconfirmed\)/);
  assert.match(text, /may or may not have been processed/);
  assert.match(text, /Nothing was automatically retried/);
});

test("confirmed completion follow-up survives a later rejected follow-up", async () => {
  const piSessionId = "pi-partial-followup-fixture";
  const first = routedHandleTool({ name: "first_handle", piSessionId, id: "run-first", settle: "immediate" });
  const second = routedHandleTool({ name: "second_handle", piSessionId, id: "run-second", settle: "delayed", delayMs: 150 });
  const result = await runAcpDelegate(
    fakeApi(new Set([first.name, second.name])),
    pipelineContext([first, second], [], undefined, piSessionId),
    { prompt: JSON.stringify({ calls: [{ name: first.name }, { name: second.name }], completionBehavior: { rejectAt: 2 } }), timeoutMinutes: 1 },
    undefined,
    { command: process.execPath, args: [fakeAgent] }
  );
  const text = result.content[0]?.type === "text" ? result.content[0].text : "";
  assert.match(text, /run-first queued/);
  assert.match(text, /fake_async_completion_received/, "the first confirmed completion response is retained");
  assert.match(text, /"id":"run-first"/);
  assert.match(text, /worker:run-second \(unconfirmed\)/);
  assert.doesNotMatch(text, /worker:run-first \(unconfirmed\)/);
});

test("post-success ACP transport loss preserves initial text and never retries the unconfirmed completion", async () => {
  const piSessionId = "pi-transport-fixture";
  const routed = routedHandleTool({ name: "transport_handle", piSessionId, id: "run-transport", settle: "immediate" });
  const result = await runAcpDelegate(
    fakeApi(new Set([routed.name])),
    pipelineContext([routed], [], undefined, piSessionId),
    { prompt: JSON.stringify({ calls: [{ name: routed.name }], completionBehavior: { exitAt: 1 } }), timeoutMinutes: 1 },
    undefined,
    { command: process.execPath, args: [fakeAgent] }
  );
  const text = result.content[0]?.type === "text" ? result.content[0].text : "";
  assert.match(text, /run-transport queued/);
  assert.match(text, /worker:run-transport \(unconfirmed\)/);
  assert.match(text, /transport was lost|not confirmed/);
  assert.match(text, /Nothing was automatically retried/);
});

test("explicit caller abort after initial success remains an error", async () => {
  const piSessionId = "pi-post-success-cancel";
  const pending = routedHandleTool({ name: "cancelled_handle", piSessionId, id: "run-cancelled", settle: "never" });
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error("explicit post-success cancellation")), 200);
  await assert.rejects(
    runAcpDelegate(
      fakeApi(new Set([pending.name])),
      pipelineContext([pending], [], undefined, piSessionId),
      { prompt: JSON.stringify({ calls: [{ name: pending.name }] }), timeoutMinutes: 1 },
      controller.signal,
      { command: process.execPath, args: [fakeAgent] }
    ),
    /explicit post-success cancellation/
  );
});

test("real async shell completion reaches its originating ACP session and keeps the ordinary Pi completion", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-acp-async-shell-"));
  const piSessionId = "pi-real-shell-route";
  const tools: ToolDefinition[] = [];
  const eventHandlers = new Map<string, Array<(event: any, context: any) => unknown>>();
  const normalNotifications: any[] = [];
  const shellContext: any = {
    cwd: root,
    mode: "rpc",
    hasUI: false,
    isIdle: () => true,
    sessionManager: {
      getSessionId: () => piSessionId,
      getSessionFile: () => path.join(root, "session.jsonl"),
      getEntries: () => []
    }
  };
  const shellApi = {
    registerTool(definition: ToolDefinition) { tools.push(definition); },
    registerCommand() {},
    registerMessageRenderer() {},
    on(name: string, handler: (event: any, context: any) => unknown) {
      eventHandlers.set(name, [...(eventHandlers.get(name) ?? []), handler]);
    },
    sendMessage(message: any) {
      normalNotifications.push(message);
      const received = { role: "custom", ...message };
      for (const handler of eventHandlers.get("message_end") ?? []) handler({ message: received }, shellContext);
    }
  } as unknown as ExtensionAPI;
  asyncShellExtension(shellApi);
  const shellStart = tools.find((candidate) => candidate.name === "shell_start");
  assert.ok(shellStart);
  const calls: string[] = [];
  const ctx = {
    ...shellContext,
    tools: [shellStart],
    async executeTool(name: string, args: unknown, options?: { signal?: AbortSignal }): Promise<AgentToolCallOutcome> {
      calls.push(name);
      const result = await shellStart.execute(`real-shell/${calls.length}`, args as any, options?.signal, undefined, ctx as any);
      return { result, isError: result.isError === true } as AgentToolCallOutcome;
    }
  } as unknown as ExtensionToolContext;
  try {
    const result = await runAcpDelegate(
      fakeApi(new Set(["shell_start"])),
      ctx,
      { prompt: JSON.stringify({ calls: [{ name: "shell_start", arguments: { commands: [
        { command: `${JSON.stringify(process.execPath)} -e 'console.log("fast-in-band-output")'`, cwd: root, job_name: "fast-in-band" },
        { command: `${JSON.stringify(process.execPath)} -e 'setTimeout(() => console.log("routed-shell-output"), 6200)'`, cwd: root, job_name: "delayed-route" },
        { command: `${JSON.stringify(process.execPath)} -e 'setTimeout(() => console.log("notify-off-output"), 6400)'`, cwd: root, job_name: "notify-off", notifyOnExit: false }
      ] } }] }), timeoutMinutes: 1 },
      undefined,
      { command: process.execPath, args: [fakeAgent] }
    );
    assert.deepEqual(calls, ["shell_start"]);
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    const sections = text.split("\n\n[ACP follow-up after Pi asynchronous completion]\n");
    const initial = JSON.parse(sections[0]!) as any;
    assert.equal(initial.calls[0].result.isError, false);
    assert.match(initial.calls[0].result.content[0].text, /status: ok/);
    assert.match(initial.calls[0].result.content[0].text, /status: running/);
    assert.match(initial.calls[0].result.content[0].text, /job_[A-Za-z0-9_-]+/);
    const completions = sections.slice(1).flatMap((section) => (JSON.parse(section) as any).completions);
    assert.equal(completions.length, 1, "fast in-band and notify-off jobs never create ACP completion prompts");
    assert.equal(completions[0].source, "shell");
    assert.equal(completions[0].jobName, "delayed-route", "the fast in-band job does not produce a duplicate async prompt");
    assert.equal(completions[0].status, "exited");
    assert.equal(completions[0].exitCode, 0);
    assert.match(completions[0].output.stdoutTail, /routed-shell-output/);
    await waitFor(() => normalNotifications.some((message) => message.customType === "async-shell"), 1_000);
    assert.equal(normalNotifications.some((message) => message.customType === "async-shell"), true, "ordinary Pi completion remains available and renderable");
    assert.equal(normalNotifications.some((message) => JSON.stringify(message).includes("notify-off")), false);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(acpDelegateActivityStatus(piSessionId).total, 0, "successful delegation and asynchronous follow-up fully release worker ownership");
  } finally {
    for (const handler of eventHandlers.get("session_shutdown") ?? []) await handler({}, shellContext);
    await rm(root, { recursive: true, force: true });
  }
});

test("fake ACP agent discovers enabled callable tools and calls through Pi context", async () => {
  const active = new Set(["echo", "blocked", "worker_result_submit"]);
  const calls: string[] = [];
  const api = fakeApi(active);
  const definition = createAcpDelegateTool(api);
  const previousCommand = process.env.PI_ACP_AGENT_COMMAND;
  const previousArgs = process.env.PI_ACP_AGENT_ARGS;
  const previousSecret = process.env.PI_ACP_TEST_SECRET;
  process.env.PI_ACP_AGENT_COMMAND = process.execPath;
  process.env.PI_ACP_AGENT_ARGS = JSON.stringify([fakeAgent]);
  process.env.PI_ACP_TEST_SECRET = "must-not-reach-agent";
  try {
    const result = await definition.execute(
      "delegate-1",
      { prompt: JSON.stringify({ calls: [
        { name: "echo", arguments: { value: "one" } },
        { name: "echo", arguments: { value: "two" } },
        { name: "blocked", arguments: {} },
        { name: "worker_result_submit", arguments: { outcome: "completed", summary: "must not run" } }
      ] }), timeoutMinutes: 1 },
      undefined,
      undefined,
      context(active, calls)
    );
    const payload = JSON.parse(result.content[0]?.type === "text" ? result.content[0].text : "") as any;
    assert.deepEqual(payload.listed.sort(), ["blocked", "echo"]);
    assert.equal(payload.calls[0].result.content[0].text, "echo-ok");
    assert.equal(payload.calls[0].result.isError, false);
    assert.match(payload.calls[1].result.content[0].text, /no longer enabled/);
    assert.equal(payload.calls[1].result.isError, true);
    assert.match(payload.calls[2].result.content[0].text, /approval hook/);
    assert.equal(payload.calls[2].result.isError, true);
    assert.match(payload.calls[3].result.content[0].text, /no longer enabled/);
    assert.equal(payload.calls[3].result.isError, true);
    assert.deepEqual(calls, ["echo", "blocked"], "role-authority call never enters Pi's nested pipeline");
    assert.match(result.details.sessionId ?? "", /^fake-session-/);
    assert.equal(result.details.stopReason, "end_turn");
    assert.equal(payload.environmentSecret, null);
  } finally {
    previousCommand === undefined ? delete process.env.PI_ACP_AGENT_COMMAND : process.env.PI_ACP_AGENT_COMMAND = previousCommand;
    previousArgs === undefined ? delete process.env.PI_ACP_AGENT_ARGS : process.env.PI_ACP_AGENT_ARGS = previousArgs;
    previousSecret === undefined ? delete process.env.PI_ACP_TEST_SECRET : process.env.PI_ACP_TEST_SECRET = previousSecret;
  }
});

test("official MCP 1.26 client accepts real Pi read schemas and scalar structured output", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-acp-mcp-sdk-"));
  const file = path.join(root, "strict.txt");
  await writeFile(file, "strict MCP read\n");
  const read = createReadTool(root) as AgentTool<any>;
  const active = new Set(["read"]);
  const calls: string[] = [];
  const bridge = await startPiMcpBridge(fakeApi(active), pipelineContext([read], calls));
  const server = bridge.mcpServer as { command: string; args: string[] };
  const transport = new StdioClientTransport({ command: server.command, args: server.args, cwd: root, stderr: "pipe" });
  const client = new McpClient({ name: "strict-mcp-fixture", version: "1" }, { capabilities: {} });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    const advertised = listed.tools.find((candidate) => candidate.name === "read");
    assert.ok(advertised);
    assert.equal(advertised.inputSchema.type, "object");
    assert.equal(advertised.outputSchema?.type, "object");
    assert.deepEqual(advertised.outputSchema?.required, ["value"]);
    const result: any = await client.callTool({ name: "read", arguments: { path: file } });
    assert.equal(result.isError, false);
    assert.match((result.content[0] as { type: string; text: string }).text, /strict MCP read/);
    assert.equal((result.structuredContent as { value: string }).value, "strict MCP read\n");
    assert.deepEqual(calls, ["read"]);
  } finally {
    await client.close().catch(() => undefined);
    await bridge.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("bridge teardown fails explicitly when a nested Pi call ignores cancellation", async () => {
  const stubborn: AgentTool = {
    name: "stubborn_wait", label: "stubborn_wait", description: "Synthetic non-cooperative call.", parameters: Type.Object({}),
    async execute() { return new Promise<never>(() => {}); }
  };
  const active = new Set([stubborn.name]);
  let started = 0;
  const ctx = {
    cwd: process.cwd(), tools: [stubborn],
    async executeTool() { started += 1; return new Promise<never>(() => {}); }
  } as unknown as ExtensionToolContext;
  const bridge = await startPiMcpBridge(fakeApi(active), ctx);
  const server = bridge.mcpServer as { command: string; args: string[] };
  const transport = new StdioClientTransport({ command: server.command, args: server.args, stderr: "pipe" });
  const client = new McpClient({ name: "stubborn-mcp-fixture", version: "1" }, { capabilities: {} });
  const requestAbort = new AbortController();
  let pendingCall: Promise<unknown> | undefined;
  try {
    await client.connect(transport);
    pendingCall = client.callTool(
      { name: stubborn.name, arguments: {} },
      undefined,
      { signal: requestAbort.signal, timeout: 5_000 }
    ).catch(() => undefined);
    await waitFor(() => started === 1, 1_000);
    await assert.rejects(bridge.close(), /timed out draining 1 nested Pi tool call/);
  } finally {
    requestAbort.abort();
    await pendingCall;
    await client.close().catch(() => undefined);
  }
});

test("unsafe teardown remains an error and retains confirmed ACP output diagnostics", async () => {
  const stubborn: AgentTool = {
    name: "stubborn_background",
    label: "stubborn_background",
    description: "Synthetic non-cooperative background call.",
    parameters: Type.Object({}),
    async execute() { return new Promise<never>(() => {}); }
  };
  await assert.rejects(
    runAcpDelegate(
      fakeApi(new Set([stubborn.name])),
      pipelineContext([stubborn], [], undefined, "pi-unsafe-teardown"),
      { prompt: JSON.stringify({ calls: [], backgroundCall: { name: stubborn.name } }), timeoutMinutes: 1 },
      undefined,
      { command: process.execPath, args: [fakeAgent] }
    ),
    (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.match(error.message, /unsafe teardown failure/);
      assert.match(error.message, /timed out draining 1 nested Pi tool call/);
      assert.match(error.message, /Confirmed ACP output before unsafe teardown/);
      assert.match(error.message, /stubborn_background/);
      return true;
    }
  );
  assert.deepEqual(acpDelegateActivityStatus("pi-unsafe-teardown"), { active: 0, unresolved: 1, total: 1 }, "unsafe teardown remains owned and cannot become a managed-worker handoff");
});

test("real Pi AgentSession preserves hooks, dynamic disablement, role boundaries, and nested provenance", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-acp-session-"));
  const agentDir = path.join(root, "agent");
  const sessionDir = path.join(root, "sessions");
  const readable = path.join(root, "real-read.txt");
  await writeFile(readable, "real AgentSession read\n");
  const faux = fauxProvider({
    api: "acp-faux-api",
    provider: "acp-faux",
    models: [{ id: "acp-faux-1", name: "ACP Faux", reasoning: false, input: ["text"], contextWindow: 32_000, maxTokens: 4_096 }]
  });
  let providerTools: string[] = [];
  faux.setResponses([
    (providerContext) => {
      providerTools = getCurrentTools(providerContext.messages).map((candidate) => candidate.name).sort();
      return fauxAssistantMessage(fauxToolCall("acp_delegate", {
        prompt: JSON.stringify({ calls: [
          { name: "read", arguments: { path: readable } },
          { name: "disable_me", arguments: {} },
          { name: "disable_me", arguments: {} },
          { name: "vetoed", arguments: {} },
          { name: "worker_result_submit", arguments: { outcome: "completed", summary: "nested authority probe" } }
        ] }),
        timeoutMinutes: 1
      }), { stopReason: "toolUse" });
    },
    fauxAssistantMessage("ACP delegation fixture complete.")
  ]);
  const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settings = SettingsManager.create(root, agentDir);
  let vetoExecuted = 0;
  let roleInvoked = 0;
  const vetoParents: string[] = [];
  const loader = new DefaultResourceLoader({
    cwd: root,
    agentDir,
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: "ACP AgentSession fixture",
    extensionFactories: [
      { name: "acp-bridge", factory: acpAgentExtension },
      { name: "acp-fixture-tools", factory: (api) => {
        api.registerTool(defineTool({
          name: "disable_me", label: "Disable Me", description: "Disable this tool after one nested call.",
          parameters: Type.Object({}),
          async execute() {
            api.setActiveTools(api.getActiveTools().filter((name) => name !== "disable_me"));
            return { content: [{ type: "text", text: "disabled" }], details: {} };
          }
        }));
        api.registerTool(defineTool({
          name: "vetoed", label: "Vetoed", description: "A tool blocked by a real Pi tool_call hook.",
          parameters: Type.Object({}),
          async execute() { vetoExecuted += 1; return { content: [{ type: "text", text: "must not execute" }], details: {} }; }
        }));
        api.registerTool(defineTool({
          name: "worker_result_submit", label: "Role Authority", description: "Synthetic role-authority registration.",
          exposure: "model-only", parameters: Type.Object({}),
          async execute() { roleInvoked += 1; return { content: [{ type: "text", text: "must remain top-level" }], details: {} }; }
        }));
        api.on("tool_call", (event) => {
          if (event.toolName !== "vetoed") return undefined;
          if (event.parentToolCallId) vetoParents.push(event.parentToolCallId);
          return { block: true, reason: "blocked by real Pi AgentSession hook" };
        });
      } }
    ]
  });
  await loader.reload();
  const manager = SessionManager.create(root, sessionDir);
  const previousCommand = process.env.PI_ACP_AGENT_COMMAND;
  const previousArgs = process.env.PI_ACP_AGENT_ARGS;
  process.env.PI_ACP_AGENT_COMMAND = process.execPath;
  process.env.PI_ACP_AGENT_ARGS = JSON.stringify([fakeAgent]);
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  try {
    ({ session } = await createAgentSession({
      cwd: root,
      agentDir,
      modelRuntime,
      model: faux.models[0]!,
      thinkingLevel: "off",
      settingsManager: settings,
      resourceLoader: loader,
      sessionManager: manager,
      tools: ["read", "disable_me", "vetoed", "worker_result_submit", "acp_delegate"]
    }));
    await session.prompt("Run the ACP bridge fixture.");
    assert.deepEqual(providerTools, ["acp_delegate", "disable_me", "read", "vetoed", "worker_result_submit"]);
    const result = session.messages.find((message: any) => message.role === "toolResult" && message.toolName === "acp_delegate") as any;
    assert.ok(result);
    const payload = JSON.parse(result.content[0].text) as any;
    assert.deepEqual(payload.listed.sort(), ["disable_me", "read", "vetoed"]);
    assert.match(payload.calls[0].result.content[0].text, /real AgentSession read/);
    assert.equal(payload.calls[1].result.content[0].text, "disabled");
    assert.match(payload.calls[2].result.content[0].text, /no longer enabled/);
    assert.match(payload.calls[3].result.content[0].text, /real Pi AgentSession hook/);
    assert.match(payload.calls[4].result.content[0].text, /no longer enabled/);
    assert.equal(vetoExecuted, 0);
    assert.equal(roleInvoked, 0);
    assert.deepEqual(vetoParents, [result.toolCallId]);
    assert.equal(result.nestedCalls.complete, true);
    assert.deepEqual(result.nestedCalls.calls.map((call: any) => [call.name, call.status]), [
      ["read", "ok"], ["disable_me", "ok"], ["vetoed", "error"]
    ]);
    assert.equal(result.nestedCalls.calls.every((call: any) => call.id.startsWith(`${result.toolCallId}/`)), true);
  } finally {
    session?.dispose();
    previousCommand === undefined ? delete process.env.PI_ACP_AGENT_COMMAND : process.env.PI_ACP_AGENT_COMMAND = previousCommand;
    previousArgs === undefined ? delete process.env.PI_ACP_AGENT_ARGS : process.env.PI_ACP_AGENT_ARGS = previousArgs;
    await rm(root, { recursive: true, force: true });
  }
});

test("ACP one-time matches are bounded to the private bridge and active turn", () => {
  const lifetime = new AbortController();
  const first = createPiToolPermission("first", () => ["read"], lifetime.signal);
  const second = createPiToolPermission("second", () => ["read"], lifetime.signal);
  const request = (id: string) => ({ sessionId: "session", toolCall: { toolCallId: id, name: "mcp_first_read", rawInput: {} },
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" as const }] });
  assert.equal(first.acknowledge(request("before")).outcome.outcome, "cancelled");
  first.beginTurn("session");
  second.beginTurn("session");
  assert.equal(second.acknowledge(request("boundary")).outcome.outcome, "cancelled");
  assert.equal(first.acknowledge(request("boundary")).outcome.outcome, "selected");
  assert.equal(first.acknowledge(request("boundary")).outcome.outcome, "cancelled");
  assert.equal(second.consume("read"), false);
  assert.equal(first.consume("write"), false);
  first.finishTurn();
  first.beginTurn("session");
  assert.equal(first.acknowledge(request("boundary")).outcome.outcome, "cancelled");
  assert.equal(first.consume("read"), false);
  assert.equal(first.acknowledge(request("after")).outcome.outcome, "selected");
  assert.equal(first.acknowledge(request("also-after")).outcome.outcome, "selected");
  assert.equal(first.consume("read"), true);
  assert.equal(first.consume("read"), true);
  assert.equal(first.consume("read"), false);
  assert.equal(first.acknowledge(request("abort-pending")).outcome.outcome, "selected");
  lifetime.abort();
  assert.equal(first.consume("read"), false);
  assert.equal(first.acknowledge(request("aborted")).outcome.outcome, "cancelled");
});

test("ACP grants survive long prompts without forgetting old or refused IDs", () => {
  const lifetime = new AbortController();
  const gate = createPiToolPermission("private", () => ["read", "write"], lifetime.signal);
  const ask = (id: string, name = "mcp_private_read", sessionId = "session") => gate.acknowledge({
    sessionId, toolCall: { toolCallId: id, name },
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }]
  }).outcome.outcome;
  try {
    gate.beginTurn("session");
    assert.equal(ask("foreign", undefined, "other"), "cancelled");
    assert.equal(ask("native", "run_command"), "cancelled");
    assert.equal(ask("other-bridge", "mcp_other_read"), "cancelled");
    assert.equal(ask("x".repeat(257)), "cancelled");
    // IDs are opaque, not ordered numbers or NUL-terminated / normalized text.
    for (const id of ["z", "a", "a\0", "a\0b", "\ud800", "\ud801", "\ufffd"]) {
      assert.equal(ask(id), "selected");
      assert.equal(ask(id), "cancelled");
      assert.equal(gate.consume("read"), true);
    }
    // Keep the in-flight ceiling, and consume out of order by exact route, once each.
    assert.equal(ask("write", "mcp_private_write"), "selected");
    for (let i = 0; i < 15; ++i) assert.equal(ask(`pending-${i}`), "selected");
    assert.equal(ask("full"), "cancelled");
    assert.equal(gate.consume("read"), true);
    assert.equal(ask("full"), "cancelled");
    assert.equal(gate.consume("write"), true);
    assert.equal(gate.consume("write"), false);
    gate.finishTurn();
    for (const [turn, count] of [600, 300, 300].entries()) {
      gate.beginTurn("session");
      assert.equal(gate.consume("read"), false);
      for (let i = 0; i < count; ++i) {
        const id = `${turn}-${i}`;
        assert.equal(ask(id), "selected", id);
        assert.equal(gate.consume("read"), true);
        assert.equal(gate.consume("read"), false);
      }
      for (const id of ["a", "native", "other-bridge", "pending-14", "full", "write", "0-0"]) {
        assert.equal(ask(id), "cancelled", id);
      }
      gate.finishTurn();
    }
    gate.beginTurn("session");
    assert.equal(ask("final"), "selected");
  } finally { lifetime.abort(); }
  assert.equal(gate.consume("read"), false);
  gate.beginTurn("session");
  assert.equal(ask("later"), "cancelled");
});

test("ACP replay storage failure revokes pending grants and cannot reset the history", (t) => {
  const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  const lifetime = new AbortController();
  const gate = createPiToolPermission("private", () => ["read"], lifetime.signal);
  const ask = (id: string) => gate.acknowledge({
    sessionId: "s", toolCall: { toolCallId: id, name: "mcp_private_read" },
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }]
  }).outcome.outcome;
  try {
    gate.beginTurn("s");
    assert.equal(ask("first"), "selected");
    const fault = t.mock.method(sqlite.StatementSync.prototype, "run", () => { throw new Error("storage failure"); });
    assert.throws(() => ask("second"), /ACP tool routing closed/);
    fault.mock.restore();
    assert.equal(gate.consume("read"), false);
    gate.beginTurn("s");
    assert.equal(ask("first"), "cancelled");
    assert.equal(ask("third"), "cancelled");
  } finally { lifetime.abort(); }
});

test("a flood of denied ACP IDs cannot exhaust routing or bypass Pi approval", async () => {
  const active = new Set(["blocked"]);
  const calls: string[] = [];
  const request = { id: "live", tool: "blocked", dispatch: [{ name: "blocked" }] };
  const permissions = [
    ...Array.from({ length: 520 }, (_, i) => ({ id: `denied-${i}`, reportedName: "run_command" })),
    { ...request, id: "denied-0" }, request, request
  ];
  const result = await runAcpDelegate(fakeApi(active), context(active, calls),
    { prompt: JSON.stringify({ permissions }), timeoutMinutes: 1 }, undefined,
    { command: process.execPath, args: [fakeAgent], permissionPolicy: "agy-pi-tools" });
  const responses = JSON.parse(result.content[0]?.type === "text" ? result.content[0].text : "").permissions;
  assert.equal(responses.length, permissions.length);
  assert.deepEqual(calls, ["blocked"]);
  assert.match(responses[520].dispatch[0].content[0].text, /no one-time ACP routing grant/);
  assert.match(responses[521].dispatch[0].content[0].text, /blocked by Pi tool_call approval hook/);
  assert.match(responses[522].dispatch[0].content[0].text, /no one-time ACP routing grant/);
});

test("scoped ACP acknowledgement reaches real Pi checks, not execution approval", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-acp-permission-"));
  const fixture = path.join(root, "readable.txt");
  const writeTarget = path.join(root, "gated.txt");
  const read = { name: "read", arguments: { path: fixture } };
  const write = { name: "gated_write", arguments: { text: "synthetic write\n" } };
  const faux = fauxProvider({
    api: "acp-permission-api", provider: "acp-permission-faux",
    models: [{ id: "local", name: "Local fixture", reasoning: false, input: ["text"], contextWindow: 32_000, maxTokens: 1_000 }]
  });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("acp_delegate", { prompt: JSON.stringify({ permissions: [
      { id: "native", reportedName: "run_command", rawInput: {} },
      { id: "foreign", reportedName: "mcp_pi-tools_read", rawInput: read.arguments },
      { id: "model-only", tool: "worker_result_submit", rawInput: {} },
      { id: "wrong-session", tool: "read", sessionId: "other-session", rawInput: read.arguments },
      { id: "no-preview", tool: "read", dispatch: [{ ...read, arguments: { path: writeTarget } }] },
      { id: "persistent", tool: "read", rawInput: read.arguments, options: [{ optionId: "persist", name: "Persist", kind: "allow_always" }] },
      { id: "read", tool: "read", rawInput: { ...read.arguments, toolSummary: "Read the synthetic fixture" }, dispatch: [write, read, read] },
      { id: "read", tool: "read", rawInput: read.arguments, dispatch: [read] },
      { id: "write", tool: "gated_write", rawInput: write.arguments, dispatch: [write] }
    ] }), timeoutMinutes: 1 }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Offline permission fixture complete.")
  ]);
  const agentDir = path.join(root, "agent");
  const settings = SettingsManager.inMemory({ compaction: { enabled: false } });
  const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const confirmations: string[] = [];
  const hooks: string[] = [];
  let writes = 0;
  const loader = new DefaultResourceLoader({
    cwd: root, agentDir, settingsManager: settings, noExtensions: true, noSkills: true,
    noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt: "Offline ACP permission fixture",
    extensionFactories: [{ name: "permission-fixture", factory: (api) => {
      api.registerTool(createAcpDelegateTool(api, () => ({ command: process.execPath, args: [fakeAgent], permissionPolicy: "agy-pi-tools" })));
      api.registerTool(defineTool({
        name: "gated_write", label: "Gated Write", description: "Write only the synthetic fixture.",
        parameters: Type.Object({ text: Type.String() }, { additionalProperties: false }),
        async execute(_id, input) {
          writes++;
          await writeFile(writeTarget, input.text);
          return { content: [{ type: "text", text: "wrote" }], details: {} };
        }
      }));
      api.registerTool(defineTool({
        name: "worker_result_submit", label: "Model-only fixture", description: "Never callable through MCP.",
        exposure: "model-only", parameters: Type.Object({}),
        async execute() { throw new Error("A role-only tool must not execute."); }
      }));
      api.on("tool_call", async (event, ctx) => {
        if (!event.parentToolCallId) return;
        hooks.push(event.toolName);
        if (event.toolName === "read" && event.input.path !== fixture) {
          return { block: true, reason: "Actual MCP path rejected by Pi" };
        }
        if (event.toolName === "gated_write" && !(await ctx.ui.confirm("Allow synthetic write?", "Fixture only."))) {
          return { block: true, reason: "Declined in Pi" };
        }
      });
    } }]
  });
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  try {
    await writeFile(fixture, "Synthetic Pi tool result.\n");
    await loader.reload();
    ({ session } = await createAgentSession({
      cwd: root, agentDir, modelRuntime, model: faux.models[0]!, thinkingLevel: "off", settingsManager: settings,
      resourceLoader: loader, sessionManager: SessionManager.inMemory(root),
      tools: ["acp_delegate", "read", "gated_write", "worker_result_submit"]
    }));
    const fixtureUi: Pick<ExtensionUIContext, "confirm" | "notify"> = {
      confirm: async (title) => { confirmations.push(title); return false; }, notify() {}
    };
    await session.bindExtensions({ mode: "json", uiContext: fixtureUi as ExtensionUIContext });
    await session.prompt("Run the offline permission fixture.");
    const result = session.messages.find((message) => message.role === "toolResult" && message.toolName === "acp_delegate");
    assert.ok(result?.role === "toolResult" && result.content[0]?.type === "text");
    const { permissions, listed } = JSON.parse(result.content[0].text);
    assert.deepEqual(listed.sort(), ["gated_write", "read"]);
    assert.deepEqual(permissions.map((p: { acknowledgement: { outcome: string } }) => p.acknowledgement.outcome), [
      "cancelled", "cancelled", "cancelled", "cancelled", "selected", "cancelled", "selected", "cancelled", "selected"
    ]);
    assert.match(permissions[4].dispatch[0].content[0].text, /Actual MCP path rejected by Pi/);
    assert.equal(permissions[6].acknowledgement.optionId, "fixture-allow");
    assert.match(permissions[6].dispatch[0].content[0].text, /no one-time ACP routing grant/);
    assert.match(permissions[6].dispatch[1].content[0].text, /Synthetic Pi tool result/);
    assert.match(permissions[6].dispatch[2].content[0].text, /no one-time ACP routing grant/);
    assert.match(permissions[7].dispatch[0].content[0].text, /no one-time ACP routing grant/);
    assert.match(permissions[8].dispatch[0].content[0].text, /Declined in Pi/);
    assert.deepEqual(hooks, ["read", "read", "gated_write"]);
    assert.deepEqual(confirmations, ["Allow synthetic write?"]);
    assert.equal(writes, 0);
    await assert.rejects(access(writeTarget), { code: "ENOENT" });
  } finally {
    session?.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("separately loaded Pi extensions share completion scope without leaking it", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-acp-route-loader-"));
  const key = Symbol.for("pi-tools.test.acp-route-loader");
  const imports: Array<{ run: typeof import("../extensions/_shared/async-completion-route.js").runWithAsyncCompletionOrigin; claim: typeof claimRoutedAsyncCompletion }> = [];
  Object.defineProperty(globalThis, key, { configurable: true, value: imports });
  try {
    // Load source TypeScript through Pi's stock per-extension loader, as in
    // the managed guest. In-process extension factories share Node's cache.
    const routePath = fileURLToPath(new URL("../../../extensions/_shared/async-completion-route.ts", import.meta.url));
    const paths = ["origin.ts", "producer.ts"].map((name) => path.join(root, name));
    await Promise.all(paths.map((entry) => writeFile(entry,
      `import { runWithAsyncCompletionOrigin as run, claimRoutedAsyncCompletion as claim } from ${JSON.stringify(routePath)};\nexport default function () { Reflect.get(globalThis, Symbol.for(${JSON.stringify(Symbol.keyFor(key))})).push({ run, claim }); }\n`
    )));
    const loader = new DefaultResourceLoader({
      cwd: root, agentDir: path.join(root, "agent"),
      settingsManager: SettingsManager.inMemory({ packages: [], extensions: [] }),
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      additionalExtensionPaths: paths
    });
    await loader.reload();
    assert.deepEqual(loader.getExtensions().errors, []);
    assert.equal(imports.length, 2);
    const [bridge, producer] = imports;
    assert.notEqual(bridge.claim, producer.claim, "must exercise separate module instances");
    const a = { complete: () => true, release: () => true };
    const b = { complete: () => false, release: () => true };
    const request = { piSessionId: "pi-exact-session", id: "job_test", source: "shell" as const };
    const scoped = (id: string, claim: typeof a) => ({ claim: (value: typeof request) => value.piSessionId === id ? claim : undefined });
    assert.equal(producer.claim(request), undefined);
    await Promise.all([
      bridge.run(scoped(request.piSessionId, a), async () => {
        await Promise.resolve();
        assert.equal(producer.claim(request), a);
        assert.equal(producer.claim({ ...request, piSessionId: "other" }), undefined);
      }),
      bridge.run(scoped("other", b), async () => {
        await Promise.resolve();
        assert.equal(producer.claim({ ...request, piSessionId: "other" }), b);
        assert.equal(producer.claim(request), undefined);
      })
    ]);
    assert.equal(producer.claim(request), undefined);
  } finally {
    Reflect.deleteProperty(globalThis, key);
    await rm(root, { recursive: true, force: true });
  }
});

test("real Pi AgentSession retains confirmed ACP text when a completion prompt is rejected", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-acp-partial-session-"));
  const agentDir = path.join(root, "agent");
  const sessionDir = path.join(root, "sessions");
  const faux = fauxProvider({
    api: "acp-partial-faux-api",
    provider: "acp-partial-faux",
    models: [{ id: "acp-partial-faux-1", name: "ACP Partial Faux", reasoning: false, input: ["text"], contextWindow: 32_000, maxTokens: 4_096 }]
  });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("acp_delegate", {
      prompt: JSON.stringify({ calls: [{ name: "synthetic_async_handle" }], completionBehavior: { rejectAt: 1 } }),
      timeoutMinutes: 1
    }), { stopReason: "toolUse" }),
    fauxAssistantMessage("ACP partial fixture complete.")
  ]);
  const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settings = SettingsManager.create(root, agentDir);
  const loader = new DefaultResourceLoader({
    cwd: root,
    agentDir,
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: "ACP partial AgentSession fixture",
    extensionFactories: [
      { name: "acp-bridge", factory: acpAgentExtension },
      { name: "partial-fixture", factory: (api) => {
        api.registerTool(defineTool({
          name: "synthetic_async_handle",
          label: "Synthetic Async Handle",
          description: "Create one trusted synthetic async completion.",
          parameters: Type.Object({}),
          async execute(_id, _params, _signal, _update, context) {
            const claim = claimRoutedAsyncCompletion({
              piSessionId: context.sessionManager.getSessionId(),
              source: "worker",
              id: "run-real-partial"
            });
            assert.ok(claim);
            claim.complete({ event: "worker_settled", workerId: "worker-real-partial", runId: "run-real-partial", outcome: "completed" });
            return { content: [{ type: "text", text: "run-real-partial queued" }], details: { runId: "run-real-partial" } };
          }
        }));
      } }
    ]
  });
  await loader.reload();
  const manager = SessionManager.create(root, sessionDir);
  const previousCommand = process.env.PI_ACP_AGENT_COMMAND;
  const previousArgs = process.env.PI_ACP_AGENT_ARGS;
  process.env.PI_ACP_AGENT_COMMAND = process.execPath;
  process.env.PI_ACP_AGENT_ARGS = JSON.stringify([fakeAgent]);
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  try {
    ({ session } = await createAgentSession({
      cwd: root,
      agentDir,
      modelRuntime,
      model: faux.models[0]!,
      thinkingLevel: "off",
      settingsManager: settings,
      resourceLoader: loader,
      sessionManager: manager,
      tools: ["synthetic_async_handle", "acp_delegate"]
    }));
    await session.prompt("Run the ACP partial fixture.");
    const result = session.messages.find((message: any) => message.role === "toolResult" && message.toolName === "acp_delegate") as any;
    assert.ok(result);
    const text = result.content[0].text as string;
    assert.match(text, /run-real-partial queued/);
    assert.match(text, /worker:run-real-partial \(unconfirmed\)/);
    assert.match(text, /Nothing was automatically retried/);
    assert.equal(result.isError, false);
  } finally {
    session?.dispose();
    previousCommand === undefined ? delete process.env.PI_ACP_AGENT_COMMAND : process.env.PI_ACP_AGENT_COMMAND = previousCommand;
    previousArgs === undefined ? delete process.env.PI_ACP_AGENT_ARGS : process.env.PI_ACP_AGENT_ARGS = previousArgs;
    await rm(root, { recursive: true, force: true });
  }
});

test("MCP bridge rejects a different session token and removes its socket", async () => {
  const active = new Set(["echo"]);
  const bridge = await startPiMcpBridge(fakeApi(active), context(active, []));
  const socket = net.createConnection(bridge.socketPath);
  socket.setEncoding("utf8");
  let output = "";
  socket.on("data", (chunk) => { output += chunk; });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", () => socket.write(`${JSON.stringify({ auth: "wrong-session" })}\n${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })}\n`));
    socket.once("close", () => resolve());
    socket.once("error", reject);
  });
  assert.equal(output, "");
  const socketPath = bridge.socketPath;
  await bridge.close();
  await assert.rejects(access(socketPath));
});

test("delegation deadline aborts and drains a cooperative nested Pi call", async () => {
  const state = { started: 0, stopped: 0, running: 0 };
  const waiting = cooperativeTool(state);
  const active = new Set([waiting.name]);
  const calls: string[] = [];
  await assert.rejects(
    runAcpDelegate(
      fakeApi(active),
      pipelineContext([waiting], calls),
      { prompt: JSON.stringify({ calls: [{ name: waiting.name }] }), timeoutMinutes: 0.02 },
      undefined,
      { command: process.execPath, args: [fakeAgent] }
    ),
    /timed out/
  );
  assert.deepEqual(calls, [waiting.name]);
  assert.deepEqual(state, { started: 1, stopped: 1, running: 0 });
});

test("unexpected ACP leader exit reaps a same-group helper that ignores SIGTERM", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-acp-descendant-exit-"));
  const helperMarker = path.join(root, "helper.json");
  const state = { started: 0, stopped: 0, running: 0 };
  const waiting = cooperativeTool(state);
  const active = new Set([waiting.name]);
  const calls: string[] = [];
  let helperPid: number | undefined;
  try {
    await assert.rejects(
      runAcpDelegate(
        fakeApi(active),
        pipelineContext([waiting], calls),
        { prompt: JSON.stringify({ helper: { marker: helperMarker, ignoreTerm: true }, exitDuringCall: { name: waiting.name } }), timeoutMinutes: 1 },
        undefined,
        { command: process.execPath, args: [fakeAgent] }
      ),
      /exit 23/
    );
    const helper = JSON.parse(await readFile(helperMarker, "utf8")) as { pid: number; term: boolean };
    helperPid = helper.pid;
    assert.equal(helper.term, true, "owned helper received the bounded SIGTERM phase before SIGKILL");
    await waitFor(() => !isProcessAlive(helper.pid), 2_000);
    assert.deepEqual(calls, [waiting.name]);
    assert.deepEqual(state, { started: 1, stopped: 1, running: 0 });
  } finally {
    if (helperPid && isProcessAlive(helperPid)) try { process.kill(helperPid, "SIGKILL"); } catch {}
    await rm(root, { recursive: true, force: true });
  }
});

test("graceful ACP completion reaps its still-running same-group helper", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-acp-descendant-graceful-"));
  const helperMarker = path.join(root, "helper.json");
  let helperPid: number | undefined;
  try {
    const result = await runAcpDelegate(
      fakeApi(new Set()),
      pipelineContext([], []),
      { prompt: JSON.stringify({ helper: { marker: helperMarker }, calls: [] }), timeoutMinutes: 1 },
      undefined,
      { command: process.execPath, args: [fakeAgent] }
    );
    assert.match(result.content[0]?.type === "text" ? result.content[0].text : "", /"calls":\[\]/);
    const helper = JSON.parse(await readFile(helperMarker, "utf8")) as { pid: number; term: boolean };
    helperPid = helper.pid;
    assert.equal(helper.term, true);
    await waitFor(() => !isProcessAlive(helper.pid), 2_000);
  } finally {
    if (helperPid && isProcessAlive(helperPid)) try { process.kill(helperPid, "SIGKILL"); } catch {}
    await rm(root, { recursive: true, force: true });
  }
});

test("ACP spawn failure with no assigned PID settles ownership cleanup", async () => {
  await assert.rejects(
    runAcpDelegate(
      fakeApi(new Set()),
      pipelineContext([], []),
      { prompt: JSON.stringify({ calls: [] }), timeoutMinutes: 1 },
      undefined,
      { command: path.join(os.tmpdir(), "missing-acp-agent-executable"), args: [] }
    ),
    /ENOENT|spawn/
  );
});

test("aborting delegation cancels and reaps the fake ACP process", async (t) => {
  const active = new Set(["echo"]);
  const registered: ToolDefinition[] = [];
  const definition = createAcpDelegateTool(fakeApi(active, registered));
  const temp = await mkdtemp(path.join(os.tmpdir(), "pi-acp-cancel-"));
  const marker = path.join(temp, "closed");
  const previous = {
    command: process.env.PI_ACP_AGENT_COMMAND,
    args: process.env.PI_ACP_AGENT_ARGS
  };
  t.after(async () => {
    previous.command === undefined ? delete process.env.PI_ACP_AGENT_COMMAND : process.env.PI_ACP_AGENT_COMMAND = previous.command;
    previous.args === undefined ? delete process.env.PI_ACP_AGENT_ARGS : process.env.PI_ACP_AGENT_ARGS = previous.args;
    await rm(temp, { recursive: true, force: true });
  });
  process.env.PI_ACP_AGENT_COMMAND = process.execPath;
  process.env.PI_ACP_AGENT_ARGS = JSON.stringify([fakeAgent, marker]);
  const controller = new AbortController();
  const pending = definition.execute("delegate-cancel", { prompt: JSON.stringify({ hang: true }), timeoutMinutes: 1 }, controller.signal, undefined, context(active, [], "pi-cancel-reap"));
  try {
    await Promise.race([pending, waitForFile(`${marker}.active`, 10_000, controller.signal)]);
    assert.equal(acpDelegateActivityStatus("pi-cancel-reap").active, 1);
    controller.abort(new Error("test cancellation"));
    await assert.rejects(pending, /test cancellation/);
    await waitForFile(marker, 2_000);
    assert.equal(await readFile(marker, "utf8"), "closed\n");
    const pid = Number(await readFile(`${marker}.active`, "utf8"));
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    assert.equal(await readFile(`${marker}.cancelled`, "utf8"), String(pid), "the active prompt received session/cancel");
    assert.equal(isProcessAlive(pid), false, "the active fake ACP process was reaped");
    assert.equal(acpDelegateActivityStatus("pi-cancel-reap").total, 0, "cancellation releases ownership only after bounded ACP teardown");
  } finally {
    controller.abort();
    await pending.catch(() => undefined);
  }
});

function routedHandleTool(input: {
  name: string;
  piSessionId: string;
  id: string;
  settle: "immediate" | "delayed" | "never";
  delayMs?: number;
}): AgentTool {
  return {
    name: input.name,
    label: input.name,
    description: `Synthetic durable handle ${input.id}.`,
    parameters: Type.Object({}),
    async execute() {
      const claim = claimRoutedAsyncCompletion({ piSessionId: input.piSessionId, source: "worker", id: input.id });
      assert.ok(claim, `route claim for ${input.id}`);
      const settle = (): void => {
        claim.complete({
          event: "worker_settled",
          workerId: `worker-${input.id}`,
          runId: input.id,
          outcome: "completed",
          summary: `settled ${input.id}`
        });
      };
      if (input.settle === "immediate") settle();
      else if (input.settle === "delayed") setTimeout(settle, input.delayMs ?? 50);
      return { content: [{ type: "text", text: `${input.id} queued` }], details: { runId: input.id } };
    }
  };
}

function cooperativeTool(state: { started: number; stopped: number; running: number }): AgentTool {
  return {
    name: "cooperative_wait",
    label: "cooperative_wait",
    description: "Wait until the bridge lifetime is cancelled.",
    parameters: Type.Object({}),
    async execute(_id, _params, signal) {
      state.started += 1;
      state.running += 1;
      return new Promise((resolve) => {
        const stop = (): void => {
          state.stopped += 1;
          state.running -= 1;
          resolve({ content: [{ type: "text", text: "cooperative wait stopped" }], details: {}, isError: true });
        };
        if (signal?.aborted) stop();
        else signal?.addEventListener("abort", stop, { once: true });
      });
    }
  };
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition.");
}

function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

async function waitForFile(file: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    try { await access(file); return; }
    catch { await new Promise((resolve) => setTimeout(resolve, 25)); }
  }
  throw new Error(`Timed out waiting for ${file}`);
}

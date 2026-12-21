import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import {
  PROTOCOL_VERSION,
  agent,
  methods,
  ndJsonStream,
  type AgentContext,
  type McpServerStdio,
  type PermissionOption
} from "@agentclientprotocol/sdk";

class McpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  private buffer = "";
  private nextId = 1;

  constructor(server: McpServerStdio, cwd: string) {
    this.child = spawn(server.command, server.args, {
      cwd,
      env: { ...process.env, ...Object.fromEntries(server.env.map((entry) => [entry.name, entry.value])) },
      shell: false,
      stdio: ["pipe", "pipe", "pipe"]
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onData(chunk));
    this.child.once("exit", (code, signal) => {
      const error = new Error(`Fake MCP child exited (${signal ?? code}).`);
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear();
    });
  }

  async initialize(): Promise<void> {
    await this.request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fake-acp-agent", version: "1" } });
    this.notify("notifications/initialized", {});
  }

  request(method: string, params: unknown): Promise<any> {
    const id = this.nextId++;
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  notify(method: string, params: unknown): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  close(): void {
    this.child.stdin.end();
    if (this.child.exitCode === null) this.child.kill("SIGTERM");
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let newline;
    while ((newline = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      const response = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
      if (response.id === undefined) continue;
      const pending = this.pending.get(response.id);
      if (!pending) continue;
      this.pending.delete(response.id);
      if (response.error) pending.reject(new Error(response.error.message ?? "MCP error"));
      else pending.resolve(response.result);
    }
  }
}

type Session = {
  mcp: McpClient;
  serverName: string;
  releaseHang?: () => void;
  promptActive: boolean;
  completionPromptCount: number;
  completionBehavior?: { rejectAt?: number; exitAt?: number; delayMs?: number };
};
const exitMarker = process.argv[2];
const sessions = new Map<string, Session>();
let nextSession = 1;
let connectionClient: AgentContext | undefined;

const app = agent({ name: "fake-acp-agent" });
app.onConnect((connection) => { connectionClient = connection.client; });
app.onRequest(methods.agent.initialize, async ({ params }) => ({
  protocolVersion: params.protocolVersion === PROTOCOL_VERSION ? PROTOCOL_VERSION : PROTOCOL_VERSION,
  agentCapabilities: { mcpCapabilities: { http: false, sse: false }, promptCapabilities: {} },
  agentInfo: { name: "fake-acp-agent", version: "1" }
}));
app.onRequest(methods.agent.session.new, async ({ params }) => {
  const server = params.mcpServers.find((candidate): candidate is McpServerStdio => !("type" in candidate));
  if (!server) throw new Error("Fake agent requires one stdio MCP server.");
  const mcp = new McpClient(server, params.cwd);
  await mcp.initialize();
  const sessionId = `fake-session-${nextSession++}`;
  sessions.set(sessionId, { mcp, serverName: server.name, promptActive: false, completionPromptCount: 0 });
  return { sessionId };
});
app.onRequest(methods.agent.session.prompt, async ({ params, client }) => {
  const session = sessions.get(params.sessionId);
  if (!session) throw new Error("Unknown fake session.");
  const text = params.prompt.filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text").map((block) => block.text).join("\n");
  const plan = JSON.parse(text) as {
    label?: string;
    completions?: unknown[];
    calls?: Array<{ name: string; arguments?: unknown }>;
    permissions?: Array<{
      id: string;
      tool?: string;
      reportedName?: string;
      rawInput?: unknown;
      sessionId?: string;
      options?: PermissionOption[];
      dispatch?: Array<{ name: string; arguments?: unknown }>;
    }>;
    hang?: boolean;
    exitDuringCall?: { name: string; arguments?: unknown };
    backgroundCall?: { name: string; arguments?: unknown };
    helper?: { marker: string; ignoreTerm?: boolean };
    completionBehavior?: { rejectAt?: number; exitAt?: number; delayMs?: number };
  };
  if (session.promptActive) throw new Error("Fake ACP agent received concurrent prompts for one session.");
  session.promptActive = true;
  try {
    if (plan.label === "pi_async_completion") {
      session.completionPromptCount += 1;
      const behavior = session.completionBehavior;
      if (behavior?.delayMs) await new Promise((resolve) => setTimeout(resolve, behavior.delayMs));
      if (behavior?.exitAt === session.completionPromptCount) process.exit(24);
      if (behavior?.rejectAt === session.completionPromptCount) throw new Error(`Synthetic completion prompt ${session.completionPromptCount} rejected.`);
      const response = JSON.stringify({
        label: "fake_async_completion_received",
        completionPromptCount: session.completionPromptCount,
        completions: plan.completions ?? []
      });
      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", messageId: `fake-completion-${session.completionPromptCount}`, content: { type: "text", text: response } }
      });
      return { stopReason: "end_turn" };
    }
    session.completionBehavior = plan.completionBehavior;
    if (plan.helper) await spawnHelper(plan.helper.marker, plan.helper.ignoreTerm === true);
    if (plan.hang) {
      await new Promise<void>((resolve) => {
        session.releaseHang = resolve;
        if (exitMarker) writeFileSync(`${exitMarker}.active`, String(process.pid));
      });
      // Only cancel or close releases the hang. Both close MCP, so don't
      // fall through to tools/list on a stream that has already ended.
      return { stopReason: "cancelled" };
    }
    if (plan.exitDuringCall) {
      void session.mcp.request("tools/call", {
        name: plan.exitDuringCall.name,
        arguments: plan.exitDuringCall.arguments ?? {}
      }).catch(() => undefined);
      setTimeout(() => process.exit(23), 75).unref();
      await new Promise<never>(() => {});
    }
    const listed = await session.mcp.request("tools/list", {});
    const calls = [];
    for (const call of plan.calls ?? []) calls.push({ name: call.name, result: await session.mcp.request("tools/call", { name: call.name, arguments: call.arguments ?? {} }) });
    const permissions = [];
    for (const request of plan.permissions ?? []) {
      const result = await client.request(methods.client.session.requestPermission, {
        sessionId: request.sessionId ?? params.sessionId,
        toolCall: {
          toolCallId: request.id,
          name: request.reportedName ?? `mcp_${session.serverName}_${request.tool}`,
          rawInput: request.rawInput
        },
        options: request.options ?? [
          { optionId: "fixture-allow", name: "Allow", kind: "allow_once" },
          { optionId: "fixture-reject", name: "Reject", kind: "reject_once" }
        ]
      });
      const dispatch = [];
      for (const call of request.dispatch ?? []) {
        dispatch.push(await session.mcp.request("tools/call", { name: call.name, arguments: call.arguments ?? {} }));
      }
      permissions.push({ acknowledgement: result.outcome, dispatch });
    }
    const response = JSON.stringify({
      ...(plan.permissions ? { permissions } : {}),
      listed: listed.tools.map((tool: { name: string }) => tool.name),
      calls,
      environmentSecret: process.env.PI_ACP_TEST_SECRET ?? null
    });
    await client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: "agent_message_chunk", messageId: "fake-response", content: { type: "text", text: response } }
    });
    if (plan.backgroundCall) {
      void session.mcp.request("tools/call", {
        name: plan.backgroundCall.name,
        arguments: plan.backgroundCall.arguments ?? {}
      }).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return { stopReason: "end_turn" };
  } finally {
    session.promptActive = false;
  }
});
app.onRequest(methods.agent.session.close, async ({ params }) => {
  const session = sessions.get(params.sessionId);
  session?.releaseHang?.();
  session?.mcp.close();
  sessions.delete(params.sessionId);
});
app.onNotification(methods.agent.session.cancel, async ({ params }) => {
  const session = sessions.get(params.sessionId);
  if (exitMarker && session?.promptActive && session.releaseHang) writeFileSync(`${exitMarker}.cancelled`, String(process.pid));
  session?.releaseHang?.();
  session?.mcp.close();
});

async function spawnHelper(marker: string, ignoreTerm: boolean): Promise<void> {
  const script = [
    'const fs = require("node:fs");',
    'const marker = process.argv[1];',
    `const ignoreTerm = ${JSON.stringify(ignoreTerm)};`,
    'const record = (term) => fs.writeFileSync(marker, JSON.stringify({ pid: process.pid, term }));',
    'record(false);',
    'process.on("SIGTERM", () => { record(true); if (!ignoreTerm) process.exit(0); });',
    'setInterval(() => {}, 1000);'
  ].join("\n");
  const helper = spawn(process.execPath, ["-e", script, marker], { env: process.env, stdio: "ignore", shell: false });
  helper.unref();
  const deadline = Date.now() + 1_000;
  while (!existsSync(marker)) {
    if (Date.now() >= deadline) throw new Error("Fake ACP helper did not start.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const stream = ndJsonStream(
  Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
  Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>
);
const connection = app.connect(stream);
await connection.closed;
for (const session of sessions.values()) session.mcp.close();
if (exitMarker) writeFileSync(exitMarker, "closed\n");
void connectionClient;

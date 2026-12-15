#!/usr/bin/env node
// Dependency-free stand-in for stock `agy acp` inside the isolated launcher's namespace. It checks only what the
// launcher controls (argv, generated config, custom agent, empty session MCP list), speaks ACP v1 and MCP over
// stdio, and reports what it can observe from inside the sandbox. Behavior comes from a sibling scenario.json.
import { execFileSync, spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

type Json = any;
type Scenario = {
  initialize?: "ok" | "hang";
  discovery?: "eager" | "initialize-only" | "disconnect";
  model?: { current: string; options: string[]; confirm?: boolean; selector?: boolean };
  helper?: { marker: string };
  probePaths?: string[];
  forbidPrompt?: boolean;
  probeKeyring?: boolean;
  probeCliState?: boolean;
};

const here = path.dirname(fileURLToPath(import.meta.url));
const scenario = JSON.parse(readFileSync(path.join(here, "scenario.json"), "utf8")) as Scenario;
const argv = process.argv.slice(2);
const expectedArgv = ["acp", "--agent", argv[2], "--sandbox", "--disable-telemetry", "--include-default-customizations=false"];
if (JSON.stringify(argv) !== JSON.stringify(expectedArgv) || !/^pi-isolated-[0-9a-f]{12}$/.test(argv[2] ?? "")) fatal(`unexpected argv ${JSON.stringify(argv)}`);
const agentName = argv[2]!;
if (scenario.probeKeyring) {
  if (process.env.DBUS_SESSION_BUS_ADDRESS?.split(",")[0] !== "unix:path=/run/agy/bus") fatal("no dedicated sandbox bus");
  const lookup = ["lookup", "fixture", "pi-agy-keyring-only"];
  const value = execFileSync("/usr/bin/secret-tool", lookup, { encoding: "utf8", timeout: 3_000, stdio: ["ignore", "pipe", "ignore"] });
  if (value.trim() !== "synthetic-item") fatal("synthetic keyring lookup failed");
  execFileSync("/usr/bin/secret-tool", ["clear", "fixture", "pi-agy-keyring-only"], { timeout: 3_000, stdio: "ignore" });
  if (spawnSync("/usr/bin/secret-tool", lookup, { timeout: 3_000, stdio: "ignore" }).status !== 1) fatal("synthetic item not cleared from guest copy");
}
const stateDir = path.join(os.homedir(), ".gemini", "antigravity-cli");
if (scenario.probeCliState && existsSync(path.join(stateDir, "admitted-fixture"))) {
  if (readFileSync(path.join(stateDir, "admitted-fixture"), "utf8") !== "synthetic CLI state\n") fatal("wrong admitted CLI state");
} else {
  if (readdirSync(stateDir).length !== 0) fatal("state directory is not fresh");
  writeFileSync(path.join(stateDir, "fixture-state"), "transient\n", { flag: "wx" });
}
const interfaces = readFileSync("/proc/net/dev", "utf8").trimEnd().split("\n").slice(2).map((line) => line.split(":")[0]!.trim());
if (JSON.stringify(interfaces) !== '["lo"]') fatal("external network interface is visible");
const configDir = path.join(os.homedir(), ".gemini", "config");
const configFiles = readdirSync(configDir).sort();
const mcpConfig = JSON.parse(readFileSync(path.join(configDir, "mcp_config.json"), "utf8")) as Json;
const serverNames = Object.keys(mcpConfig.mcpServers ?? {});
if (JSON.stringify(configFiles) !== JSON.stringify(["mcp_config.json"]) || serverNames.length !== 1 || Object.keys(mcpConfig).length !== 1) fatal("generated config is not exactly one private MCP server");
const serverName = serverNames[0]!;
const server = mcpConfig.mcpServers[serverName];
if ("enabledTools" in server || "env" in server || !server.tools || Object.values(server.tools).some((entry: Json) => JSON.stringify(entry) !== JSON.stringify({ eager: true }))) fatal("server entry is not eager-only");
const agentFile = readFileSync(path.join(process.cwd(), ".agents", "agents", `${agentName}.md`), "utf8");
const frontmatter = Object.fromEntries(agentFile.split("---")[1]!.trim().split("\n").map((line) => {
  const index = line.indexOf(":");
  return [line.slice(0, index).trim(), line.slice(index + 1).trim()];
}));

class McpClient {
  readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, { resolve(value: Json): void; reject(error: Error): void }>();
  private buffer = "";
  private nextId = 1;
  constructor() {
    this.child = spawn(server.command, server.args, { cwd: process.cwd(), env: process.env, shell: false, stdio: ["pipe", "pipe", "pipe"] });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      let newline;
      while ((newline = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        if (!line) continue;
        const message = JSON.parse(line) as Json;
        const waiter = this.pending.get(message.id);
        if (!waiter) continue;
        this.pending.delete(message.id);
        message.error ? waiter.reject(new Error(message.error.message)) : waiter.resolve(message.result);
      }
    });
    this.child.once("exit", () => {
      for (const waiter of this.pending.values()) waiter.reject(new Error("MCP child exited"));
      this.pending.clear();
    });
  }
  request(method: string, params: Json): Promise<Json> {
    const id = this.nextId++;
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  notify(method: string, params: Json): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }
  close(): void {
    this.child.stdin.end();
    if (this.child.exitCode === null) this.child.kill("SIGTERM");
  }
}

type Session = { mcp: McpClient; listed?: string[]; model?: string; release?: () => void };
const sessions = new Map<string, Session>();
const outbound = new Map<number, (message: Json) => void>();
let nextOutbound = 1;
let nextSession = 1;
let buffer = "";

function send(message: Json): void { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); }
function requestClient(method: string, params: Json): Promise<Json> {
  const id = nextOutbound++;
  send({ id, method, params });
  return new Promise((resolve, reject) => outbound.set(id, (message) => message.error ? reject(new Error(message.error.message)) : resolve(message.result)));
}
function fatal(message: string): never {
  process.stderr.write(`isolated-fake-agy: ${message}\n`);
  process.exit(41);
}

function modelOptions(session: Session): Json[] {
  if (!scenario.model || scenario.model.selector === false) return [];
  return [{
    id: "model", name: "Model", category: "model", type: "select", currentValue: session.model,
    options: scenario.model.options.map((value) => ({ value, name: value }))
  }];
}

async function handle(method: string, params: Json): Promise<Json> {
  if (method === "initialize") {
    if (scenario.initialize === "hang") await new Promise(() => {});
    return { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: false, sse: false }, promptCapabilities: {} }, authMethods: [] };
  }
  if (method === "session/new") {
    if (!Array.isArray(params.mcpServers) || params.mcpServers.length !== 0) fatal("session/new injected MCP servers in isolated mode");
    if (params.cwd !== process.cwd()) fatal(`session cwd ${params.cwd} differs from sandbox cwd`);
    const mcp = new McpClient();
    const session: Session = { mcp, model: scenario.model?.current };
    const sessionId = `isolated-session-${nextSession++}`;
    sessions.set(sessionId, session);
    await mcp.request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "isolated-fake-agy", version: "1" } });
    mcp.notify("notifications/initialized", {});
    if (scenario.discovery === "disconnect") mcp.close();
    else if (scenario.discovery !== "initialize-only") session.listed = (await mcp.request("tools/list", {})).tools.map((tool: Json) => tool.name);
    if (scenario.helper) spawnHelper(scenario.helper.marker);
    return { sessionId, configOptions: modelOptions(session) };
  }
  if (method === "session/set_config_option") {
    const session = sessions.get(params.sessionId);
    if (!session || params.configId !== "model") throw new Error("unknown config option");
    if (scenario.model?.confirm !== false) session.model = params.value;
    return { configOptions: modelOptions(session) };
  }
  if (method === "session/prompt") {
    if (scenario.forbidPrompt) fatal("received a prompt after failed preflight");
    return prompt(params);
  }
  if (method === "session/close") {
    sessions.get(params.sessionId)?.mcp.close();
    sessions.delete(params.sessionId);
    return {};
  }
  throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
}

async function prompt(params: Json): Promise<Json> {
  const session = sessions.get(params.sessionId);
  if (!session) throw new Error("unknown session");
  const plan = JSON.parse(params.prompt.filter((block: Json) => block.type === "text").map((block: Json) => block.text).join("\n")) as Json;
  if (plan.hang) {
    if (scenario.helper) spawnHelper(`${scenario.helper.marker}-prompt-active`);
    await new Promise<void>((resolve) => { session.release = resolve; });
  }
  const call = (entry: Json) => session.mcp.request("tools/call", { name: entry.name, arguments: entry.arguments ?? {} });
  const ask = (request: Json) => requestClient("session/request_permission", {
    sessionId: request.sessionId ?? params.sessionId,
    toolCall: { toolCallId: request.id, name: request.reportedName ?? `mcp_${serverName}_${request.tool}`, rawInput: request.rawInput },
    options: request.options ?? [
      { optionId: "fixture-allow", name: "Allow", kind: "allow_once" },
      { optionId: "fixture-reject", name: "Reject", kind: "reject_once" }
    ]
  });
  // Like stock agy, an ordinary call first asks ACP permission for its MCP function, then calls MCP.
  const calls = [];
  for (const [index, entry] of (plan.calls ?? []).entries()) {
    const acknowledgement = await ask({ id: `${params.sessionId}/call-${index}`, tool: entry.name, rawInput: entry.arguments ?? {} });
    calls.push({ name: entry.name, acknowledgement: acknowledgement.outcome.outcome, result: await call(entry) });
  }
  const permissions = [];
  for (const request of plan.permissions ?? []) {
    const result = await ask(request);
    const dispatch = [];
    for (const entry of request.dispatch ?? []) dispatch.push(await call(entry));
    permissions.push({ acknowledgement: result.outcome, dispatch });
  }
  const response = {
    serverName,
    listed: session.listed,
    model: session.model ?? null,
    calls,
    permissions,
    sandbox: {
      cwd: process.cwd(),
      home: os.homedir(),
      pid: process.pid,
      env: Object.keys(process.env).sort(),
      networkNamespace: readlinkSync("/proc/self/ns/net"),
      dedicatedCliStateVisible: existsSync(path.join(stateDir, "admitted-fixture")),
      ...(scenario.probeKeyring ? { syntheticKeyringReadAndCleared: true } : {}),
      configFiles,
      eager: Object.keys(server.tools).sort(),
      frontmatter,
      visibleProcesses: readdirSync("/proc").filter((entry) => /^\d+$/.test(entry)).length,
      probes: Object.fromEntries((scenario.probePaths ?? []).map((candidate) => [candidate, existsSync(candidate)]))
    }
  };
  send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(response) } } } });
  return { stopReason: "end_turn" };
}

function spawnHelper(marker: string): void {
  // Ignores SIGTERM and drops the ownership marker, so only namespace teardown can reap it.
  const helper = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)", marker], {
    env: {}, stdio: "ignore", detached: true, shell: false
  });
  helper.unref();
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    const message = JSON.parse(line) as Json;
    if (message.method === undefined && message.id !== undefined) {
      const resolve = outbound.get(message.id);
      outbound.delete(message.id);
      resolve?.(message);
      continue;
    }
    if (message.id === undefined) {
      if (message.method === "session/cancel") {
        const session = sessions.get(message.params?.sessionId);
        session?.release?.();
        session?.mcp.close();
      }
      continue;
    }
    handle(message.method, message.params ?? {}).then(
      (result) => send({ id: message.id, result }),
      (error: Error & { code?: number }) => send({ id: message.id, error: { code: error.code ?? -32603, message: error.message } })
    );
  }
});
process.stdin.once("end", () => {
  for (const session of sessions.values()) session.mcp.close();
  setTimeout(() => process.exit(0), 50).unref();
});

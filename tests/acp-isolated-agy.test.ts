import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runToolCall, type AgentTool, type AgentToolCallOutcome } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  defineTool,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionToolContext,
  type ExtensionUIContext
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createAcpDelegateTool, runAcpDelegate, startPiMcpBridge, type AcpAgentProcessConfig } from "../extensions/acp-agent/index.js";
import {
  confirmExactModel,
  isolatedAgentDefinition,
  isolatedMcpConfig,
  prepareIsolatedAgyLaunch,
  validateIsolatedCatalog,
  type IsolatedAgyLaunchConfig
} from "../extensions/acp-agent/isolated-agy.js";
import { acpDelegateActivityStatus } from "../extensions/_shared/acp-delegate-activity.js";

const fakeAgySource = fileURLToPath(new URL("./fixtures/isolated-fake-agy.js", import.meta.url));
const legacyFakeAgent = fileURLToPath(new URL("./fixtures/fake-acp-agent.js", import.meta.url));
const BWRAP = "/usr/bin/bwrap";
const sandboxReady = process.platform === "linux" && spawnSync(BWRAP, [
  "--unshare-user", "--unshare-pid", "--unshare-net", "--die-with-parent", "--ro-bind", "/usr", "/usr",
  "--symlink", "usr/lib64", "/lib64", "--symlink", "usr/lib", "/lib", "--symlink", "usr/bin", "/bin",
  "--proc", "/proc", "--dev", "/dev", "--", process.execPath, "-e", "process.exit(process.pid === 2 ? 0 : 3)"
], { stdio: "ignore", timeout: 10_000 }).status === 0;
const skip = sandboxReady ? false : "bubblewrap with unprivileged user/PID namespaces is unavailable; run in a prepared Linux guest";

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

type Fixture = { root: string; bin: string; agy: string; state: string; workspace: string; marker: string };

async function fixture(scenario: (fx: Omit<Fixture, "root" | "bin" | "agy">) => Scenario = () => ({})): Promise<Fixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-agy-fixture-"));
  const bin = path.join(root, "bin");
  const state = path.join(root, "agy-state");
  const workspace = path.join(root, "pi-workspace");
  await Promise.all([mkdir(bin), mkdir(state), mkdir(workspace)]);
  const agy = path.join(bin, "agy.mjs");
  await copyFile(fakeAgySource, agy);
  await chmod(agy, 0o755);
  const marker = `pi-agy-helper-${randomBytes(8).toString("hex")}`;
  await writeFile(path.join(bin, "scenario.json"), JSON.stringify(scenario({ state, workspace, marker })));
  return { root, bin, agy, state, workspace, marker };
}

function isolatedConfig(fx: Fixture, overrides: Partial<IsolatedAgyLaunchConfig> = {}): IsolatedAgyLaunchConfig {
  return {
    bwrapPath: BWRAP,
    runtimeReadOnlyPaths: ["/usr", fx.bin],
    symlinks: { "/bin": "usr/bin", "/lib": "usr/lib", "/lib64": "usr/lib64" },
    startupTimeoutMs: 20_000,
    ...overrides
  };
}

test("live host demo namespace rejects extra tools, other models, and missing dedicated state before launch", { skip: process.platform !== "linux" }, async () => {
  const config: IsolatedAgyLaunchConfig = {
    bwrapPath: BWRAP, runtimeReadOnlyPaths: ["/usr"], networkMode: "personal-host-demo", model: "gemini-4-hydrogen",
    dedicatedKeyringDir: "/guest-keyring", dedicatedCliStateDir: "/guest-cli-state"
  };
  const input: Parameters<typeof prepareIsolatedAgyLaunch>[0] = {
    config, agyCommand: "/fake-agy", agyArgs: ["acp"], piWorkspace: "/demo-workspace",
    serverName: "pi-tools-0123456789abcdef", bridgeToken: "fixture", bridgeSocket: "/demo-bridge.sock",
    proxyPath: "/demo-bridge.mjs", nodePath: process.execPath, catalog: ["read_many", "write_scratch"], processToken: "fixture"
  };
  const refused = /Personal host demo requires dedicated guest-local auth, exact Hydrogen, and only its two Pi scratch tools/;
  await assert.rejects(prepareIsolatedAgyLaunch({ ...input, catalog: [...input.catalog, "extra"] }), refused);
  await assert.rejects(prepareIsolatedAgyLaunch({ ...input, catalog: ["read_many"] }), refused);
  await assert.rejects(prepareIsolatedAgyLaunch({ ...input, config: { ...config, model: "other" } }), refused);
  await assert.rejects(prepareIsolatedAgyLaunch({ ...input, config: { ...config, dedicatedCliStateDir: undefined } }), refused);
  await assert.rejects(prepareIsolatedAgyLaunch({ ...input, config: { ...config, networkMode: "personal-sandbox-trial" } }), /only the Pi read_many tool/);
});

function processConfig(fx: Fixture, overrides: Partial<IsolatedAgyLaunchConfig> = {}): AcpAgentProcessConfig {
  return { command: fx.agy, args: ["acp"], permissionPolicy: "agy-pi-tools", isolatedAgy: isolatedConfig(fx, overrides) };
}

function fakeApi(active: Set<string>): ExtensionAPI {
  return {
    getActiveTools: () => [...active],
    getAllTools: () => [...active].map((name) => ({ name, exposure: "direct" }))
  } as unknown as ExtensionAPI;
}

function textTool(name: string, executed: string[]): AgentTool {
  return {
    name, label: name, description: `${name} fixture`,
    parameters: Type.Object({ value: Type.Optional(Type.String()) }),
    async execute(_id, params) {
      const value = (params as { value?: string }).value ?? "";
      executed.push(`${name}:${value}`);
      return { content: [{ type: "text", text: `${name}-ok:${value}` }], details: {} };
    }
  };
}

function pipelineContext(tools: AgentTool[], cwd: string, sessionId: string, calls: string[] = []): ExtensionToolContext {
  let nested = 0;
  return {
    cwd,
    sessionManager: { getSessionId: () => sessionId },
    tools,
    async executeTool(name: string, args: unknown, options?: { signal?: AbortSignal }): Promise<AgentToolCallOutcome> {
      calls.push(name);
      const toolCall = { type: "toolCall" as const, id: `isolated/${++nested}`, name, arguments: args as any };
      const assistantMessage = { role: "assistant", content: [toolCall] } as any;
      return runToolCall(toolCall, { tools, assistantMessage, context: { messages: [assistantMessage], tools } as any, signal: options?.signal });
    }
  } as unknown as ExtensionToolContext;
}

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
  const first = result.content[0];
  return first?.type === "text" ? first.text ?? "" : "";
}

function hostProcessesWith(text: string): number[] {
  return readdirSync("/proc").flatMap((entry) => {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) return [];
    try { return readFileSync(`/proc/${entry}/cmdline`, "utf8").includes(text) ? [Number(entry)] : []; }
    catch { return []; }
  });
}

async function launchRoots(): Promise<string[]> {
  return (await readdir(os.tmpdir())).filter((entry) => entry.startsWith("pi-agy-") && !entry.startsWith("pi-agy-fixture-")).sort();
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("isolated launch artifacts are generated from the exposed catalog and removed", { skip: process.platform !== "linux" }, async (t) => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "pi-agy-geometry-test-"));
  const previousTmp = process.env.TMPDIR;
  process.env.TMPDIR = scratch;
  t.after(async () => {
    if (previousTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previousTmp;
    await rm(scratch, { recursive: true, force: true });
  });
  const fx = await fixture();
  // This checks the launch plan and never executes the launcher. The live tests still require real Bubblewrap.
  const planOnlyBwrap = fx.agy;
  const socketDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-socket-"));
  const socketPath = path.join(socketDir, "bridge.sock");
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const proxyPath = path.join(fx.bin, "proxy.js");
  await writeFile(proxyPath, "");
  const base = {
    agyCommand: fx.agy, agyArgs: ["acp"], piWorkspace: fx.workspace, serverName: "pi-tools-0123456789abcdef",
    bridgeToken: "t".repeat(64), bridgeSocket: socketPath, proxyPath, nodePath: process.execPath,
    catalog: ["read", "gated_write"], processToken: "p".repeat(64)
  };
  try {
    const launch = await prepareIsolatedAgyLaunch({ ...base, config: isolatedConfig(fx, { bwrapPath: planOnlyBwrap }) });
    const config = JSON.parse(await readFile(path.join(launch.hostCwd, "config", "mcp_config.json"), "utf8"));
    assert.deepEqual(config, isolatedMcpConfig(base.serverName, base.bridgeToken, base.catalog));
    assert.deepEqual(config, { mcpServers: { [base.serverName]: {
      command: "/run/pi-bridge/node",
      args: ["/run/pi-bridge/mcp-proxy.mjs", "--socket", "/run/pi-bridge/bridge.sock", "--token", base.bridgeToken],
      tools: { read: { eager: true }, gated_write: { eager: true } }
    } } });
    assert.deepEqual(await readdir(path.join(launch.hostCwd, "config")), ["mcp_config.json"]);
    const agent = await readFile(path.join(launch.hostCwd, "workspace", ".agents", "agents", `${launch.agentName}.md`), "utf8");
    assert.equal(agent, isolatedAgentDefinition(launch.agentName, base.serverName));
    for (const line of ["mainAgent: true", "subagent: false", "excludeDefaultComponents: true", "inheritCustomizations: true", "inheritMcp: true", "commandExecutionPolicy: off"]) {
      assert.ok(agent.split("\n").includes(line), line);
    }
    assert.doesNotMatch(agent, /^tools:/m);
    assert.equal(launch.command, planOnlyBwrap);
    assert.deepEqual(launch.args.slice(-7), [fx.agy, "acp", "--agent", launch.agentName, "--sandbox", "--disable-telemetry", "--include-default-customizations=false"]);
    for (const flag of ["--unshare-user", "--unshare-pid", "--unshare-net", "--die-with-parent", "--clearenv", "--new-session"]) assert.ok(launch.args.includes(flag), flag);
    assert.equal(launch.args.includes(fx.workspace), false, "Pi workspace is never mounted");
    assert.equal(launch.args.some((arg) => arg.includes(base.bridgeToken)), false, "token stays in the private config file");
    assert.deepEqual(Object.keys(launch.env).sort(), ["PATH", "PI_WORKER_JOB_TOKEN"]);
    assert.equal(launch.args.includes(fx.state), false, "existing guest state is never mounted");
    const cliState = launch.args.indexOf("/home/agy/.gemini/antigravity-cli");
    assert.ok(cliState > 0);
    assert.equal(launch.args[cliState - 1], "--dir", "state is created in the private home tmpfs");
    assert.doesNotMatch(launch.args.join("\n"), /DBUS_SESSION_BUS_ADDRESS|_PROXY/);
    await launch.cleanup();
    await launch.cleanup();
    await assert.rejects(access(launch.hostCwd), { code: "ENOENT" });

    const rejects = async (config: Partial<IsolatedAgyLaunchConfig> & Record<string, unknown>, pattern: RegExp, input: Partial<typeof base> = {}) => {
      const before = await launchRoots();
      await assert.rejects(prepareIsolatedAgyLaunch({ ...base, ...input, config: isolatedConfig(fx, { bwrapPath: planOnlyBwrap, ...config }) }), pattern);
      assert.deepEqual(await launchRoots(), before);
    };
    await rejects({ bwrapPath: path.join(fx.root, "missing-bwrap") }, /bubblewrap .*missing\. Refusing to fall back/);
    await rejects({}, /agy .*missing\. Refusing to fall back/, { agyCommand: path.join(fx.root, "missing-agy") });
    await rejects({}, /args exactly/, { agyArgs: ["acp", "--yolo"] });
    await rejects({ runtimeReadOnlyPaths: ["/"] }, /would expose or shadow/);
    await rejects({ runtimeReadOnlyPaths: [os.tmpdir()] }, /would expose or shadow/);
    await rejects({ runtimeReadOnlyPaths: [fx.workspace] }, /would expose or shadow/);
    const nestedWorkspace = path.join(fx.workspace, "..fixture");
    await mkdir(nestedWorkspace);
    await rejects({ runtimeReadOnlyPaths: [nestedWorkspace] }, /would expose or shadow/);
    await rejects({ runtimeReadOnlyPaths: [socketDir] }, /would expose or shadow/);
    await rejects({ runtimeReadOnlyPaths: [socketPath] }, /must be a regular file or directory/);
    await rejects({ runtimeReadOnlyPaths: [os.homedir()] }, /would expose or shadow/);
    await rejects({ runtimeReadOnlyPaths: ["/proc/self"] }, /would expose or shadow|symlink/);
    await rejects({ runtimeReadOnlyPaths: ["usr"] }, /absolute normalized/);
    const link = path.join(fx.root, "usr-link");
    await symlink("/usr", link);
    await rejects({ runtimeReadOnlyPaths: [link] }, /symlink/);
    await rejects({ symlinks: { "/run/pi-bridge/node": "/usr/bin/env" } }, /symlink .* not allowed/);
    await rejects({ symlinks: { "/bin": "../etc" } }, /symlink .* not allowed/);
    const rejectsOverride = /does not accept auth, network or environment overrides/;
    await rejects({ network: "host" }, rejectsOverride);
    await rejects(JSON.parse('{"networkMode":"host"}'), /Unknown isolated agy network mode/);
    await rejects({ networkMode: "personal-sandbox-trial" }, /requires a dedicated keyring/);
    await rejects({ auth: { stateDir: fx.state, keyringSocket: socketPath } }, rejectsOverride);
    await rejects({ environment: { HTTPS_PROXY: "http://synthetic.invalid:8080" } }, rejectsOverride);
    await rejects({ startupTimeoutMs: 0 }, /startupTimeoutMs/);
    await rejects({}, /unsupported Pi tool name/, { catalog: ["read", "bad.name"] });
    await rejects({}, /function-name limit/, { catalog: ["a".repeat(40)] });
    assert.throws(() => validateIsolatedCatalog("s", []), /at least one/);
    assert.throws(() => validateIsolatedCatalog("s", ["read", "read"]), /duplicate/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(socketDir, { recursive: true, force: true });
    await rm(fx.root, { recursive: true, force: true });
  }
});

test("exact model confirmation never falls back", async () => {
  const selector = (current: string, values: string[]) => [{ id: "model", name: "Model", category: "model", type: "select", currentValue: current, options: values.map((value) => ({ value, name: value })) }];
  const sets: string[] = [];
  await confirmExactModel(selector("gemini-4-hydrogen", ["gemini-4-hydrogen"]), "gemini-4-hydrogen", async () => { throw new Error("no set needed"); });
  await confirmExactModel(selector("default", ["default", "gemini-4-hydrogen"]), "gemini-4-hydrogen", async (id, value) => {
    sets.push(`${id}=${value}`);
    return { configOptions: selector(value, ["default", value]) };
  });
  assert.deepEqual(sets, ["model=gemini-4-hydrogen"]);
  await confirmExactModel([{ id: "m", name: "M", category: "model", type: "select", currentValue: "x", options: [{ group: "g", name: "G", options: [{ value: "x", name: "x" }] }] }], "x", async () => ({}));
  await assert.rejects(confirmExactModel(selector("default", ["default"]), "gemini-4-hydrogen", async () => ({})), /does not offer/);
  await assert.rejects(confirmExactModel(selector("default", ["default", "gemini-4-hydrogen"]), "gemini-4-hydrogen", async () => ({ configOptions: selector("default", ["default"]) })), /did not confirm/);
  await assert.rejects(confirmExactModel(selector("default", ["default", "gemini-4-hydrogen"]), "gemini-4-hydrogen", async () => ({})), /exactly one model selector/);
  await assert.rejects(confirmExactModel(undefined, "gemini-4-hydrogen", async () => ({})), /exactly one model selector/);
  await assert.rejects(confirmExactModel([...selector("a", ["a"]), ...selector("b", ["b"])], "a", async () => ({})), /exactly one model selector/);
});

test("bridge discovery gate requires authenticated initialize plus the exact catalog and is abort-aware", async () => {
  const active = new Set(["echo"]);
  const executed: string[] = [];
  const ctx = pipelineContext([textTool("echo", executed), textTool("other", executed)], process.cwd(), "pi-discovery");
  const connect = async (token: string, lines: unknown[]) => {
    const socket = net.createConnection(bridge.socketPath);
    socket.setEncoding("utf8");
    const responses: any[] = [];
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) { responses.push(JSON.parse(buffer.slice(0, newline))); buffer = buffer.slice(newline + 1); }
    });
    await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
    socket.write(`${JSON.stringify({ auth: token })}\n`);
    for (const line of lines) socket.write(`${JSON.stringify(line)}\n`);
    return { socket, responses };
  };
  const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
  const list = { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} };

  let bridge = await startPiMcpBridge(fakeApi(active), ctx, undefined, undefined, "agy-pi-tools");
  let discovered = bridge.waitForDiscovery(["echo"], new AbortController().signal);
  const wrong = await connect("wrong-token", [initialize, list]);
  await new Promise((resolve) => wrong.socket.once("close", resolve));
  const good = await connect(bridge.token, [initialize, list]);
  await discovered;
  await waitFor(() => good.responses.length === 2, 2_000);
  assert.deepEqual(good.responses[1].result.tools.map((tool: { name: string }) => tool.name), ["echo"]);
  good.socket.destroy();
  await bridge.close();

  bridge = await startPiMcpBridge(fakeApi(active), ctx, undefined, undefined, "agy-pi-tools");
  discovered = bridge.waitForDiscovery(["echo"], new AbortController().signal);
  active.add("other");
  const drift = await connect(bridge.token, [initialize, list]);
  await assert.rejects(discovered, /catalog drift before the first prompt: expected \[echo\], served \[echo, other\]/);
  drift.socket.destroy();
  active.delete("other");
  await bridge.close();

  bridge = await startPiMcpBridge(fakeApi(active), ctx, undefined, undefined, "agy-pi-tools");
  discovered = bridge.waitForDiscovery(["echo"], new AbortController().signal);
  const partial = await connect(bridge.token, [list]);
  await waitFor(() => partial.responses.length === 1, 2_000);
  partial.socket.destroy();
  await assert.rejects(discovered, /disconnected or closed before authenticated discovery/);
  await bridge.close();

  bridge = await startPiMcpBridge(fakeApi(active), ctx, undefined, undefined, "agy-pi-tools");
  const controller = new AbortController();
  discovered = bridge.waitForDiscovery(["echo"], controller.signal);
  controller.abort(new Error("startup bound reached"));
  await assert.rejects(discovered, /startup bound reached/);
  await bridge.close();
  await assert.rejects(bridge.waitForDiscovery(["echo"], new AbortController().signal), /disconnected or closed/);
  assert.deepEqual(executed, []);
});

test("legacy default launch is unchanged and never prepares an isolated root", async (t) => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "pi-agy-legacy-test-"));
  const previousTmp = process.env.TMPDIR;
  process.env.TMPDIR = scratch;
  t.after(async () => {
    if (previousTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previousTmp;
    await rm(scratch, { recursive: true, force: true });
  });
  const executed: string[] = [];
  const before = await launchRoots();
  const result = await runAcpDelegate(
    fakeApi(new Set(["echo"])),
    pipelineContext([textTool("echo", executed)], process.cwd(), "pi-legacy"),
    { prompt: JSON.stringify({ calls: [{ name: "echo", arguments: { value: "legacy" } }] }), timeoutMinutes: 1 },
    undefined,
    { command: process.execPath, args: [legacyFakeAgent] }
  );
  // The legacy fake requires the injected session/new stdio MCP server, so success proves the old path ran.
  const payload = JSON.parse(resultText(result));
  assert.deepEqual(payload.listed, ["echo"]);
  assert.equal(payload.calls[0].result.content[0].text, "echo-ok:legacy");
  assert.deepEqual(executed, ["echo:legacy"]);
  assert.deepEqual(await launchRoots(), before);
  await assert.rejects(
    runAcpDelegate(fakeApi(new Set()), pipelineContext([], process.cwd(), "pi-legacy-guard"), { prompt: "{}" }, undefined, {
      command: process.execPath, args: [legacyFakeAgent], isolatedAgy: { bwrapPath: BWRAP, runtimeReadOnlyPaths: [] }
    }),
    /requires permissionPolicy "agy-pi-tools"/
  );
  await assert.rejects(
    runAcpDelegate(fakeApi(new Set()), pipelineContext([], process.cwd(), "pi-legacy-guard"), { prompt: "{}" }, undefined, {
      command: process.execPath, args: ["acp"], env: {}, permissionPolicy: "agy-pi-tools",
      isolatedAgy: { bwrapPath: BWRAP, runtimeReadOnlyPaths: [] }
    }),
    /builds its own environment/
  );
});

test("real Pi session: isolated agy discovers the exact catalog, reads through Pi, and Pi alone gates actual arguments", { skip }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-agy-session-"));
  const fixturePath = path.join(root, "readable.txt");
  const writeTarget = path.join(root, "gated.txt");
  const fx = await fixture(({ state, marker }) => ({
    model: { current: "gemini-default", options: ["gemini-default", "gemini-4-hydrogen"] },
    probePaths: [root, fixturePath, state, os.homedir(), process.cwd(), "/home/agy/.gemini/config/mcp_config.json", "/run/pi-bridge/bridge.sock", "/run/agy/bus", "/run/dbus/system_bus_socket"],
    helper: { marker }
  }));
  const read = { name: "read", arguments: { path: fixturePath } };
  const write = { name: "gated_write", arguments: { text: "synthetic write\n" } };
  const faux = fauxProvider({
    api: "isolated-agy-api", provider: "isolated-agy-faux",
    models: [{ id: "local", name: "Local fixture", reasoning: false, input: ["text"], contextWindow: 32_000, maxTokens: 1_000 }]
  });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("acp_delegate", { prompt: JSON.stringify({
      calls: [read],
      permissions: [
        { id: "native", reportedName: "run_command", rawInput: {} },
        { id: "foreign", reportedName: "mcp_pi-tools_read", rawInput: read.arguments },
        { id: "model-only", tool: "worker_result_submit", rawInput: {} },
        { id: "wrong-session", tool: "read", sessionId: "other-session", rawInput: read.arguments },
        { id: "wrong-actual", tool: "read", rawInput: read.arguments, dispatch: [{ ...read, arguments: { path: writeTarget } }] },
        { id: "persistent", tool: "read", rawInput: read.arguments, options: [{ optionId: "persist", name: "Persist", kind: "allow_always" }] },
        { id: "read", tool: "read", rawInput: { ...read.arguments, toolSummary: "Read the synthetic fixture" }, dispatch: [write, read, read] },
        { id: "read", tool: "read", rawInput: read.arguments, dispatch: [read] },
        { id: "write", tool: "gated_write", rawInput: write.arguments, dispatch: [write] }
      ]
    }), timeoutMinutes: 1 }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Isolated fixture complete.")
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
    systemPrompt: "Offline isolated agy fixture",
    extensionFactories: [{ name: "isolated-fixture", factory: (api) => {
      api.registerTool(createAcpDelegateTool(api, () => processConfig(fx, { model: "gemini-4-hydrogen" })));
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
        if (event.toolName === "read" && event.input.path !== fixturePath) return { block: true, reason: "Actual MCP path rejected by Pi" };
        if (event.toolName === "gated_write" && !(await ctx.ui.confirm("Allow synthetic write?", "Fixture only."))) return { block: true, reason: "Declined in Pi" };
      });
    } }]
  });
  const previousSecret = process.env.PI_ACP_TEST_SECRET;
  process.env.PI_ACP_TEST_SECRET = "must-not-cross-the-namespace";
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  try {
    await writeFile(fixturePath, "Synthetic Pi tool result.\n");
    await writeFile(path.join(fx.state, "synthetic-foreign-state"), "must stay outside\n");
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
    const before = await launchRoots();
    await session.prompt("Run the isolated fixture.");
    const result = session.messages.find((message) => message.role === "toolResult" && message.toolName === "acp_delegate");
    assert.ok(result?.role === "toolResult" && result.content[0]?.type === "text", JSON.stringify(result));
    const payload = JSON.parse(result.content[0].text);
    assert.match(payload.serverName, /^pi-tools-[0-9a-f]{16}$/);
    assert.deepEqual([...payload.listed].sort(), ["gated_write", "read"]);
    assert.deepEqual(payload.sandbox.eager, ["gated_write", "read"]);
    assert.equal(payload.model, "gemini-4-hydrogen");
    assert.equal(payload.calls[0].acknowledgement, "selected");
    assert.match(payload.calls[0].result.content[0].text, /Synthetic Pi tool result/);
    assert.deepEqual(payload.permissions.map((p: { acknowledgement: { outcome: string } }) => p.acknowledgement.outcome), [
      "cancelled", "cancelled", "cancelled", "cancelled", "selected", "cancelled", "selected", "cancelled", "selected"
    ]);
    assert.match(payload.permissions[4].dispatch[0].content[0].text, /Actual MCP path rejected by Pi/);
    assert.match(payload.permissions[6].dispatch[0].content[0].text, /no one-time ACP routing grant/);
    assert.match(payload.permissions[6].dispatch[1].content[0].text, /Synthetic Pi tool result/);
    assert.match(payload.permissions[6].dispatch[2].content[0].text, /no one-time ACP routing grant/);
    assert.match(payload.permissions[7].dispatch[0].content[0].text, /no one-time ACP routing grant/);
    assert.match(payload.permissions[8].dispatch[0].content[0].text, /Declined in Pi/);
    assert.deepEqual(hooks, ["read", "read", "read", "gated_write"]);
    assert.deepEqual(confirmations, ["Allow synthetic write?"]);
    assert.equal(writes, 0);
    await assert.rejects(access(writeTarget), { code: "ENOENT" });

    const sandbox = payload.sandbox;
    assert.equal(sandbox.cwd, "/workspace");
    assert.equal(sandbox.home, "/home/agy");
    assert.deepEqual(sandbox.configFiles, ["mcp_config.json"]);
    assert.deepEqual(sandbox.env, ["HOME", "PATH", "PI_WORKER_JOB_TOKEN", "PWD", "TMPDIR", "XDG_RUNTIME_DIR"]);
    assert.deepEqual(sandbox.frontmatter, {
      name: sandbox.frontmatter.name, description: sandbox.frontmatter.description, mainAgent: "true", subagent: "false",
      excludeDefaultComponents: "true", inheritCustomizations: "true", inheritMcp: "true", commandExecutionPolicy: "off"
    });
    assert.ok(sandbox.visibleProcesses <= 5, `sandbox PID namespace shows ${sandbox.visibleProcesses} processes`);
    assert.deepEqual(sandbox.probes, {
      [root]: false, [fixturePath]: false, [fx.state]: false, [os.homedir()]: false, [process.cwd()]: false,
      "/home/agy/.gemini/config/mcp_config.json": true, "/run/pi-bridge/bridge.sock": true,
      "/run/agy/bus": false, "/run/dbus/system_bus_socket": false
    });
    assert.deepEqual(await readdir(fx.state), ["synthetic-foreign-state"]);
    await waitFor(() => hostProcessesWith(fx.marker).length === 0, 3_000);
    assert.deepEqual(await launchRoots(), before);
    assert.equal(acpDelegateActivityStatus(session.sessionManager.getSessionId()).total, 0);
  } finally {
    session?.dispose();
    previousSecret === undefined ? delete process.env.PI_ACP_TEST_SECRET : process.env.PI_ACP_TEST_SECRET = previousSecret;
    for (const pid of hostProcessesWith(fx.marker)) try { process.kill(pid, "SIGKILL"); } catch {}
    await rm(root, { recursive: true, force: true });
    await rm(fx.root, { recursive: true, force: true });
  }
});

test("concurrent isolated sessions keep separate bridges, catalogs, roots, and Pi dispatch", { skip }, async () => {
  const fx = await fixture(() => ({ probePaths: [] }));
  const before = await launchRoots();
  const run = async (name: string) => {
    const executed: string[] = [];
    const calls: string[] = [];
    const result = await runAcpDelegate(
      fakeApi(new Set([name])),
      pipelineContext([textTool(name, executed)], fx.workspace, `pi-${name}`, calls),
      { prompt: JSON.stringify({ calls: [{ name, arguments: { value: name } }, { name: name === "alpha" ? "beta" : "alpha", arguments: {} }] }), timeoutMinutes: 1 },
      undefined,
      processConfig(fx)
    );
    return { payload: JSON.parse(resultText(result)), executed, calls };
  };
  try {
    const [alpha, beta] = await Promise.all([run("alpha"), run("beta")]);
    assert.notEqual(alpha.payload.serverName, beta.payload.serverName);
    assert.deepEqual(alpha.payload.listed, ["alpha"]);
    assert.deepEqual(beta.payload.listed, ["beta"]);
    assert.deepEqual(alpha.payload.calls.map((call: { acknowledgement: string }) => call.acknowledgement), ["selected", "cancelled"]);
    assert.deepEqual(beta.payload.calls.map((call: { acknowledgement: string }) => call.acknowledgement), ["selected", "cancelled"]);
    assert.equal(alpha.payload.calls[0].result.content[0].text, "alpha-ok:alpha");
    assert.equal(beta.payload.calls[0].result.content[0].text, "beta-ok:beta");
    assert.match(alpha.payload.calls[1].result.content[0].text, /not enabled|not available|unknown|no longer/i);
    assert.match(beta.payload.calls[1].result.content[0].text, /not enabled|not available|unknown|no longer/i);
    assert.deepEqual(alpha.executed, ["alpha:alpha"]);
    assert.deepEqual(beta.executed, ["beta:beta"]);
    assert.deepEqual(alpha.calls, ["alpha"]);
    assert.deepEqual(beta.calls, ["beta"]);
    assert.deepEqual(await launchRoots(), before);
  } finally {
    await rm(fx.root, { recursive: true, force: true });
  }
});

test("the opt-in keyring starts a private bus and does not change the input or ordinary Pi dispatch", {
  skip: skip || (["dbus-run-session", "dbus-daemon", "gnome-keyring-daemon", "dbus-send", "secret-tool"].every((name) => existsSync(`/usr/bin/${name}`)) ? false : "the prepared guest lacks Linux Secret Service tools")
}, async () => {
  const fx = await fixture(({state,workspace}) => ({ probeKeyring: true, probeCliState: true, probePaths: [state,workspace], model: { current: "gemini-4-hydrogen", options: ["gemini-4-hydrogen"] } }));
  const dedicatedCliStateDir = path.join(fx.root, "antigravity-cli");
  const input = path.join(fx.root, "keyring-input");
  const seedDir = path.join(fx.root, "seed");
  const unlock = path.join(input, "unlock");
  const store = path.join(input, "login.keyring");
  const executed: string[] = [];
  const before = await launchRoots();
  const run = (directory: string, name: string, overrides: Partial<IsolatedAgyLaunchConfig> = {}, tool = "echo") => runAcpDelegate(
    fakeApi(new Set([tool])), pipelineContext([textTool(tool, executed)], fx.workspace, `pi-keyring-${name}`),
    { prompt: JSON.stringify({ calls: [{ name: tool, arguments: { value: name } }] }), timeoutMinutes: 1 }, undefined,
    processConfig(fx, { dedicatedKeyringDir: directory, ...overrides })
  );
  try {
    await mkdir(input, { mode: 0o700 });
    await mkdir(dedicatedCliStateDir, { mode: 0o700 });
    await writeFile(path.join(dedicatedCliStateDir, "admitted-fixture"), "synthetic CLI state\n");
    await mkdir(seedDir, { mode: 0o700 });
    const busConfig = path.join(seedDir, "bus.conf");
    await writeFile(busConfig, `<busconfig><type>session</type><listen>unix:path=${seedDir}/bus</listen><auth>EXTERNAL</auth><policy context="default"><allow own="*"/><allow send_destination="*"/><allow receive_sender="*"/></policy></busconfig>\n`);
    const seed = spawnSync("/usr/bin/dbus-run-session", ["--config-file", busConfig, "--", "/bin/sh", "-ec", `
      printf %s fixture-only-unlock | gnome-keyring-daemon --unlock --components=secrets >/dev/null
      ready=0
      for attempt in 1 2 3 4 5 6 7 8 9 10; do
        reply=$(dbus-send --session --print-reply --reply-timeout=500 --dest=org.freedesktop.DBus /org/freedesktop/DBus org.freedesktop.DBus.NameHasOwner string:org.freedesktop.secrets) || reply=
        if printf '%s\\n' "$reply" | grep -Fq 'boolean true'; then ready=1; break; fi
        sleep 0.1
      done
      [ "$ready" -eq 1 ]
      printf %s synthetic-item | secret-tool store --label='Offline fixture' fixture pi-agy-keyring-only
      test "$(secret-tool lookup fixture pi-agy-keyring-only)" = synthetic-item
    `], { env: { HOME: seedDir, XDG_RUNTIME_DIR: seedDir, XDG_DATA_HOME: path.join(seedDir, ".local/share"), PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 10_000 });
    assert.equal(seed.status, 0, `synthetic keyring seed failed: ${seed.error ?? seed.stderr}`);
    await copyFile(path.join(seedDir, ".local/share/keyrings/login.keyring"), store);
    await chmod(store, 0o400);
    await writeFile(unlock, "fixture-only-unlock", { mode: 0o400 });
    const bytes = await readFile(store);
    await assert.rejects(run(fx.workspace, "workspace"), /overlaps Pi or private runtime data/);
    await assert.rejects(run(input, "overlap", { runtimeReadOnlyPaths: ["/usr", fx.bin, fx.root] }), /would expose or shadow/);
    await rm(unlock);
    await symlink(store, unlock);
    await assert.rejects(run(input, "symlink"), /must not be or traverse a symlink/);
    await rm(unlock);
    await writeFile(unlock, "incorrect-fixture-unlock", { mode: 0o400 });
    await assert.rejects(run(input, "locked"), /refusing to start|closed|exited|transport/i);
    assert.deepEqual(executed, []);
    await rm(unlock);
    await writeFile(unlock, "fixture-only-unlock", { mode: 0o400 });
    for (const name of ["first", "second"]) {
      const result = await run(input, name);
      const payload = JSON.parse(resultText(result));
      assert.equal(payload.sandbox.syntheticKeyringReadAndCleared, true);
      assert.equal(payload.calls[0].result.content[0].text, `echo-ok:${name}`);
      assert.doesNotMatch(JSON.stringify(result), /fixture-only-unlock|synthetic-item/);
      assert.deepEqual(await readFile(store), bytes);
    }
    await assert.rejects(run(input, "state-without-trial", { dedicatedCliStateDir }), /only allowed for the personal Sandbox trial/);
    const networkTrial = { networkMode: "personal-sandbox-trial", model: "gemini-4-hydrogen", dedicatedCliStateDir } as const;
    await assert.rejects(run(input, "state-overlap", { ...networkTrial, dedicatedCliStateDir: fx.workspace }, "read_many"), /outside Pi and private runtime data/);
    await assert.rejects(run(input, "other-tool", networkTrial), /only the Pi read_many tool/);
    await assert.rejects(run(input, "wrong-model", { ...networkTrial, model: "gemini-other" }, "read_many"), /exact Hydrogen/);
    // The surrounding qualification guest runner has no egress. Prove sharing its namespace does not
    // accidentally preserve an outer/host namespace, switch the model, or broaden the tool catalog.
    const parentNamespace = readlinkSync("/proc/self/ns/net");
    const defaultPayload = JSON.parse(resultText(await run(input, "default-net")));
    const trial = JSON.parse(resultText(await run(input, "sandbox-net", networkTrial, "read_many")));
    assert.notEqual(defaultPayload.sandbox.networkNamespace, parentNamespace);
    assert.equal(trial.sandbox.networkNamespace, parentNamespace);
    assert.equal(trial.sandbox.syntheticKeyringReadAndCleared, true);
    assert.equal(defaultPayload.sandbox.dedicatedCliStateVisible, false);
    assert.equal(trial.sandbox.dedicatedCliStateVisible, true);
    assert.deepEqual(trial.sandbox.configFiles, ["mcp_config.json"]);
    assert.deepEqual(trial.sandbox.probes, { [fx.state]: false, [fx.workspace]: false });
    assert.equal(trial.model, "gemini-4-hydrogen");
    assert.deepEqual(trial.listed, ["read_many"]);
    assert.deepEqual(await readFile(store), bytes);
    assert.deepEqual(executed, ["echo:first", "echo:second", "echo:default-net", "read_many:sandbox-net"]);
    assert.deepEqual(await launchRoots(), before);
  } finally {
    await rm(fx.root, { recursive: true, force: true });
  }
});

test("missing prerequisites fail closed before any spawn", { skip: process.platform !== "linux" }, async () => {
  const fx = await fixture();
  const executed: string[] = [];
  const before = await launchRoots();
  const attempt = (config: AcpAgentProcessConfig) => runAcpDelegate(
    fakeApi(new Set(["echo"])), pipelineContext([textTool("echo", executed)], fx.workspace, "pi-missing"),
    { prompt: JSON.stringify({ calls: [{ name: "echo" }] }), timeoutMinutes: 1 }, undefined, config
  );
  try {
    await assert.rejects(attempt(processConfig(fx, { bwrapPath: path.join(fx.root, "no-bwrap") })), /bubblewrap .*missing\. Refusing to fall back/);
    await assert.rejects(attempt({ ...processConfig(fx), command: path.join(fx.root, "no-agy") }), /agy .*missing\. Refusing to fall back/);
    await assert.rejects(attempt({ ...processConfig(fx), args: ["acp", "--agent", "other"] }), /args exactly/);
    assert.deepEqual(executed, []);
    assert.deepEqual(await launchRoots(), before);
  } finally {
    await rm(fx.root, { recursive: true, force: true });
  }
});

test("startup is bounded, fails closed without prompting, and tears down the namespace", { skip }, async () => {
  const cases: Array<{ scenario: (fx: { marker: string }) => Scenario; overrides?: Partial<IsolatedAgyLaunchConfig>; error: RegExp }> = [
    { scenario: () => ({ initialize: "hang" }), overrides: { startupTimeoutMs: 1_000 }, error: /within 1000 ms; no prompt was sent/ },
    { scenario: ({ marker }) => ({ discovery: "initialize-only", helper: { marker } }), overrides: { startupTimeoutMs: 1_500 }, error: /within 1500 ms; no prompt was sent/ },
    { scenario: ({ marker }) => ({ discovery: "disconnect", helper: { marker } }), error: /MCP (transport closed|bridge disconnected)/ },
    { scenario: () => ({ model: { current: "default", options: ["default"] } }), overrides: { model: "gemini-4-hydrogen" }, error: /does not offer the configured model gemini-4-hydrogen/ },
    { scenario: () => ({ model: { current: "default", options: ["default", "gemini-4-hydrogen"], confirm: false } }), overrides: { model: "gemini-4-hydrogen" }, error: /did not confirm the configured model/ },
    { scenario: () => ({ model: { current: "default", options: ["default"], selector: false } }), overrides: { model: "gemini-4-hydrogen" }, error: /exactly one model selector/ }
  ];
  for (const entry of cases) {
    const fx = await fixture((inputs) => ({ ...entry.scenario(inputs), forbidPrompt: true }));
    const executed: string[] = [];
    const before = await launchRoots();
    const started = Date.now();
    try {
      await assert.rejects(runAcpDelegate(
        fakeApi(new Set(["echo"])), pipelineContext([textTool("echo", executed)], fx.workspace, `pi-startup-${fx.marker}`),
        { prompt: JSON.stringify({ calls: [{ name: "echo" }] }), timeoutMinutes: 1 }, undefined, processConfig(fx, entry.overrides)
      ), entry.error);
      assert.ok(Date.now() - started < 15_000, "startup failure is bounded");
      assert.deepEqual(executed, []);
      await waitFor(() => hostProcessesWith(fx.marker).length === 0 && hostProcessesWith(fx.agy).length === 0, 3_000);
      assert.deepEqual(await launchRoots(), before);
      assert.equal(acpDelegateActivityStatus(`pi-startup-${fx.marker}`).total, 0);
    } finally {
      for (const pid of [...hostProcessesWith(fx.marker), ...hostProcessesWith(fx.agy)]) try { process.kill(pid, "SIGKILL"); } catch {}
      await rm(fx.root, { recursive: true, force: true });
    }
  }
});

test("cancelling an active isolated turn reaps the whole namespace", { skip }, async () => {
  const fx = await fixture(({ marker }) => ({ helper: { marker } }));
  const before = await launchRoots();
  const controller = new AbortController();
  const pending = runAcpDelegate(
    fakeApi(new Set(["echo"])), pipelineContext([textTool("echo", [])], fx.workspace, "pi-isolated-cancel"),
    { prompt: JSON.stringify({ hang: true }), timeoutMinutes: 1 }, controller.signal, processConfig(fx)
  );
  try {
    await waitFor(() => hostProcessesWith(`${fx.marker}-prompt-active`).length > 0, 10_000);
    assert.ok(hostProcessesWith(fx.marker).length > 0, "helper is running inside the namespace");
    controller.abort(new Error("isolated test cancellation"));
    await assert.rejects(pending, /isolated test cancellation/);
    await waitFor(() => hostProcessesWith(fx.marker).length === 0 && hostProcessesWith(fx.agy).length === 0, 3_000);
    assert.deepEqual(await launchRoots(), before);
    assert.equal(acpDelegateActivityStatus("pi-isolated-cancel").total, 0);
  } finally {
    controller.abort();
    await pending.catch(() => undefined);
    for (const pid of [...hostProcessesWith(fx.marker), ...hostProcessesWith(fx.agy)]) try { process.kill(pid, "SIGKILL"); } catch {}
    await rm(fx.root, { recursive: true, force: true });
  }
});

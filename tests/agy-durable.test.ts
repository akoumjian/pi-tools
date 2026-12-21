import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, chownSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import nativeToolsExtension from "../extensions/native-tools/index.js";
import { createAgentSession, defineTool, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type AgentSession, type ExtensionAPI, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { registerAgyPrimaryModel, geminiCombination, AgyPrimaryRuntime } from "../extensions/acp-agent/primary-model.js";
import { registerLocalAgyPrimary } from "../extensions/acp-agent/primary-local.js";
import { AGY_COMPACTION_ENTRY, NativeCompactions } from "../extensions/acp-agent/primary-compaction.js";
import { PrimaryChannel } from "../extensions/acp-agent/primary-resume.js";
import { HostAgySession, hashProjection, type HostEnrollment } from "../extensions/acp-agent/primary-session.js";
import { createWorkerSession } from "../extensions/worker/session.js";
import { checkWorkerAgyMount } from "../extensions/worker/agy-primary-settings.js";
import { inspectManagedPersonalAgyLiveSource } from "../extensions/worker/agy-personal.js";

const fake = fileURLToPath(new URL("./fixtures/primary-fake-agy.js", import.meta.url));
const model = "gemini-4-hydrogen";
const selection = { model, thought: "low", systemHash: hashProjection("system"), toolsHash: hashProjection("tools") };

function setup(t: {after(callback: () => void): void}, paging?: { durable: boolean; source(): string }, managed = false,
  onTool?: (session: AgentSession, index: number) => Promise<void>) {
  const durable = paging?.durable ?? true;
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "durable-")));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  function enroll(account: string): HostEnrollment {
    const seal = mkdtempSync(path.join(root, "agy-login."));
    for (const dir of ["keyring", "antigravity-cli"]) mkdirSync(path.join(seal, dir), { mode: 0o700 });
    for (const dir of ["brain", "conversations", "cache"]) mkdirSync(path.join(seal, "antigravity-cli", dir), { mode: 0o700 });
    for (const file of ["keyring/login.keyring", "keyring/unlock", "antigravity-cli/settings.json", "antigravity-cli/brain/transcript.jsonl",
      "antigravity-cli/conversations/unrelated.db", "antigravity-cli/cache/last_conversations.json", "antigravity-cli/unknown.pb"]) {
      writeFileSync(path.join(seal, file), "test-only", { mode: 0o400 });
    }
    return { agentDir: root, account, identity: inspectManagedPersonalAgyLiveSource(seal).identitySha256, seal };
  }
  const host = enroll("example");
  const workerId = "worker_20260101000000_aaaaaaaa";
  const guest = path.join(root, workerId, "guest");
  const workspaceRoot = path.join(guest, "workspace");
  if (managed) mkdirSync(workspaceRoot, { recursive: true, mode: 0o700 });
  const manager = managed ? SessionManager.open(createWorkerSession({ workspaceRoot, sessionDir: path.join(guest, "session"),
    sessionId: "retained-test" }).sessionFile) : SessionManager.create(root, path.join(root, "mirror"));
  const id = manager.getSessionId(), file = manager.getSessionFile()!;
  if (managed) {
    host.agentDir = guest;
    host.account = "pi-login";
    host.worker = { identity: host.identity, initial: true, sessionId: id, sessionFile: file, workerId,
      runId: "run_20260101000000_aaaaaaaa", role: "integration", route: `agy/${model}:low` };
  }
  const dir = path.join(host.agentDir, "agy-sessions", host.identity, id);
  const meta = path.join(dir, "session.json"), log = path.join(root, "events");
  function events() {
    return readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line) as { event: string; method?: string; params: { prompt: object[] }; sha256?: string; pages?: number });
  }
  const effects: string[] = [];
  const beforeAppend: string[] = [];
  let launches = 0;
  async function open(mode?: string | { phase: "resume" | "model"; fault: string }, system = "Synthetic stable system", active = host, target = file) {
    const resume = typeof mode === "string" ? mode : undefined;
    const announce = typeof mode === "object" ? mode : undefined;
    const plain = resume === "plain-fence" || announce?.fault === "remove" || announce?.fault === "must-be-plain";
    let verify = 0;
    const tools = paging ? ["page_source", "read_many"] : onTool || ["result", "effect"].includes(resume ?? "") ? ["read_many"] : [];
    const mirror = existsSync(target) ? SessionManager.open(target) : manager;
    const localMeta = path.join(active.agentDir, "agy-sessions", active.identity, mirror.getSessionId(), "session.json");
    const settings = SettingsManager.inMemory({ compaction: { enabled: false } });
    const models = await ModelRuntime.create({ authPath: path.join(root, "empty-auth"), modelsPath: null, refreshOnCreate: false });
    models.registerProvider("other", { name: "Other", api: "openai-completions", baseUrl: "https://unused.invalid", apiKey: "fixture",
      models: [{ id: "other-model", name: "Other", reasoning: false, input: ["text"], contextWindow: 100_000, maxTokens: 1000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      streamSimple() { throw new Error("selection-only provider must not be invoked"); }
    });
    let runtime!: AgyPrimaryRuntime;
    const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager: settings,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      systemPrompt: system, extensionFactories: [{ name: "fixture", factory(api) {
        api.on("message_end", ({ message }) => {
          if (durable && message.role === "assistant" && message.stopReason === "stop") beforeAppend.push(JSON.parse(readFileSync(localMeta, "utf8")).status);
        });
        if (paging) {
          nativeToolsExtension(api);
          api.registerTool(defineTool({ name: "page_source", label: "Source", description: "fixture only",
            parameters: Type.Object({}),
            async execute() { return { content: [{ type: "text", text: paging.source() }], details: {} }; }
          }));
        } else if (tools.length) api.registerTool(defineTool({ name: "read_many", label: "test", description: "fixture only",
          parameters: Type.Object({ files: Type.Array(Type.Object({ path: Type.String() })) }),
          async execute() {
            effects.push(JSON.parse(readFileSync(meta, "utf8")).status);
            await onTool?.(session, effects.length);
            if (resume === "effect") void session.abort();
            return { content: [{ type: "text", text: "PROFILE_FIXTURE_CONTENT" }], details: {} };
          }
        }));
        runtime = registerAgyPrimaryModel(api, {
          tools: "active",
          verifyEnrollment() {
            if (resume === "verify" && !verify++) throw new Error("temporary account verification error");
            if (resume === "changed" && effects.length) throw new Error("synthetic enrollment changed");
          },
          takeHandoff: () => resume === "approved-branch" || resume === "startup" ? async () => true : resume === "declined" ? async () => false : undefined,
          combinations: [geminiCombination(model, plain ? [] : ["low", "high"])], projectSystemPrompt: true,
          acquireSession: durable ? () => HostAgySession.acquire(active, mirror) : undefined,
          launch(_id, bridge, _projection, lease) {
            launches++;
            assert.equal(!!lease, durable);
            if (resume === "startup") throw new Error("temporary process error");
            return { command: process.execPath, args: [fake], cwd: root, sessionCwd: "/workspace", env: {
              PRIMARY_FAKE_AGY_SCENARIO: JSON.stringify({
                model: announce?.phase === "model" ? { current: "gemini-other", options: ["gemini-other", model, "gemini-third"] } : { current: model, options: [model] },
                thought: announce?.phase === "model" ? { current: "medium", options: ["medium"] } : {
                  current: resume === "partial-eof" || resume === "config-after-start" || announce?.fault === "after" ? "low" : "high",
                  options: resume?.startsWith("unoffered") ? ["high"] : ["low", "high"] },
                levelsByModel: announce?.phase === "model" ? { [model]: ["high", "low"] } : undefined,
                persist: lease && path.join(lease.cli, "memory"), resume,
                plainModels: announce?.fault === "add" ? ["gemini-other"] :
                  resume === "plain-fence" || announce?.fault === "remove" || announce?.fault === "must-think" ? [model] : [],
                thoughtIds: announce?.fault === "rename" ? { [model]: "thinking-for-this-model" } : {},
                configBeforeSet: resume === "plain-fence" ? "appear" : resume === "config-dropped" ? "dropped" :
                  resume === "config-before-set" || resume === "config-both",
                announce,
                configAfterReply: announce?.fault === "after" ? (announce.phase === "model" ? "set" : "start")
                  : resume?.startsWith("config-after-") ? resume.slice("config-after-".length) : undefined,
                driftDuringPrompt: resume === "config-drift" || resume === "config-both",
                compaction: resume === "compaction", usage: resume === "shrink" ? [{ size: 100000, used: 80000 }, { size: 100000, used: 1 }] : undefined,
                crashAt: resume === "unoffered-crash" ? "shutdown" : resume,
                lateChunk: ["same-write", "immediate", "delayed"].includes(resume ?? "") ? resume : undefined,
                rejectFence: resume === "reject-fence", noClose: resume === "no-close" }),
              ...(bridge ? { PRIMARY_FAKE_AGY_RELAY: JSON.stringify({ socketPath: bridge.socketPath, token: bridge.token, name: bridge.mcpServer.name }) } : {}),
              PRIMARY_FAKE_AGY_LOG: log } };
          }
        });
      } }]
    });
    await loader.reload();
    const { session } = await createAgentSession({ cwd: root, agentDir: root, sessionManager: mirror, modelRuntime: models,
      settingsManager: settings, resourceLoader: loader, tools, thinkingLevel: plain ? "off" : "low" });
    await session.bindExtensions({ mode: "json", uiContext: { notify() {} } as unknown as ExtensionUIContext });
    await session.setModel(models.getModel("agy", model)!);
    session.setThinkingLevel(plain ? "off" : "low");
    return { mirror, session, models,
      async prompt(text: string) {
        await session.prompt(text);
        const last = session.messages.at(-1);
        assert.ok(last?.role === "assistant");
        return last;
      },
      async close() { try { await runtime.dispose(); } finally { session.dispose(); } }
    };
  }
  return { root, manager, host, dir, meta, enroll, open, events, effects, beforeAppend, get launches() { return launches; } };
}

for (const durable of [true, false]) {
  test(`two prompts renew paging on one ${durable ? "durable" : "unleased"} ACP session without replay`, { timeout: 30_000 }, async t => {
    const originals = ["first", "second"].map(label => [{ type: "text", text: `${label}:${"🗺\n".repeat(24_000)}:${label}` }]);
    let executions = 0;
    const f = setup(t, { durable, source: () => originals[executions++]![0]!.text });
    const a = await f.open();
    try {
      for (const [index, content] of originals.entries()) {
        const answer = await a.prompt(`test result pages ${index} cycle`);
        assert.equal(answer.stopReason, "stop", answer.errorMessage);
        assert.deepEqual(answer.content, [{ type: "text", text: "PAGED_OK" }]);
        assert.equal(executions, index + 1);
        const recovered = f.events().filter(e => e.event === "reassembled");
        assert.equal(recovered.length, index + 1);
        assert.ok(recovered[index]!.pages! > 1);
        assert.equal(recovered[index]!.sha256, hashProjection(JSON.stringify(content)));
        const sources = a.session.messages.flatMap(m => m.role === "toolResult" && m.toolName === "page_source" ? [m.content] : []);
        assert.deepEqual(sources, originals.slice(0, index + 1));
        if (durable) assert.equal(JSON.parse(readFileSync(f.meta, "utf8")).status, "clean");
      }
      const log = f.events();
      assert.equal(log.filter(e => e.event === "prior-id-and-cursor-refused").length, 1);
      assert.equal(log.filter(e => e.method === "session/new").length, 1);
      assert.equal(log.filter(e => e.method === "session/resume").length, 0);
      assert.equal(log.filter(e => e.method === "session/prompt").length, 2);
    } finally { await a.close(); }
    if (durable) {
      // The saved prefix includes both original results, not just page one.
      const b = await f.open();
      try {
        const answer = await b.prompt("after restart");
        assert.equal(answer.stopReason, "stop", answer.errorMessage);
        assert.equal(executions, 2);
        assert.equal(f.events().filter(e => e.method === "session/resume").length, 1);
        assert.deepEqual(f.events().filter(e => e.method === "session/prompt").at(-1)!.params.prompt, [{ type: "text", text: "after restart" }]);
      } finally { await b.close(); }
    }
  });
}

for (const role of ["review", "work", "integration"] as const) {
  const uid = role === "review" ? 0 : 1000;
  test(`worker caller ownership: ${role} UID ${uid} acquires, detaches and resumes`, { skip: process.getuid?.() !== uid }, async t => {
    const f = setup(t, undefined, true);
    const scope = f.host.worker!;
    scope.role = role;
    assert.equal(lstatSync(f.host.agentDir).uid, uid);
    const wrongRole = role === "review" ? "work" : "review";
    for (const patch of [{ role: wrongRole }, { sessionId: "other" }, { identity: "a".repeat(64) }]) {
      assert.throws(() => HostAgySession.acquire({ ...f.host, worker: { ...scope, ...patch } }, f.manager), /permissions and session identity/);
    }
    chmodSync(f.host.agentDir, 0o755);
    assert.throws(() => HostAgySession.acquire(f.host, f.manager), /permissions and session identity/);
    chmodSync(f.host.agentDir, 0o700);
    for (const initial of [true, false]) {
      const worker = { ...scope, initial, runId: initial ? scope.runId : "run_20260101000000_bbbbbbbb" };
      const current = { ...f.host, worker, seal: f.enroll("disposable").seal };
      const a = await f.open(undefined, undefined, current);
      try {
        const answer = await a.prompt(initial ? "initial" : "next");
        assert.equal(answer.stopReason, "stop", answer.errorMessage);
        const attached = JSON.parse(readFileSync(f.meta, "utf8"));
        assert.equal(attached.status, "clean");
        assert.equal(attached.detachedAt, undefined);
        assert.equal(lstatSync(f.meta).uid, uid);
        assert.throws(() => HostAgySession.acquire({ ...current, worker: { ...worker, initial: false } }, a.mirror), /Cannot lock/);
      } finally { await a.close(); }
      assert.ok(JSON.parse(readFileSync(f.meta, "utf8")).detachedAt);
    }
    assert.equal(f.events().filter(e => e.method === "session/new").length, 1);
    assert.equal(f.events().filter(e => e.method === "session/resume").length, 1);
    assert.deepEqual(f.events().filter(e => e.method === "session/prompt").map(e => e.params.prompt),
      [[{ type: "text", text: "initial" }], [{ type: "text", text: "next" }]]);
  });
}

test("worker caller ownership: review rejects foreign guest and store owners", { skip: process.getuid?.() !== 0 }, async t => {
  const f = setup(t, undefined, true);
  f.host.worker!.role = "review";
  // Only exercise chown on a disposable test directory where ownership changes are real.
  try { chownSync(f.host.agentDir, 1000, 1000); } catch { return t.skip("requires a mapped UID 1000"); }
  if (lstatSync(f.host.agentDir).uid !== 1000) return t.skip("requires a filesystem with stable owners");
  assert.throws(() => HostAgySession.acquire(f.host, f.manager), /permissions and session identity/);
  chownSync(f.host.agentDir, 0, 0);
  const a = await f.open();
  try { assert.equal((await a.prompt("original")).stopReason, "stop"); } finally { await a.close(); }
  chownSync(f.meta, 1000, 1000);
  const resumed = { ...f.host, worker: { ...f.host.worker!, initial: false } };
  assert.throws(() => HostAgySession.acquire(resumed, SessionManager.open(resumed.worker.sessionFile)), /permissions and session identity/);
});

for (const fault of ["unoffered", "startup"]) {
  test(`retained worker refuses prior-run input after ${fault} before dispatch`, { skip: process.getuid?.() !== 1000 }, async t => {
    const f = setup(t, undefined, true);
    const a = await f.open();
    try { assert.equal((await a.prompt("original")).stopReason, "stop"); } finally { await a.close(); }
    const worker = { ...f.host.worker!, initial: false, runId: "run_20260101000000_bbbbbbbb" };
    const b = await f.open(fault, undefined, { ...f.host, worker });
    try {
      const refusal = await b.prompt("expired run instructions");
      assert.equal(refusal.stopReason, "error");
      assert.match(refusal.errorMessage ?? "", fault === "startup" ? /temporary process/ : /thought level/);
    } finally { await b.close(); }
    const record = JSON.parse(readFileSync(f.meta, "utf8"));
    assert.equal(record.status, "clean");
    assert.ok(record.detachedAt);
    const count = f.events().length;
    const c = await f.open("approved-branch", undefined, { ...f.host, worker: { ...worker, runId: "run_20260101000000_cccccccc" } });
    try {
      const refusal = await c.prompt("current run instructions");
      assert.equal(refusal.stopReason, "error");
      assert.match(refusal.errorMessage ?? "", /Prior-run input.*last synchronized agy mirror.*start a new worker/);
      assert.doesNotMatch(refusal.errorMessage ?? "", /permissions|session identity|separate Pi session/);
    } finally { await c.close(); }
    assert.equal(f.events().length, count);
    assert.deepEqual(f.events().filter(e => e.method === "session/prompt").map(e => e.params.prompt), [[{ type: "text", text: "original" }]]);
  });
}

test("worker retained root: new disposable login, exact resume after paged tool result, no replay", { skip: process.getuid?.() !== 1000 }, async t => {
  let executions = 0;
  const f = setup(t, { durable: true, source() { executions++; return "large".repeat(24_000); } }, true);
  const initial = f.host.worker!;
  checkWorkerAgyMount(f.host.agentDir, initial.sessionId, initial);
  const a = await f.open();
  try {
    const answer = await a.prompt("test result pages worker cycle");
    assert.equal(answer.stopReason, "stop", answer.errorMessage);
    assert.ok(f.events().find(e => e.event === "reassembled")!.pages! > 1);
    assert.deepEqual(readdirSync(path.join(f.dir, "cli")).sort(), ["memory", "settings.json"]);
    assert.throws(() => HostAgySession.acquire({ ...f.host, worker: { ...initial, initial: false } }, a.mirror), /Cannot lock/);
  } finally { await a.close(); }
  const worker = { ...initial, initial: false, runId: "run_20260101000000_bbbbbbbb" };
  const resumed = { ...f.host, seal: f.enroll("fresh").seal, worker };
  checkWorkerAgyMount(resumed.agentDir, worker.sessionId, worker);
  for (const invalid of [initial, undefined, { ...worker, identity: "f".repeat(64) }]) {
    assert.throws(() => checkWorkerAgyMount(resumed.agentDir, worker.sessionId, invalid), /Cannot mount/);
  }
  assert.throws(() => checkWorkerAgyMount(resumed.agentDir, "another-session", worker), /Cannot mount/);
  const b = await f.open("compaction", undefined, resumed);
  try {
    const answer = await b.prompt("only new input");
    assert.equal(answer.stopReason, "stop", answer.errorMessage);
    assert.equal(executions, 1);
    assert.equal(f.events().filter(e => e.method === "session/resume").length, 1);
    assert.deepEqual(f.events().filter(e => e.method === "session/prompt").at(-1)!.params.prompt, [{ type: "text", text: "only new input" }]);
  } finally { await b.close(); }
  const c = await f.open("approved-branch", "changed instructions", resumed);
  try { assert.equal((await c.prompt("drift")).stopReason, "error"); } finally { await c.close(); }
  assert.equal(f.events().filter(e => e.method === "session/prompt").length, 2);
  assert.equal(f.events().filter(e => e.method === "session/new").length, 1);
});

for (const damage of ["missing", "dirty", "undetached", "identity", "session", "worker", "symlink", "permission", "leaf", "unknown-input"]) {
  test(`retained worker refuses ${damage} before any new ACP request`, { skip: process.getuid?.() !== 1000 }, async t => {
    const f = setup(t, undefined, true);
    const a = await f.open();
    try { assert.equal((await a.prompt("original")).stopReason, "stop"); } finally { await a.close(); }
    const worker = { ...f.host.worker!, initial: false, runId: "run_20260101000000_bbbbbbbb" };
    const resumed = { ...f.host, worker };
    const meta = JSON.parse(readFileSync(f.meta, "utf8"));
    if (damage === "missing") rmSync(path.join(resumed.agentDir, "agy-sessions"), { recursive: true });
    if (damage === "dirty") writeFileSync(f.meta, JSON.stringify({ ...meta, status: "dirty" }));
    if (damage === "undetached") { delete meta.detachedAt; writeFileSync(f.meta, JSON.stringify(meta)); }
    if (damage === "identity") resumed.identity = worker.identity = "0".repeat(64);
    if (damage === "session") worker.sessionId = "other";
    if (damage === "worker") worker.workerId = "worker_20260101000000_zzzzzzzz";
    if (damage === "symlink") symlinkSync(resumed.seal, path.join(f.dir, "cli", "outside"));
    if (damage === "permission") chmodSync(path.join(f.dir, "cli"), 0o755);
    if (damage === "leaf") { meta.sync.leaf = "invalid"; writeFileSync(f.meta, JSON.stringify(meta)); }
    if (damage === "unknown-input") SessionManager.open(worker.sessionFile).appendMessage({ role: "user", content: "unproven", timestamp: Date.now() });
    const count = f.events().length;
    const b = await f.open("approved-branch", undefined, resumed);
    try {
      const failure = await b.prompt("new input");
      assert.equal(failure.stopReason, "error");
      if (damage === "dirty" || damage === "undetached") assert.match(failure.errorMessage ?? "", /new worker/);
      if (damage === "permission" || damage === "worker") assert.match(failure.errorMessage ?? "", /permissions and session identity/);
      assert.equal((await b.prompt("again")).stopReason, "error");
    } finally { await b.close(); }
    assert.equal(f.events().length, count);
  });
}

test("native compactions stay informational across clean resume; usage drops generate none", async t => {
  const f = setup(t);
  for (const [index, mode] of ["compaction", "compaction", "shrink"].entries()) {
    const a = await f.open(mode);
    try {
      const answer = await a.prompt(`question ${index}`);
      assert.equal(answer.stopReason, "stop", answer.errorMessage);
      const notes = a.mirror.getEntries().flatMap(entry => entry.type === "custom" && entry.customType === AGY_COMPACTION_ENTRY
        ? [entry.data as { informational: boolean; patches: object[]; truncated: boolean }] : []);
      assert.equal(notes.length, Math.min(index + 1, 2));
      const id = hashProjection(["primary-session-1", "example"]);
      assert.deepEqual(JSON.parse(JSON.stringify(notes.at(-1))), { informational: true, truncated: false, patches: [
        { id, append: { text: "informational only" } },
        { id, status: "in_progress", summary: [{ text: "replacement" }], metadata: "omitted" },
        { id, append: { text: " appended" } },
        { id, status: "completed", error: null, metadata: null }
      ] });
      assert.doesNotMatch(JSON.stringify(a.session.messages), /informational only|private metadata|replacement/);
      assert.equal(answer.usage.input, 0);
      assert.equal(f.events().filter(e => e.method === "session/prompt").length, index + 1);
      assert.deepEqual(f.events().filter(e => e.method === "session/prompt").at(-1)!.params.prompt, [{ type: "text", text: `question ${index}` }]);
    } finally { await a.close(); }
  }
  assert.equal(f.events().filter(e => e.method === "session/resume").length, 2);
});

test("native compaction across a paged tool continuation flushes only after terminal stop", async t => {
  let calls = 0;
  const f = setup(t, { durable: true, source() { calls++; return "large".repeat(24_000); } });
  const a = await f.open("compaction");
  try {
    const answer = await a.prompt("test result pages tool cycle");
    assert.equal(answer.stopReason, "stop", answer.errorMessage);
    const entries = a.mirror.getBranch();
    const stop = entries.findIndex(e => e.type === "message" && e.message.role === "assistant" && e.message.stopReason === "stop");
    const result = entries.findIndex(e => e.type === "message" && e.message.role === "toolResult");
    const notes = entries.filter(e => e.type === "custom" && e.customType === AGY_COMPACTION_ENTRY);
    assert.equal(notes.length, 1);
    assert.ok(result >= 0 && result < stop && stop < entries.indexOf(notes[0]!));
    assert.equal(JSON.parse(readFileSync(f.meta, "utf8")).sync.leaf, entries[stop]!.id);
    assert.match(JSON.stringify(notes[0]), /informational only.*replacement.*appended.*completed.*completed/);
    assert.doesNotMatch(JSON.stringify(a.session.messages), /informational only|replacement/);
  } finally { await a.close(); }
  const b = await f.open();
  try { assert.equal((await b.prompt("continue")).stopReason, "stop"); } finally { await b.close(); }
  assert.equal(calls, 1);
  const prompts = f.events().filter(e => e.method === "session/prompt");
  assert.equal(prompts.length, 2);
  assert.deepEqual(prompts[1]!.params.prompt, [{ type: "text", text: "continue" }]);
});

test("compaction journal keeps a terminal patch after clipping, until batch capacity runs out", () => {
  const journal = new NativeCompactions();
  const id = { sessionId: "s" };
  const finish = () => journal.observe({ ...id, update: { sessionUpdate: "compaction_update", compactionId: "c", status: "completed" } });
  const chunk = (text: string) => journal.observe({ ...id, update: { sessionUpdate: "compaction_summary_chunk", compactionId: "c", content: { type: "text", text } } });
  chunk("x".repeat(9000));
  finish();
  const batch = journal.drain()!;
  assert.equal(batch.truncated, true);
  assert.equal(batch.clipped, true);
  assert.equal(batch.exhausted, undefined);
  assert.equal(batch.patches.length, 2);
  assert.equal(Reflect.get(batch.patches[0]!, "append").text.length, 8192);
  assert.equal(Reflect.get(batch.patches[1]!, "status"), "completed");
  for (let i = 0; i < 257; i++) finish();
  const full = journal.drain()!;
  assert.equal(full.patches.length, 256);
  assert.ok(full.exhausted && full.truncated && !full.clipped);
  for (let i = 0; i < 8; i++) chunk("x".repeat(8192));
  const bytes = journal.drain()!;
  assert.ok(bytes.exhausted && bytes.truncated && !bytes.clipped);
  assert.ok(Buffer.byteLength(JSON.stringify(bytes)) <= 65536);
});

test("compaction journal preserves explicit clears and bounds diagnostic content", () => {
  const journal = new NativeCompactions();
  const base = { sessionUpdate: "compaction_update" as const, compactionId: "a", status: "cancelled" };
  for (const summary of [null, [], [{ type: "text" as const, text: "長".repeat(100_000) }]]) {
    journal.observe({ sessionId: "s", update: { ...base, summary } });
  }
  const note = journal.drain()!;
  assert.equal(note.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(note)) <= 65536);
  assert.equal(Reflect.get(note.patches[0]!, "summary"), null);
  assert.deepEqual(Reflect.get(note.patches[1]!, "summary"), []);
  assert.equal(journal.drain(), undefined);
});

test("native ACP restart ignores handoff bound, remembers state and sends only the new user input", async t => {
  const f = setup(t);
  const a = await f.open();
  try {
    const answer = await a.prompt("NONCE-123456" + "a".repeat(70_000));
    assert.equal(answer.stopReason, "stop", answer.errorMessage);
    const sync = JSON.parse(readFileSync(f.meta, "utf8"));
    assert.deepEqual(f.beforeAppend, ["dirty"], "ACP completed before Pi persisted the event");
    assert.equal(sync.status, "clean");
    assert.equal(sync.detachedAt, undefined, "a completed local turn alone is not a restart receipt");
    assert.equal(sync.sync.leaf, a.mirror.getLeafId());
    assert.equal(sync.thought, "low");
    assert.ok(!JSON.stringify(sync).includes("NONCE"));
    assert.equal(lstatSync(f.meta).mode & 0o777, 0o600);
    assert.equal(lstatSync(f.dir).mode & 0o777, 0o700);
  } finally { await a.close(); }
  assert.ok(Number.isSafeInteger(JSON.parse(readFileSync(f.meta, "utf8")).detachedAt));
  const b = await f.open();
  try {
    const answer = await b.prompt("recall");
    assert.equal(answer.stopReason, "stop", answer.errorMessage);
    assert.ok(answer.content.some(x => x.type === "text" && x.text === "NONCE-123456"));
    b.session.setThinkingLevel("high");
    assert.equal((await b.prompt("next")).stopReason, "stop");
    assert.equal(JSON.parse(readFileSync(f.meta, "utf8")).thought, "high");
  } finally { await b.close(); }
  const methods = f.events().map(e => e.method);
  assert.equal(methods.filter(m => m === "session/new").length, 1);
  assert.equal(methods.filter(m => m === "session/resume").length, 1);
  assert.deepEqual(f.events().filter(e => e.method === "session/prompt")[1]!.params.prompt, [{ type: "text", text: "recall" }]);
});

for (const [phase, resumed] of [["resume", true], ["model", false], ["model", true]] as const) {
  test(`ordered ${phase} announcement on ${resumed ? "resumed" : "new"} channel requires its matching reply`, async t => {
    const specific = phase === "model" ? ["withdraw-thought", "other-model", "must-be-plain", "must-think"] : ["replay"];
    const positives = ["valid", "foreign", "extensions", "item-extension"];
    if (phase === "model") positives.push("add", "remove", "rename");
    for (const fault of [...positives, "missing", "invalid", "duplicate", "dropped", "withdraw-model",
      "conflict", "contradict", "absent", "rejected", "after", "two-step", "veto-then-valid", "option-name", "item-name",
      "group-name", "group-loss", "group-change", "group-flat", "group-toggle", "extra-choice", "reply-id", "reply-order",
      "reply-category", "reply-values", ...specific]) {
      const f = setup(t);
      if (resumed) {
        const seed = await f.open();
        try { assert.equal((await seed.prompt("seed")).stopReason, "stop"); }
        finally { await seed.close(); }
      }
      const active = await f.open({ phase, fault });
      const accepted = positives.includes(fault);
      const thought = fault === "remove" ? null : "low";
      try {
        const reply = await active.prompt("check");
        assert.equal(reply.stopReason, accepted ? "stop" : "error", `${fault}: ${reply.errorMessage}`);
        if (accepted) assert.ok(reply.content.some(block => block.type === "text" && block.text === `agy[${model}|${thought ?? "none"}] echo: check`), fault);
        if (fault === "must-be-plain") assert.match(reply.errorMessage ?? "", /advertises a thought level/);
        if (fault === "must-think") assert.match(reply.errorMessage ?? "", /exposed 0 thought-level selectors/);
        if (fault === "after") assert.match(reply.errorMessage ?? "", /thought_level=current-mismatch/);
        if (fault === "replay") assert.match(reply.errorMessage ?? "", /Unexpected agy replay/);
      } finally { await active.close(); }
      const events = f.events();
      const dispatched = accepted || fault === "after";
      assert.equal(events.filter(e => e.method === "session/resume").length, Number(resumed), fault);
      assert.equal(events.filter(e => e.method === "session/prompt").length, Number(resumed) + Number(dispatched), fault);
      assert.equal(f.launches, resumed ? 2 : 1, fault);
      const meta = JSON.parse(readFileSync(f.meta, "utf8"));
      assert.equal(meta.status === "dirty", fault === "after", fault);
      if (accepted) {
        assert.equal(meta.status, "clean");
        assert.ok(Number.isSafeInteger(meta.detachedAt));
        assert.equal(meta.thought, thought);
      }
    }
  });
}

test("an unchanged-model fence cannot acquire a thought selector", async t => {
  const f = setup(t);
  const a = await f.open("plain-fence");
  try {
    assert.equal((await a.prompt("seed")).stopReason, "stop");
    assert.match((await a.prompt("no dispatch")).errorMessage ?? "", /unexpected agy selector update/);
    assert.equal(f.events().filter(e => e.method === "session/prompt").length, 1);
  } finally { await a.close(); }
});

// Same snapshots, different response order. The timing bit can be yes for
// genuine drift if an earlier setter notification was also seen.
for (const channel of ["new", "resumed"]) for (const scenario of [
  "config-before-set", "config-after-set", "config-after-start", "config-after-split", "config-drift", "config-both"
]) {
  test(`durable selector update: ${channel} ${scenario}`, async t => {
    const f = setup(t);
    const resumed = channel === "resumed";
    if (resumed) {
      const seed = await f.open();
      try { assert.equal((await seed.prompt("seed")).stopReason, "stop"); }
      finally { await seed.close(); }
    }
    const active = await f.open(scenario);
    const accepted = scenario === "config-before-set";
    try {
      const reply = await active.prompt("observe selectors");
      assert.equal(reply.stopReason, accepted ? "stop" : "error", reply.errorMessage);
      if (!accepted) {
        const seen = scenario === "config-both" ? "yes" : "no";
        assert.ok(reply.errorMessage?.endsWith(
          `model=match; thought_level=current-mismatch; channel=${channel}; config-seen-during-confirm=${seen}.`), reply.errorMessage);
      }
    } finally { await active.close(); }
    const before = readFileSync(f.meta, "utf8");
    const marker = JSON.parse(before);
    assert.equal(marker.status, accepted ? "clean" : "dirty");
    if (accepted) assert.ok(Number.isSafeInteger(marker.detachedAt));
    else {
      assert.equal(marker.detachedAt, undefined);
      const reopened = await f.open();
      try { assert.match((await reopened.prompt("new input")).errorMessage ?? "", /interrupted before Pi/); }
      finally { await reopened.close(); }
      assert.equal(readFileSync(f.meta, "utf8"), before);
    }
    const expected = resumed ? 2 : 1;
    assert.equal(f.launches, expected, "no launch on dirty reopen");
    const events = f.events();
    assert.equal(events.filter(e => e.event === "spawn").length, expected);
    assert.equal(events.filter(e => e.method === "session/resume").length, resumed ? 1 : 0);
    assert.equal(events.filter(e => e.method === "session/set_config_option").length, scenario === "config-after-start" ? expected - 1 : expected);
    assert.equal(events.filter(e => e.method === "session/prompt").length, expected, "no replay");
  });
}

for (const resumed of [false, true]) {
  test(`a dropped duplicate before a setter reply blocks the ${resumed ? "resumed" : "new"} prompt`, async t => {
    const f = setup(t);
    if (resumed) {
      const seed = await f.open();
      try { assert.equal((await seed.prompt("seed")).stopReason, "stop"); }
      finally { await seed.close(); }
    }
    const active = await f.open("config-dropped");
    try { assert.match((await active.prompt("refuse before dispatch")).errorMessage ?? "", /unexpected agy selector update.*start a separate Pi session/); }
    finally { await active.close(); }
    assert.equal(f.events().filter(e => e.method === "session/prompt").length, resumed ? 1 : 0);
    assert.notEqual(JSON.parse(readFileSync(f.meta, "utf8")).status, "dirty");
  });

  test(`a post-stop selector change survives an unchanged ${resumed ? "resumed" : "new"} channel fence`, async t => {
    const f = setup(t);
    if (resumed) {
      const seed = await f.open();
      try { assert.equal((await seed.prompt("seed")).stopReason, "stop"); }
      finally { await seed.close(); }
    }
    const active = await f.open("config-after-stop");
    try {
      assert.equal((await active.prompt("first")).stopReason, "stop");
      assert.match((await active.prompt("must not dispatch")).errorMessage ?? "", /unexpected agy selector update/);
    } finally { await active.close(); }
    assert.equal(f.events().filter(e => e.method === "session/prompt").length, resumed ? 2 : 1);
  });
}

test("a worker with a latched config fault needs a new worker", async t => {
  const f = setup(t, undefined, true);
  const active = await f.open("config-dropped");
  try { assert.match((await active.prompt("no dispatch")).errorMessage ?? "", /no prompt sent.*start a new worker/); }
  finally { await active.close(); }
  assert.equal(f.events().some(e => e.method === "session/prompt"), false);
});

for (const kind of ["missing", "unsupported", "system", "branch", "approved-branch", "replay", "denied"]) {
  test(`native restore: ${kind}`, async t => {
    const f = setup(t);
    const a = await f.open();
    try { assert.equal((await a.prompt("original")).stopReason, "stop"); } finally { await a.close(); }
    const b = await f.open(kind, kind === "system" ? "different instructions" : undefined);
    try {
      if (kind.endsWith("branch")) {
        const prior = b.mirror.getBranch().find(entry => entry.type === "message" && entry.message.role === "user");
        assert.ok(prior);
        b.mirror.branch(prior.id);
        b.session.refreshContext();
      }
      const answer = await b.prompt("recall");
      const prompts = f.events().filter(e => e.method === "session/prompt");
      if (kind !== "approved-branch") {
        assert.equal(answer.stopReason, "error");
        assert.equal(prompts.length, 1, "no replay and no session fallback on ambiguous restore");
        assert.equal(f.events().filter(e => e.method === "session/new").length, 1);
      } else {
        assert.equal(answer.stopReason, "stop", answer.errorMessage);
        assert.equal(prompts.length, 2);
        assert.equal(prompts[1]!.params.prompt.length, 2);
        assert.equal(f.events().filter(e => e.method === "session/new").length, 2);
        assert.equal(f.events().filter(e => e.method === "session/resume").length, 0);
      }
    } finally { await b.close(); }
  });
}

const large = "known-prefix-" + "p".repeat(70_000);

// These are integration checks against Pi's provider continuation contract, not
// a replacement scheduler in the adapter. The fake receives real ACP prompts.
test("pending tools defer mixed steering, context and follow-up in receipt order until native stop", async t => {
  const f = setup(t, undefined, false, async (session, index) => {
    if (index === 1) {
      await session.sendCustomMessage({ customType: "async-shell", content: "job finished", display: true, details: { jobId: "fixture" } }, { triggerTurn: true, deliverAs: "steer" });
      await session.sendCustomMessage({ customType: "worker-run", content: "context only", display: false }, { triggerTurn: false });
      await session.followUp("check the report");
    } else {
      await session.sendCustomMessage({ customType: "worker-run", content: "worker settled", display: true }, { triggerTurn: true, deliverAs: "steer" });
      await session.steer("also check tests");
    }
  });
  const a = await f.open();
  try {
    await a.session.prompt("test two profile reads");
    const branch = a.mirror.getBranch();
    assert.deepEqual(f.effects, ["dirty", "dirty"]);
    assert.deepEqual(branch.flatMap(entry => entry.type === "message" && entry.message.role === "toolResult" ? [entry.message.toolName] : []), ["read_many", "read_many"]);
    assert.deepEqual(branch.flatMap(entry => entry.type === "custom_message" ? [[entry.customType, entry.display, entry.content, entry.details]] : []), [
      ["async-shell", true, "job finished", { jobId: "fixture" }], ["worker-run", false, "context only", undefined], ["worker-run", true, "worker settled", undefined]
    ]);
    assert.equal(JSON.parse(readFileSync(f.meta, "utf8")).status, "clean");
    assert.equal(a.session.pendingMessageCount, 0);
  } finally { await a.close(); }
  const b = await f.open();
  try { assert.equal((await b.prompt("after restart")).stopReason, "stop"); } finally { await b.close(); }
  assert.deepEqual(f.events().filter(e => e.method === "session/prompt").map(e => e.params.prompt), [
    ["test two profile reads"], ["job finished"], ["context only", "check the report"], ["worker settled"], ["also check tests"], ["after restart"]
  ].map(texts => texts.map(text => ({ type: "text", text }))));
  assert.equal(f.events().filter(e => e.method === "session/new").length, 1);
  assert.equal(f.events().filter(e => e.method === "session/resume").length, 1);
});

test("deferred context alone never triggers inference, and a clean restart delivers it exactly once", async t => {
  const f = setup(t, undefined, false, async session => {
    await session.sendCustomMessage({ customType: "worker-run", content: "context only", display: false }, { triggerTurn: false });
  });
  const a = await f.open();
  try {
    await a.session.prompt("test profile read");
    assert.equal(f.events().filter(e => e.method === "session/prompt").length, 1);
    assert.equal(a.mirror.getBranch().at(-1)?.type, "custom_message");
    assert.equal(JSON.parse(readFileSync(f.meta, "utf8")).status, "clean");
  } finally { await a.close(); }
  const b = await f.open();
  try { assert.equal((await b.prompt("after restart")).stopReason, "stop"); } finally { await b.close(); }
  assert.deepEqual(f.events().filter(e => e.method === "session/prompt").map(e => e.params.prompt), [
    [{ type: "text", text: "test profile read" }], [{ type: "text", text: "context only" }, { type: "text", text: "after restart" }]
  ]);
  assert.deepEqual(f.effects, ["dirty"]);
});

for (const fault of ["effect", "result", "changed"]) test(`pending input is not replayed after ${fault} interruption`, async t => {
  const f = setup(t, undefined, false, async session => {
    await session.steer("unsent");
    await session.sendCustomMessage({ customType: "worker-run", content: "not delivered", display: true }, { triggerTurn: false });
  });
  const a = await f.open(fault);
  try {
    await a.session.prompt("test profile read");
    assert.deepEqual(a.session.getSteeringMessages(), ["unsent"]);
    assert.equal(a.mirror.getBranch().some(e => e.type === "custom_message"), false);
    assert.equal(JSON.parse(readFileSync(f.meta, "utf8")).status, "dirty");
    await assert.rejects(a.session.prompt("do not auto-drain"), /Undelivered input/);
  } finally { await a.close(); }
  const b = await f.open();
  try { assert.equal((await b.prompt("next")).stopReason, "error"); } finally { await b.close(); }
  assert.equal(f.events().filter(e => e.method === "session/prompt").length, 1);
  assert.deepEqual(f.effects, ["dirty"]);
});

test("long clean boundary: custom completions and model toggles deliver only ordered new text", async t => {
  const f = setup(t);
  const a = await f.open();
  try {
    assert.equal((await a.prompt(large)).stopReason, "stop");
    await a.session.sendCustomMessage({ customType: "async-shell", content: "shell finished", display: true }, { triggerTurn: true });
    await a.session.waitForIdle();
    await a.session.setModel(a.models.getModel("other", "other-model")!);
    await a.session.setModel(a.models.getModel("agy", model)!);
    a.session.setThinkingLevel("low");
    assert.equal((await a.prompt("after toggle")).stopReason, "stop");
    await a.session.sendCustomMessage({ customType: "worker", content: "worker settled", display: true });
  } finally { await a.close(); }
  const b = await f.open();
  try { assert.equal((await b.prompt("after restart")).stopReason, "stop"); } finally { await b.close(); }
  const events = f.events();
  assert.equal(events.filter(e => e.method === "session/new").length, 1);
  assert.equal(events.filter(e => e.method === "session/resume").length, 1);
  assert.deepEqual(events.filter(e => e.method === "session/prompt").slice(1).map(e => e.params.prompt), [
    [{ type: "text", text: "shell finished" }], [{ type: "text", text: "after toggle" }],
    [{ type: "text", text: "worker settled" }, { type: "text", text: "after restart" }]
  ]);
});

for (const fault of ["startup", "verify"]) {
  test(`first ${fault} failure preserves positive initialized but undispatched evidence`, async t => {
    const f = setup(t);
    const a = await f.open(fault);
    try {
      assert.equal((await a.prompt("not dispatched")).stopReason, "error");
      assert.equal(JSON.parse(readFileSync(f.meta, "utf8")).status, "initialized");
    } finally { await a.close(); }
    const b = await f.open();
    try { assert.equal((await b.prompt("next input")).stopReason, "stop"); } finally { await b.close(); }
    assert.deepEqual(f.events().filter(e => e.method === "session/prompt").map(e => e.params.prompt), [
      [{ type: "text", text: "not dispatched" }, { type: "text", text: "next input" }]
    ]);
  });
}

for (const fault of ["unoffered", "unoffered-crash"]) {
  test(`reopen ${fault}: prior detach revoked even if preflight prevents dispatch`, async t => {
    const f = setup(t);
    const a = await f.open();
    try { assert.equal((await a.prompt(large)).stopReason, "stop"); } finally { await a.close(); }
    const before = JSON.parse(readFileSync(f.meta, "utf8"));
    const b = await f.open(fault);
    const crashed = fault === "unoffered-crash";
    try {
      assert.equal((await b.prompt("retained input")).stopReason, "error");
      const reopened = JSON.parse(readFileSync(f.meta, "utf8"));
      assert.equal(reopened.status, "clean");
      assert.equal(reopened.detachedAt, undefined);
      assert.deepEqual(reopened.sync, before.sync);
    } finally {
      if (crashed) await assert.rejects(b.close(), /clean native shutdown/);
      else await b.close();
    }
    const after = JSON.parse(readFileSync(f.meta, "utf8"));
    if (crashed) assert.equal(after.detachedAt, undefined);
    else assert.ok(after.detachedAt > before.detachedAt);
    const c = await f.open();
    try {
      const answer = await c.prompt("retry");
      if (crashed) assert.match(answer.errorMessage ?? "", /shut down cleanly/);
      else assert.equal(answer.stopReason, "stop", answer.errorMessage);
    } finally { await c.close(); }
    assert.deepEqual(f.events().filter(e => e.method === "session/prompt").slice(1).map(e => e.params.prompt),
      crashed ? [] : [[{ type: "text", text: "retained input" }, { type: "text", text: "retry" }]]);
    assert.equal(f.events().filter(e => e.method === "session/new").length, 1);
  });
}

for (const mode of ["same-write", "immediate", "delayed"]) for (const resumed of [false, true]) {
  test(`late ${mode} chunks cannot bleed into the next ${resumed ? "resumed" : "fresh"} reply`, async t => {
    const f = setup(t);
    if (resumed) {
      const a = await f.open();
      try { assert.equal((await a.prompt(large)).stopReason, "stop"); } finally { await a.close(); }
    }
    const b = await f.open(mode);
    try {
      for (const text of ["second", "third", "fourth"]) {
        if (mode === "delayed" && text !== "second") await new Promise(resolve => setTimeout(resolve, 100));
        const result = await b.prompt(text);
        assert.equal(result.stopReason, "stop", result.errorMessage);
        const actual = result.content.map(block => block.type === "text" ? block.text : "").join("");
        assert.equal(actual, `agy[${model}|low] echo: ${text}`, "keep both valid chunks and no stale data");
      }
      assert.equal(JSON.parse(readFileSync(f.meta, "utf8")).status, "clean");
    } finally { await b.close(); }
    assert.equal(f.events().filter(e => e.method === "session/prompt").length, resumed ? 4 : 3);
  });
}

test("failed prompt barrier never dispatches a new prompt", async t => {
  const f = setup(t);
  const a = await f.open("reject-fence");
  try {
    assert.equal((await a.prompt("hello")).stopReason, "stop");
    assert.equal((await a.prompt("second")).stopReason, "error");
    assert.equal(JSON.parse(readFileSync(f.meta, "utf8")).status, "clean");
    assert.equal(f.events().filter(e => e.method === "session/prompt").length, 1);
  } finally { await a.close(); }
});

test("no close capability refuses before opening a durable thread", async t => {
  const f = setup(t);
  const a = await f.open("no-close");
  try { assert.match((await a.prompt("test")).errorMessage ?? "", /session\/close/); } finally { await a.close(); }
  assert.equal(f.events().filter(e => e.method?.startsWith("session/")).length, 0);
});

test("an error assistant without positive first-use evidence is not known to be unsent", async t => {
  const f = setup(t);
  const a = await f.open("verify");
  try { assert.equal((await a.prompt("refused")).stopReason, "error"); } finally { await a.close(); }
  rmSync(f.dir, { recursive: true });
  const b = await f.open();
  try {
    assert.match((await b.prompt("retry")).errorMessage ?? "", /without its native binding/);
    assert.equal(existsSync(path.join(f.root, "events")), false);
  } finally { await b.close(); }
});

test("a foreign response is not a selection-only toggle or an unsent suffix", async t => {
  const f = setup(t);
  const a = await f.open();
  try {
    const first = await a.prompt("original");
    a.mirror.appendMessage({ role: "user", content: "other turn", timestamp: Date.now() });
    a.mirror.appendMessage({ ...first, provider: "other", model: "other-model" });
    a.session.refreshContext();
    assert.equal((await a.prompt("next")).stopReason, "error");
    assert.equal(f.events().filter(e => e.method === "session/prompt").length, 1);
  } finally { await a.close(); }
});

test("an orphaned CLI directory without the initialized marker is not evidence of first use", t => {
  const f = setup(t);
  const first = HostAgySession.acquire(f.host, f.manager);
  first.close();
  rmSync(f.meta);
  assert.throws(() => HostAgySession.acquire(f.host, f.manager), /Missing agy session/);
});

for (const kind of ["legacy", "fork-user", "fork-crash"]) {
  for (const approved of [false, true]) {
    test(`${kind} pre-existing text cannot be promoted to a live input (handoff=${approved})`, async t => {
      const f = setup(t);
      const prior = "AMBIGUOUS-OLD-REQUEST";
      let target = f.manager.getSessionFile()!;
      if (kind === "fork-crash") {
        const parent = await f.open("dispatch");
        try { assert.equal((await parent.prompt(prior)).stopReason, "error"); }
        finally { await parent.close(); }
      } else {
        f.manager.appendModelChange("agy", model);
        f.manager.appendMessage({ role: "user", content: prior, timestamp: Date.now() });
        if (kind === "fork-user") {
          const interrupted = HostAgySession.acquire(f.host, f.manager);
          interrupted.begin("test-parent-id", selection);
          interrupted.close();
        }
      }
      if (kind !== "legacy") {
        const source = SessionManager.open(target);
        target = source.createBranchedSession(source.getLeafId()!)!;
      }
      const b = await f.open(approved ? "approved-branch" : undefined, undefined, f.host, target);
      try {
        const answer = await b.prompt("status?");
        assert.equal(answer.stopReason, approved ? "stop" : "error", answer.errorMessage);
        if (!approved) assert.match(answer.errorMessage ?? "", /Cannot prove agy continuity/);
      } finally { await b.close(); }
      const prompts = existsSync(path.join(f.root, "events")) ? f.events().filter(e => e.method === "session/prompt") : [];
      assert.equal(prompts.length, (kind === "fork-crash" ? 1 : 0) + Number(approved));
      if (approved) {
        const sent = prompts.at(-1)!.params.prompt;
        assert.equal(sent.length, 2);
        assert.deepEqual(sent[0], { type: "text", text: "status?" });
        assert.match(JSON.stringify(sent[1]), /reference only/);
        assert.ok(JSON.stringify(sent[1]).includes(prior));
      }
      if (kind !== "legacy") assert.equal(JSON.parse(readFileSync(f.meta, "utf8")).status, "dirty");
    });
  }
}

test("an inherited tip cannot itself become the live question, even on a confirmed handoff", t => {
  const f = setup(t);
  f.manager.appendMessage({ role: "user", content: "unknown", timestamp: Date.now() });
  const inherited = f.manager.getLeafId();
  const lease = HostAgySession.acquire(f.host, f.manager);
  try {
    lease.noteFirstInput(inherited);
    assert.equal(JSON.parse(readFileSync(f.meta, "utf8")).firstInput, null);
    assert.throws(() => lease.checkHandoffInput(inherited, "unknown"), /new user message/);
    const abandoned = f.manager.appendMessage({ role: "user", content: "other branch", timestamp: Date.now() });
    f.manager.branch(inherited!);
    assert.throws(() => lease.checkHandoffInput(abandoned, "unknown"), /new user message/);
  } finally { lease.close(); }
});

test("same-process retry after failed resume explains the missing clean close", async t => {
  const f = setup(t);
  const a = await f.open();
  try { assert.equal((await a.prompt("original")).stopReason, "stop"); } finally { await a.close(); }
  const b = await f.open("denied");
  try {
    assert.equal((await b.prompt("first attempt")).stopReason, "error");
    assert.match((await b.prompt("retry")).errorMessage ?? "", /did not shut down cleanly/);
    assert.equal(f.events().filter(entry => entry.method === "session/prompt").length, 1);
  } finally { await b.close(); }
});

function addOtherTurn(manager: SessionManager, text: string) {
  manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
  return manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "other reply" }],
    api: "openai-completions", provider: "other", model: "other-model", stopReason: "stop", timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
}

for (const first of ["verify", "declined", "startup"]) {
  test(`unanchored ${first} refusal: restart requires consent and sends earlier inputs only as reference`, async t => {
    const f = setup(t);
    addOtherTurn(f.manager, "earlier provider");
    const a = await f.open(first);
    try { assert.equal((await a.prompt("declined input")).stopReason, "error"); } finally { await a.close(); }
    const record = JSON.parse(readFileSync(f.meta, "utf8"));
    assert.equal(record.firstInput, null);
    assert.equal(record.refusals.length, 1);
    assert.ok(!JSON.stringify(record).includes("declined input"));
    const b = await f.open();
    try { assert.equal((await b.prompt("unconfirmed input")).stopReason, "error"); } finally { await b.close(); }
    assert.equal(existsSync(path.join(f.root, "events")), false);
    const c = await f.open("approved-branch");
    try { assert.equal((await c.prompt("fresh question")).stopReason, "stop"); } finally { await c.close(); }
    const prompts = f.events().filter(e => e.method === "session/prompt");
    assert.equal(prompts.length, 1);
    const blocks = prompts[0]!.params.prompt;
    assert.equal(blocks.length, 2);
    assert.deepEqual(blocks[0], { type: "text", text: "fresh question" });
    assert.match(JSON.stringify(blocks[1]), /reference only.*earlier provider.*declined input.*unconfirmed input/);
  });
}

test("a copied failure on a new entry is not a witnessed pre-dispatch refusal", async t => {
  const f = setup(t);
  addOtherTurn(f.manager, "other model");
  const a = await f.open("declined");
  try {
    const error = await a.prompt("not sent");
    assert.equal(error.stopReason, "error");
    a.mirror.appendMessage({ ...error });
    a.session.refreshContext();
    assert.match((await a.prompt("same process")).errorMessage ?? "", /without its native binding/);
  } finally { await a.close(); }
  const b = await f.open("approved-branch");
  try { assert.match((await b.prompt("new")).errorMessage ?? "", /without its native binding/); } finally { await b.close(); }
  assert.equal(existsSync(path.join(f.root, "events")), false);
});

test("tree before first dispatch: only a post-admission question on the selected path is live", async t => {
  const f = setup(t);
  const branchPoint = addOtherTurn(f.manager, "kept context");
  addOtherTurn(f.manager, "abandoned branch");
  const a = await f.open("approved-branch");
  try {
    a.mirror.branch(branchPoint);
    a.session.refreshContext();
    const result = await a.prompt("new question");
    assert.equal(result.stopReason, "stop", result.errorMessage);
  } finally { await a.close(); }
  const prompt = f.events().find(e => e.method === "session/prompt")!.params.prompt;
  assert.deepEqual(prompt[0], { type: "text", text: "new question" });
  assert.match(JSON.stringify(prompt[1]), /reference only.*kept context/);
  assert.doesNotMatch(JSON.stringify(prompt), /abandoned branch/);
});

test("an invalid channel refuses synchronously before a request can be marked sent", () => {
  const channel = new PrimaryChannel("test");
  assert.throws(() => channel.checkReady(), /no prompt sent/);
  assert.throws(() => channel.prompt([{ type: "text", text: "unused" }]), /no prompt sent/);
});

test("a failed account close prevents registry publication and leaves the registration unchanged", async t => {
  let published = 0, registrations = 0;
  const api = { on() {}, registerProvider() { registrations++; } } as unknown as ExtensionAPI;
  const input = () => { throw new Error("no launch"); };
  const catalog = [geminiCombination(model, ["low"])];
  const update = registerLocalAgyPrimary(api, input, catalog);
  const close = t.mock.method(AgyPrimaryRuntime.prototype, "dispose", async () => { throw new Error("close failed"); });
  await assert.rejects(update(catalog, input, "test", () => published++), /close failed/);
  assert.deepEqual([published, registrations], [0, 1]);
  close.mock.restore();
  await update(catalog, input, "test", () => published++);
  assert.deepEqual([published, registrations], [1, 2]);
});

test("canonical dedicated external source retains exact seal and keyring binding", t => {
  const f = setup(t);
  const agentDir = path.join(f.root, "separate-agent");
  mkdirSync(agentDir, { mode: 0o700 });
  const lease = HostAgySession.acquire({ ...f.host, agentDir }, f.manager);
  try {
    assert.equal(lease.authorizeMount(f.host.seal, path.join(f.host.seal, "keyring")), lease.cli);
    assert.throws(() => lease.authorizeMount(f.host.seal, path.join(f.root, "other")));
  } finally { lease.close(); }
});

test("unverified custom media cannot be discarded or appended to a native turn", async t => {
  const f = setup(t);
  const a = await f.open();
  try {
    assert.equal((await a.prompt(large)).stopReason, "stop");
    await a.session.sendCustomMessage({ customType: "media", content: [{ type: "image", mimeType: "image/png", data: "YQ==" }], display: true });
    const failure = await a.prompt("next");
    assert.match(failure.errorMessage ?? "", /text/i);
    assert.equal(f.events().filter(e => e.method === "session/prompt").length, 1);
  } finally { await a.close(); }
});

test("lease is exclusive even across accounts; seed copied only once, keyring not copied", t => {
  const f = setup(t), second = f.enroll("alternate");
  const first = HostAgySession.acquire(f.host, f.manager);
  try {
    assert.throws(() => HostAgySession.acquire(f.host, f.manager), /Cannot lock/);
    assert.throws(() => HostAgySession.acquire(second, f.manager, true), /Cannot lock/);
    const keyring = path.join(f.host.seal, "keyring");
    assert.equal(first.authorizeMount(f.host.seal, keyring), first.cli);
    assert.throws(() => first.authorizeMount(second.seal, keyring));
    assert.throws(() => first.authorizeMount(f.host.seal, path.join(second.seal, "keyring")));
    assert.equal(existsSync(path.join(f.dir, "keyring")), false);
    assert.deepEqual(readdirSync(first.cli), ["settings.json"], "do not copy unrelated conversations or opaque caches");
    writeFileSync(path.join(first.cli, "settings.json"), "changed");
    first.begin("fake", selection); first.complete("leaf", []); first.detached("fake");
  } finally { first.close(); }
  const next = HostAgySession.acquire(f.host, f.manager);
  try {
    assert.equal(readFileSync(path.join(next.cli, "settings.json"), "utf8"), "changed");
    assert.equal(readFileSync(path.join(f.host.seal, "antigravity-cli/settings.json"), "utf8"), "test-only");
  } finally { next.close(); }
  assert.throws(() => HostAgySession.acquire(second, f.manager), /another agy enrollment/);
  const switched = HostAgySession.acquire(second, f.manager, true);
  try { assert.notEqual(switched.cli, first.cli); assert.equal(switched.match(selection, [], []), undefined); }
  finally { switched.close(); }
});

test("dirty crash marker refuses pre-dispatch, even if the remembered CLI ID could be loaded", async t => {
  const f = setup(t);
  const interrupted = HostAgySession.acquire(f.host, f.manager);
  interrupted.begin("primary-session-1", selection);interrupted.close();
  assert.throws(() => HostAgySession.acquire(f.enroll("other"), f.manager, true), /interrupted before Pi/, "switch consent cannot clear an ambiguous prior dispatch");
  const opened = await f.open();
  try {
    const failure = await opened.prompt("do not replay");
    assert.match(failure.errorMessage ?? "", /interrupted before Pi/);
    assert.equal(existsSync(path.join(f.root, "events")), false);
  } finally { await opened.close(); }
});

for (const crash of ["dispatch", "partial-eof", "effect", "result", "shutdown"]) {
  test(`interruption at ${crash} cannot replay a request or tool`, { timeout: 30_000 }, async t => {
    const f = setup(t);
    // Use a short alias for the MCP socket even in deep CI/workspace paths.
    const fd = openSync(f.root, "r"), previous = process.env.TMPDIR;
    process.env.TMPDIR = `/proc/${process.pid}/fd/${fd}`;
    try {
      const a = await f.open(crash);
      try {
        const reply = await a.prompt(["effect", "result"].includes(crash) ? "test profile read" : "request");
        assert.equal(reply.stopReason === "stop", crash === "shutdown");
      } finally {
        if (crash === "shutdown") await assert.rejects(a.close(), /clean native shutdown/);
        else await a.close();
      }
      const before = readFileSync(f.meta, "utf8");
      const marker = JSON.parse(before);
      assert.equal(marker.status, crash === "shutdown" ? "clean" : "dirty");
      assert.equal(marker.detachedAt, undefined);
      const b = await f.open();
      try {
        assert.match((await b.prompt("new input")).errorMessage ?? "", /interrupted|shut down cleanly/);
        assert.equal(readFileSync(f.meta, "utf8"), before, "retained recovery evidence");
        assert.equal(f.events().filter(x => x.method === "session/prompt").length, 1);
        assert.equal(f.events().filter(x => x.method === "session/new").length, 1);
        assert.deepEqual(f.effects, ["effect", "result"].includes(crash) ? ["dirty"] : []);
      } finally { await b.close(); }
    } finally {
      if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous;
      closeSync(fd);
    }
  });
}

for (const missing of ["session.json", "cli", "both"]) {
  test(`missing ${missing} is not a fresh session`, async t => {
    const f = setup(t);
    const a = await f.open();
    try { assert.equal((await a.prompt("seed")).stopReason, "stop"); } finally { await a.close(); }
    rmSync(missing === "both" ? path.join(f.root, "agy-sessions") : path.join(f.dir, missing), { recursive: true });
    const b = await f.open();
    try {
      assert.match((await b.prompt("again")).errorMessage ?? "", /Missing agy session state|without its native binding/);
      assert.equal(f.events().filter(x => x.method === "session/prompt").length, 1);
      assert.equal(f.events().filter(x => x.method === "session/new").length, 1);
    } finally { await b.close(); }
  });
}

for (const fault of ["directory", "link", "metadata", "malformed", "session-id"]) {
  test(`private state refuses ${fault}`, t => {
    const f = setup(t);
    const lease = HostAgySession.acquire(f.host, f.manager);
    lease.begin("fake", selection); lease.complete("leaf", []); lease.detached("fake"); lease.close();
    if (fault === "directory") chmodSync(f.dir, 0o775);
    if (fault === "link") symlinkSync(f.host.seal, path.join(lease.cli, "alias"));
    if (fault === "metadata") chmodSync(f.meta, 0o644);
    if (fault === "malformed") writeFileSync(f.meta, "{");
    if (fault === "session-id") writeFileSync(f.meta, JSON.stringify({ ...JSON.parse(readFileSync(f.meta, "utf8")), piSessionId: "wrong" }));
    assert.throws(() => HostAgySession.acquire(f.host, f.manager), /Unsafe|Invalid/);
  });
}

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";
import test from "node:test";
import { InMemoryCredentialStore, normalizeContext, type Model, type Tool, type TranscriptContext } from "@earendil-works/pi-ai";
import { stream as streamOpenAICodexResponses } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
  type ToolDefinition
} from "@earendil-works/pi-coding-agent";
import {
  MANAGED_WORKER_TOOL_NAMES,
  WORKER_CACHE_LINEAGE_MAX_BYTES,
  managedWorkerToolNames,
  continueWorkerCacheLineage,
  createWorkerCacheLineageRuntime,
  prepareWorkerCacheLineage,
  registerParentCacheLineageCapture,
  registerWorkerCacheLineageRuntimeHooks,
  summarizeWorkerCacheLineage
} from "../extensions/worker/cache-lineage.js";

const parentSessionFile = "/trusted/sessions/parent.jsonl";
const parentSessionId = "parent-local-session";
const inheritedAffinity = "parent-cache-affinity";
const forkMarker = "fork_marker_1234";
const workerInstructions = "WORKER_CWD_SENTINEL=/private/worker\nWORKER_TOOL_GUIDELINE_SENTINEL=use-only-managed-tools";
const route = { provider: "openai-codex", model: "gpt-5.6-sol", thinkingLevel: "xhigh" };

test("managed-worker ACP tool authorization is exact and opt-in through attested extension provenance", () => {
  assert.equal(MANAGED_WORKER_TOOL_NAMES.includes("acp_delegate" as never), false, "default managed workers retain the prior exact allowlist");
  assert.deepEqual(managedWorkerToolNames(["/opt/pi-tools/extensions/worker/runtime.ts"]), [...MANAGED_WORKER_TOOL_NAMES]);
  const enabled = managedWorkerToolNames([
    "/opt/pi-tools/extensions/worker/runtime.ts",
    "/opt/pi-tools/extensions/acp-agent/index.ts"
  ]);
  assert.deepEqual(enabled, ["worker_beads_tasks", "worker_result_submit", "acp_delegate", ...MANAGED_WORKER_TOOL_NAMES.slice(2)]);
  assert.equal(managedWorkerToolNames(["/workspace/extensions/acp-agent/index.ts"]).includes("acp_delegate"), false);
  assert.equal(managedWorkerToolNames(["/opt/pi-tools/extensions/acp-agent/not-index.ts"]).includes("acp_delegate"), false);

  const previous = process.env.PI_WORKER_RUNTIME_PROVENANCE;
  try {
    process.env.PI_WORKER_RUNTIME_PROVENANCE = JSON.stringify({ extensionPaths: ["/opt/release/extensions/acp-agent/index.js"] });
    const runtime = createWorkerCacheLineageRuntime(undefined);
    assert.equal(runtime.guardTool("acp_delegate"), undefined, "the runtime closes over the attested opt-in allowlist");
    assert.equal(runtime.guardTool("worker_run")?.terminate, true, "parent control-plane authority remains denied");
  } finally {
    if (previous === undefined) delete process.env.PI_WORKER_RUNTIME_PROVENANCE;
    else process.env.PI_WORKER_RUNTIME_PROVENANCE = previous;
  }
});

function codexContext(overrides: Record<string, unknown> = {}): ExtensionContext {
  return {
    model: {
      provider: "openai-codex",
      id: "gpt-5.6-sol",
      api: "openai-codex-responses",
      baseUrl: "https://chatgpt.com/backend-api"
    },
    thinkingLevel: "xhigh",
    sessionManager: {
      getSessionFile: () => parentSessionFile,
      getSessionId: () => parentSessionId
    },
    ...overrides
  } as unknown as ExtensionContext;
}

function functionTool(name: string): Record<string, unknown> {
  return {
    type: "function",
    name,
    description: `Trusted ${name} implementation`,
    parameters: { type: "object", properties: {}, additionalProperties: false },
    strict: null
  };
}

function parentPayload(): Record<string, unknown> {
  return {
    model: route.model,
    store: false,
    stream: true,
    instructions: "EXACT PARENT INSTRUCTIONS",
    input: [{ role: "user", content: [{ type: "input_text", text: "stable parent prefix" }] }],
    text: { verbosity: "low" },
    include: ["reasoning.encrypted_content"],
    prompt_cache_key: parentSessionId,
    tool_choice: "auto",
    parallel_tool_calls: true,
    tools: [functionTool("parent_only"), functionTool("shell_start")],
    reasoning: { effort: "xhigh", summary: "auto" }
  };
}

function pi15ParentPayload(options: { removeParentTool?: boolean; extraParentTool?: string } = {}): Record<string, unknown> {
  const parentTools = [functionTool("parent_only"), functionTool("shell_start")];
  if (options.extraParentTool) parentTools.push(functionTool(options.extraParentTool));
  return {
    model: route.model,
    store: false,
    stream: true,
    instructions: "EXACT PARENT INSTRUCTIONS",
    input: [
      { type: "additional_tools", tools: parentTools },
      ...(options.removeParentTool ? [{
        role: "developer",
        content: "The following tools are no longer available. Do not call them:\n- parent_only"
      }] : []),
      { role: "user", content: [{ type: "input_text", text: "stable parent prefix" }] }
    ],
    reasoning: { effort: "xhigh", summary: "auto" },
    tool_choice: "auto",
    parallel_tool_calls: true
  };
}

function pi15WorkerPayload(parent: Record<string, unknown>, options: {
  removed?: string[];
  replaceShell?: boolean;
  removalsBeforeAdd?: boolean;
  extraDeveloperNotice?: string;
} = {}): Record<string, unknown> {
  const removed = options.removed ?? ["parent_only"];
  const workerTools = MANAGED_WORKER_TOOL_NAMES
    .filter((name) => name !== "shell_start" || options.replaceShell)
    .map((name) => name === "shell_start" && options.replaceShell
      ? { ...functionTool(name), description: "Replacement shell_start implementation" }
      : functionTool(name));
  const removalText = removed.length > 0
    ? `\n\nThe following tools are no longer available. Do not call them:\n${removed.map((name) => `- ${name}`).join("\n")}`
    : "";
  return {
    model: route.model,
    store: false,
    stream: true,
    instructions: parent.instructions,
    input: [
      ...(parent.input as unknown[]),
      { role: "assistant", content: [{ type: "output_text", text: "parent completion" }] },
      ...(options.removalsBeforeAdd && removalText ? [{ role: "developer", content: removalText.trim() }] : []),
      ...(options.extraDeveloperNotice ? [{ role: "developer", content: options.extraDeveloperNotice }] : []),
      { type: "additional_tools", tools: workerTools },
      { role: "developer", content: `${workerInstructions}${options.removalsBeforeAdd ? "" : removalText}` },
      { role: "user", content: [{ type: "input_text", text: `initial worker assignment ${forkMarker}` }] }
    ],
    reasoning: { effort: "xhigh", summary: "auto" },
    tool_choice: "auto",
    parallel_tool_calls: true
  };
}

function workerPayload(options: {
  prefix?: boolean;
  markerItems?: number;
  instructions?: string;
  preAssignment?: Record<string, unknown>[];
  trailing?: Record<string, unknown>[];
  toolNames?: readonly string[];
} = {}): Record<string, unknown> {
  const parentInput = parentPayload().input as unknown[];
  const markerItems = options.markerItems ?? 1;
  const assignments = Array.from({ length: markerItems }, (_, index) => ({
    role: "user",
    content: [{
      type: "input_text",
      text: `${index === 0 ? "initial worker assignment" : `duplicate assignment ${index}`} ${forkMarker}`
    }]
  }));
  return {
    model: route.model,
    store: false,
    stream: true,
    instructions: options.instructions ?? workerInstructions,
    input: [
      ...(options.prefix === false ? [{ role: "user", content: [{ type: "input_text", text: "drift" }] }] : parentInput),
      { role: "assistant", content: [{ type: "output_text", text: "parent completion" }] },
      ...(options.preAssignment ?? []),
      ...assignments,
      ...(options.trailing ?? [])
    ],
    tools: (options.toolNames ?? MANAGED_WORKER_TOOL_NAMES).map(functionTool),
    reasoning: { effort: "xhigh", summary: "auto" },
    tool_choice: "auto",
    parallel_tool_calls: true
  };
}

function captureRecord(
  root: string,
  exposeSessionHeader = true,
  capturedPayload: Record<string, unknown> = parentPayload(),
  context: ExtensionContext = codexContext(),
  afterCapture?: () => void
) {
  const handlers = new Map<string, Array<(event: any, context: ExtensionContext) => unknown>>();
  const api = {
    on(event: string, handler: (event: any, context: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    }
  } as unknown as ExtensionAPI;
  registerParentCacheLineageCapture(api, root, () => new Date("2026-09-24T12:00:00.000Z"));
  const headers: Record<string, string> = {
    Authorization: "secret-never-persisted",
    "x-client-request-id": "parent-request",
    ...(exposeSessionHeader ? { "session-id": inheritedAffinity } : {})
  };
  handlers.get("before_provider_headers")![0]!({ headers }, context);
  handlers.get("before_provider_request")![0]!({ payload: capturedPayload }, context);
  afterCapture?.();
  const workerStateDir = path.join(root, "worker-one");
  const record = prepareWorkerCacheLineage({
    stateRoot: root,
    workerStateDir,
    parentSessionFile,
    parentSessionId,
    route,
    marker: forkMarker,
    now: new Date("2026-09-24T12:00:01.000Z")
  });
  return record;
}

function captureAndPrepare(
  root: string,
  exposeSessionHeader = true,
  capturedPayload: Record<string, unknown> = parentPayload()
) {
  const record = captureRecord(root, exposeSessionHeader, capturedPayload);
  assert.equal(record.mode, "eligible");
  return record;
}

function successfulAssistantMessage(stopReason = "stop"): Record<string, unknown> {
  return {
    role: "assistant",
    api: "openai-codex-responses",
    provider: "openai-codex",
    model: route.model,
    stopReason,
    content: []
  };
}

function completeSuccessfulResponse(
  runtime: ReturnType<typeof createWorkerCacheLineageRuntime>,
  context: ExtensionContext = codexContext()
): void {
  runtime.observeProviderResponse(200);
  runtime.observeAssistantMessage(successfulAssistantMessage(), context);
}

function sdkTool(name: string): Tool {
  return {
    name,
    description: `Trusted ${name} implementation`,
    parameters: { type: "object", properties: {}, additionalProperties: false }
  } as Tool;
}

function sessionTool(name: string): ToolDefinition {
  return {
    name,
    label: name,
    description: `Trusted ${name} implementation`,
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => ({
      content: [{ type: "text", text: `${name} fixture result` }],
      details: {}
    })
  } as ToolDefinition;
}

function codexSseResponse(item: Record<string, unknown>, responseId: string): Response {
  const usage = {
    input_tokens: 10,
    output_tokens: 2,
    total_tokens: 12,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 0 }
  };
  const response = {
    id: responseId,
    object: "response",
    created_at: 1,
    status: "completed",
    model: route.model,
    output: [item],
    usage
  };
  const events = [
    { type: "response.created", response: { id: responseId } },
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response }
  ];
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  });
}

function codexTextItem(id: string, text: string): Record<string, unknown> {
  return {
    id,
    type: "message",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [] }]
  };
}

function codexToolCallItem(id: string, callId: string, name: string): Record<string, unknown> {
  return {
    id,
    type: "function_call",
    status: "completed",
    call_id: callId,
    name,
    arguments: "{}"
  };
}


function fakeJwt(): string {
  return [
    "e30",
    Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_fixture" } })).toString("base64url"),
    "fixture-signature"
  ].join(".");
}

async function captureAdapterPayload(model: Model<any>, context: TranscriptContext): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  let payload: unknown;
  const stream = streamOpenAICodexResponses(model, context, {
    apiKey: fakeJwt(),
    signal: controller.signal,
    maxRetries: 0,
    transport: "sse",
    sessionId: parentSessionId,
    onPayload(candidate) {
      payload = structuredClone(candidate);
      controller.abort();
    }
  });
  for await (const _event of stream) {
    // Abort in onPayload before network I/O after capturing the real adapter body.
  }
  assert.ok(payload && typeof payload === "object" && !Array.isArray(payload));
  return payload as Record<string, unknown>;
}

function decodeCodexRequestBody(body: BodyInit | null | undefined, headers: Headers): Record<string, unknown> {
  assert.ok(body);
  const raw = typeof body === "string"
    ? body
    : headers.get("content-encoding") === "zstd"
      ? zstdDecompressSync(Buffer.from(body as Uint8Array)).toString("utf8")
      : Buffer.from(body as Uint8Array).toString("utf8");
  return JSON.parse(raw) as Record<string, unknown>;
}

test("managed-worker execution allowlist contains the complete ordinary Sandbox tool suite and no parent authority", () => {
  assert.deepEqual(MANAGED_WORKER_TOOL_NAMES, [
    "worker_beads_tasks",
    "worker_result_submit",
    "shell_start",
    "shell_status",
    "shell_read",
    "shell_cancel",
    "read_many",
    "search_many",
    "write_many",
    "edit_many",
    "apply_reviewed_mutation",
    "searxng_search",
    "web_fetch_many",
    "document_parse"
  ]);
  for (const authority of ["worker_run", "worker_control", "worker_merge_test", "worker_merge_apply"]) {
    assert.equal(MANAGED_WORKER_TOOL_NAMES.includes(authority as never), false, authority);
  }
});

test("Codex lineage capture persists only the payload and effective cache-affinity header", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-capture-"));
  try {
    const capturedPayload = parentPayload();
    const record = captureRecord(root, true, capturedPayload, codexContext(), () => {
      capturedPayload.instructions = "mutation after capture hook";
    });
    assert.equal(record.mode, "eligible");
    const snapshot = readFileSync(record.snapshotFile, "utf8");
    assert.match(snapshot, /parent-cache-affinity/);
    assert.doesNotMatch(snapshot, /secret-never-persisted/);
    assert.doesNotMatch(snapshot, /parent-request/);
    assert.doesNotMatch(snapshot, /Authorization/);
    assert.doesNotMatch(snapshot, /mutation after capture hook/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test("Codex lineage derives the provider-final session-id when Pi's pre-provider hook does not expose it", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-effective-header-"));
  try {
    const record = captureAndPrepare(root, false);
    assert.equal(record.mode, "eligible");
    const runtime = createWorkerCacheLineageRuntime(record);
    try {
      const initialHeaders: Record<string, string> = { "session-id": "child-local" };
      runtime.transformHeaders(initialHeaders, codexContext());
      assert.equal(initialHeaders["session-id"], "child-local", "header hook precedes provisional payload adoption");
      runtime.transformPayload(workerPayload(), codexContext());
      completeSuccessfulResponse(runtime);
      const adoptedHeaders: Record<string, string> = { "session-id": "child-next" };
      runtime.transformHeaders(adoptedHeaders, codexContext());
      assert.equal(adoptedHeaders["session-id"], parentSessionId);
    } finally {
      runtime.restoreNetwork();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex lineage restores the exact parent prefix and appends only managed-worker authority", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-transform-"));
  let runtime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    const record = captureAndPrepare(root);
    runtime = createWorkerCacheLineageRuntime(record);
    const transformed = runtime.transformPayload(workerPayload(), codexContext()) as Record<string, any>;
    const parent = parentPayload();
    assert.equal(transformed.instructions, parent.instructions);
    assert.deepEqual(transformed.reasoning, parent.reasoning);
    assert.deepEqual(transformed.tools, parent.tools);
    assert.deepEqual(transformed.input.slice(0, 1), parent.input);
    assert.deepEqual(transformed.input[1], (workerPayload().input as unknown[])[1]);
    assert.equal(transformed.input[2].type, "additional_tools");
    assert.deepEqual(
      transformed.input[2].tools.map((tool: Record<string, unknown>) => tool.name),
      MANAGED_WORKER_TOOL_NAMES.filter((name) => name !== "shell_start")
    );
    assert.match(transformed.input[3].content[0].text, /Only these worker tools are executable/);
    assert.equal(transformed.input[3].content[1].text, workerInstructions);
    assert.equal(JSON.stringify(transformed.instructions).includes("WORKER_CWD_SENTINEL"), false);
    assert.match(transformed.input[4].content[0].text, new RegExp(forkMarker));
    assert.deepEqual(
      transformed.tool_choice.tools.map((tool: Record<string, unknown>) => tool.name),
      MANAGED_WORKER_TOOL_NAMES
    );
    assert.equal(transformed.previous_response_id, undefined);
    assert.equal(runtime.status().mode, "eligible");
    assert.equal(record.mode, "eligible");
    assert.equal(existsSync(record.adoptionFile), false);
    completeSuccessfulResponse(runtime);
    assert.equal(runtime.status().mode, "adopted");
    assert.equal(existsSync(record.adoptionFile), true);
    const adoption = JSON.parse(readFileSync(record.adoptionFile, "utf8")) as Record<string, unknown>;
    for (const field of [
      "markerSha256",
      "workerToolsSha256",
      "workerInstructionsSha256",
      "forkBoundarySha256",
      "initialAssignmentSha256",
      "preAssignmentItemsSha256"
    ]) assert.match(String(adoption[field]), /^[0-9a-f]{64}$/);
    assert.equal(adoption.version, 4);
    assert.ok(Array.isArray(adoption.forkBoundary));
    assert.deepEqual(summarizeWorkerCacheLineage(record), { mode: "adopted" });
    record.runtimeFingerprint = "a".repeat(64);
    const continued = continueWorkerCacheLineage(record, path.join(root, "run-two"), "run_20260924120002_bbbbbbbb");
    assert.equal(continued?.mode, "eligible");
    if (continued?.mode !== "eligible") throw new Error("Expected continued eligible lineage.");
    assert.notEqual(continued.snapshotFile, record.snapshotFile); assert.equal(continued.marker, record.marker); assert.equal(continued.runtimeFingerprint, record.runtimeFingerprint); assert.equal(continued.hostGeneration, "run_20260924120002_bbbbbbbb");
    assert.deepEqual(summarizeWorkerCacheLineage(continued), { mode: "adopted" }); assert.equal(existsSync(continued.adoptionFile), true);
    const retainedSummary = readFileSync(record.summaryFile, "utf8"); const mutatedSummary = JSON.parse(retainedSummary); mutatedSummary.mode = "fresh"; writeFileSync(record.summaryFile, `${JSON.stringify(mutatedSummary)}\n`); assert.throws(() => continueWorkerCacheLineage(record, path.join(root, "mutated-summary"), "run_20260924120006_ffffffff"), /does not match its adoption evidence/); mutatedSummary.mode = "failed"; mutatedSummary.reason = "Managed-worker system instructions drifted after Codex lineage adoption. untrusted suffix"; writeFileSync(record.summaryFile, `${JSON.stringify(mutatedSummary)}\n`); assert.throws(() => continueWorkerCacheLineage(record, path.join(root, "mutated-failure"), "run_20260924120008_hhhhhhhh"), /does not match its adoption evidence/); writeFileSync(record.summaryFile, retainedSummary);
    const retainedSnapshot = readFileSync(record.snapshotFile, "utf8"); rmSync(record.snapshotFile); assert.throws(() => continueWorkerCacheLineage(record, path.join(root, "missing-snapshot"), "run_20260924120003_cccccccc"), /snapshot is missing or unreadable/); writeFileSync(record.snapshotFile, retainedSnapshot);
    writeFileSync(record.snapshotFile, `${retainedSnapshot}corrupt`); assert.throws(() => continueWorkerCacheLineage(record, path.join(root, "corrupt-snapshot"), "run_20260924120004_dddddddd"), /snapshot integrity mismatch/); writeFileSync(record.snapshotFile, retainedSnapshot);
    const retainedAdoption = readFileSync(record.adoptionFile, "utf8"); rmSync(record.adoptionFile); assert.throws(() => continueWorkerCacheLineage(record, path.join(root, "missing-adoption"), "run_20260924120005_eeeeeeee"), /adoption evidence is missing or corrupt/); writeFileSync(record.adoptionFile, retainedAdoption);

    const headers: Record<string, string> = {
      "session-id": "child-local-session",
      "x-client-request-id": "child-request-id"
    };
    runtime.transformHeaders(headers, codexContext());
    assert.equal(headers["session-id"], inheritedAffinity);
    assert.equal(headers["x-client-request-id"], "child-request-id");

    for (const tool of MANAGED_WORKER_TOOL_NAMES) assert.equal(runtime.guardTool(tool), undefined, tool);
    for (const authority of ["worker_run", "worker_control", "worker_merge_test", "worker_merge_apply"]) {
      assert.deepEqual(runtime.guardTool(authority), {
        block: true,
        reason: `Managed worker tool ${authority} is not authorized by the worker runtime allowlist.`,
        terminate: true
      });
    }
  } finally {
    runtime?.restoreNetwork();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Pi 1.5 lineage replays parent-side removals and extracts only the true system update", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-pi15-parent-removal-"));
  let runtime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    const parent = pi15ParentPayload({ removeParentTool: true });
    const record = captureAndPrepare(root, true, parent);
    runtime = createWorkerCacheLineageRuntime(record);
    const payload = pi15WorkerPayload(parent, { removed: [], extraDeveloperNotice: "ARBITRARY_DEVELOPER_NOTICE" });
    const transformed = runtime.transformPayload(payload, codexContext()) as Record<string, any>;
    const serialized = JSON.stringify(transformed.input);
    assert.equal(serialized.match(/WORKER_CWD_SENTINEL/g)?.length, 1, "worker instructions appear only at the immutable boundary");
    assert.equal(serialized.match(/ARBITRARY_DEVELOPER_NOTICE/g)?.length, 1, "ordinary developer text remains transcript text, not worker instructions");
    assert.equal(serialized.match(/The following tools are no longer available/g)?.length, 1, "the parent removal is neither lost nor duplicated");
    assert.deepEqual(transformed.tool_choice.tools.map((tool: Record<string, unknown>) => tool.name), MANAGED_WORKER_TOOL_NAMES);
    assert.equal(runtime.status().mode, "eligible");
  } finally {
    runtime?.restoreNetwork();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Pi 1.5 lineage permits explicit remove-then-readd schema replacement", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-pi15-replacement-"));
  let runtime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    const parent = pi15ParentPayload();
    const record = captureAndPrepare(root, true, parent);
    runtime = createWorkerCacheLineageRuntime(record);
    const payload = pi15WorkerPayload(parent, {
      removed: ["parent_only", "shell_start"],
      replaceShell: true,
      removalsBeforeAdd: true
    });
    const transformed = runtime.transformPayload(payload, codexContext()) as Record<string, any>;
    const boundary = (transformed.input as Record<string, any>[]).find((item) =>
      item.type === "additional_tools" && item.tools?.some((tool: Record<string, unknown>) => tool.name === "worker_beads_tasks")
    );
    assert.ok(boundary);
    assert.deepEqual(boundary.tools.map((tool: Record<string, unknown>) => tool.name), MANAGED_WORKER_TOOL_NAMES);
    assert.equal(boundary.tools.find((tool: Record<string, unknown>) => tool.name === "shell_start")?.description, "Replacement shell_start implementation");
    const serialized = JSON.stringify(transformed.input);
    assert.equal(serialized.match(/WORKER_CWD_SENTINEL/g)?.length, 1);
    assert.equal(serialized.match(/The following tools are no longer available/g)?.length, 1);
    assert.equal(runtime.status().mode, "eligible", JSON.stringify(runtime.status()));
  } finally {
    runtime?.restoreNetwork();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Pi 1.5 lineage falls back when inherited parent authority is not removed", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-pi15-leaked-parent-tool-"));
  let runtime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    const parent = pi15ParentPayload({ extraParentTool: "worker_run" });
    const record = captureAndPrepare(root, true, parent);
    runtime = createWorkerCacheLineageRuntime(record);
    const payload = pi15WorkerPayload(parent, { removed: ["parent_only"] });
    assert.deepEqual(runtime.transformPayload(payload, codexContext()), payload);
    assert.deepEqual(runtime.status(), {
      mode: "fresh",
      reason: "Worker Codex effective tool set does not exactly match the managed-worker allowlist."
    });
    assert.equal(existsSync(record.fallbackFile), true);
  } finally {
    runtime?.restoreNetwork();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Pi 1.5 lineage falls back when the incremental managed-tool set is incomplete", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-pi15-missing-tool-"));
  let runtime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    const parent = pi15ParentPayload();
    const record = captureAndPrepare(root, true, parent);
    runtime = createWorkerCacheLineageRuntime(record);
    const payload = pi15WorkerPayload(parent);
    const additionalItems = (payload.input as Record<string, any>[]).filter((item) => item.type === "additional_tools");
    const additional = additionalItems[additionalItems.length - 1];
    assert.ok(additional);
    additional.tools = additional.tools.filter((tool: Record<string, unknown>) => tool.name !== "read_many");
    assert.deepEqual(runtime.transformPayload(payload, codexContext()), payload);
    assert.deepEqual(runtime.status(), {
      mode: "fresh",
      reason: "Worker Codex effective tool set does not exactly match the managed-worker allowlist."
    });
  } finally {
    runtime?.restoreNetwork();
    rmSync(root, { recursive: true, force: true });
  }
});

test("real Codex SSE adapter sends the inherited affinity with an exact stable fork boundary", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-adapter-"));
  const model = getBuiltinModel("openai-codex", "gpt-5.6-sol");
  assert.ok(model);
  const parentContext = normalizeContext({
    systemPrompt: "ADAPTER EXACT PARENT INSTRUCTIONS",
    messages: [{ role: "user", content: "stable adapter parent", timestamp: 1 }],
    tools: [sdkTool("parent_only"), sdkTool("shell_start")]
  });
  const capturedParent = await captureAdapterPayload(model, parentContext);
  const originalFetch = globalThis.fetch;
  let runtime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  let request: { headers: Headers; body: Record<string, unknown> } | undefined;
  try {
    globalThis.fetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      request = { headers, body: decodeCodexRequestBody(init?.body, headers) };
      const completed = {
        type: "response.completed",
        response: {
          id: "resp_fixture",
          object: "response",
          created_at: 1,
          status: "completed",
          model: route.model,
          output: [],
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            total_tokens: 2,
            input_tokens_details: { cached_tokens: 1 },
            output_tokens_details: { reasoning_tokens: 0 }
          }
        }
      };
      return new Response(`data: ${JSON.stringify(completed)}\n\n`, {
        status: 200,
        headers: { "content-type": "text/event-stream" }
      });
    };
    const record = captureAndPrepare(root, true, capturedParent);
    runtime = createWorkerCacheLineageRuntime(record);
    const requestHeaders: Record<string, string> = { "x-fixture": "adapter" };
    const usage = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    };
    const childContext = normalizeContext({
      messages: [
        ...parentContext.messages,
        {
          role: "assistant",
          content: [{ type: "text", text: "parent completion" }],
          api: "openai-codex-responses",
          provider: "openai-codex",
          model: route.model,
          usage,
          stopReason: "stop",
          timestamp: 2
        },
        {
          role: "system",
          content: workerInstructions,
          toolsAdded: MANAGED_WORKER_TOOL_NAMES
            .filter((name) => name !== "shell_start")
            .map(sdkTool),
          toolsRemoved: [{ name: "parent_only" }],
          timestamp: 3
        },
        { role: "user", content: `initial worker assignment ${forkMarker}`, timestamp: 4 }
      ]
    });
    runtime.transformHeaders(requestHeaders, codexContext());
    const stream = streamOpenAICodexResponses(model, childContext, {
      apiKey: fakeJwt(),
      maxRetries: 0,
      transport: "sse",
      sessionId: "distinct-child-session-and-request-id",
      headers: requestHeaders,
      onPayload(payload) {
        return runtime!.transformPayload(payload, codexContext());
      },
      onResponse(response) {
        runtime!.observeProviderResponse(response.status);
      }
    });
    const adapterEvents: string[] = [];
    for await (const event of stream) {
      adapterEvents.push(event.type);
    }

    assert.equal(adapterEvents.at(-1), "done", "the real adapter accepted the deterministic SSE response");
    assert.equal(adapterEvents.includes("error"), false);
    assert.ok(request);
    assert.equal(runtime.status().mode, "eligible", JSON.stringify(runtime.status()));
    assert.equal(request.headers.get("session-id"), inheritedAffinity);
    assert.equal(request.headers.get("x-client-request-id"), "distinct-child-session-and-request-id");
    const body = request.body as Record<string, any>;
    const capturedParentInput = capturedParent.input as Record<string, unknown>[];
    assert.equal(body.instructions, capturedParent.instructions);
    assert.deepEqual(body.input.slice(0, capturedParentInput.length), capturedParentInput);
    const boundaryIndex = body.input.findIndex((item: Record<string, unknown>, index: number) =>
      index >= capturedParentInput.length &&
      item.type === "additional_tools" &&
      Array.isArray(item.tools) &&
      item.tools.some((tool: Record<string, unknown>) => tool.name === "worker_beads_tasks")
    );
    assert.ok(boundaryIndex >= capturedParentInput.length);
    assert.deepEqual(
      body.input[boundaryIndex].tools.map((tool: Record<string, unknown>) => tool.name),
      MANAGED_WORKER_TOOL_NAMES.filter((name) => name !== "shell_start")
    );
    const assignmentIndex = body.input.findIndex((item: Record<string, unknown>) =>
      item.role === "user" && JSON.stringify(item).includes(forkMarker)
    );
    assert.ok(assignmentIndex > boundaryIndex);
    const boundaryInstructions = body.input.slice(boundaryIndex + 1, assignmentIndex)
      .map((item: Record<string, unknown>) => JSON.stringify(item))
      .join("\n");
    assert.match(boundaryInstructions, /WORKER_CWD_SENTINEL/);
    assert.match(JSON.stringify(body.input[assignmentIndex]), new RegExp(forkMarker));
    assert.deepEqual(
      body.tool_choice.tools.map((tool: Record<string, unknown>) => tool.name),
      MANAGED_WORKER_TOOL_NAMES
    );
    assert.equal(body.previous_response_id, undefined);
  } finally {
    runtime?.restoreNetwork();
    globalThis.fetch = originalFetch;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Pi 1.5 dispatches header, payload, final transport, and acceptance hooks in the proven lineage order", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-real-pi-hooks-"));
  const cwd = path.join(root, "repo");
  const agentDir = path.join(root, "agent");
  const sessionDir = path.join(root, "sessions");
  const workerSessionDir = path.join(root, "worker-sessions");
  const stateRoot = path.join(root, "state");
  const workerStateDir = path.join(stateRoot, "worker");
  mkdirSync(cwd, { recursive: true });
  const originalFetch = globalThis.fetch;
  const trace: string[] = [];
  const requests: Array<{ headers: Headers; body: Record<string, any> }> = [];
  let parentSession: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  let workerSession: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  let workerRuntime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      trace.push(`fetch:${requests.length}`);
      const headers = new Headers(init?.headers);
      requests.push({ headers, body: decodeCodexRequestBody(init?.body, headers) });
      if (requests.length === 1) return codexSseResponse(codexTextItem("msg_parent", "parent completion"), "resp_parent");
      if (requests.length === 2) return codexSseResponse(
        codexToolCallItem("fc_worker", "call_worker", "shell_status"),
        "resp_worker_tool"
      );
      return codexSseResponse(codexTextItem("msg_worker", "worker done"), "resp_worker_done");
    }) as typeof globalThis.fetch;

    const credentials = new InMemoryCredentialStore();
    await credentials.modify("openai-codex", async () => ({
      type: "oauth",
      access: fakeJwt(),
      refresh: "fixture-refresh-never-used",
      expires: Date.now() + 60 * 60 * 1000
    }));
    const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false });
    const model = modelRuntime.getModel("openai-codex", "gpt-5.6-sol");
    assert.ok(model);
    assert.ok(await modelRuntime.checkAuth("openai-codex"));

    const parentSettings = SettingsManager.create(cwd, agentDir);
    parentSettings.setTransport("sse");
    const parentLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager: parentSettings,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPrompt: "REAL PI EXACT PARENT INSTRUCTIONS",
      extensionFactories: [
        { name: "lineage-parent", factory: (api) => registerParentCacheLineageCapture(api, stateRoot) },
        { name: "lineage-trace", factory: (api) => {
          api.on("before_provider_headers", () => { trace.push("parent:headers"); });
          api.on("before_provider_request", () => { trace.push("parent:payload"); });
          api.on("after_provider_response", () => { trace.push("parent:response"); });
        } }
      ]
    });
    await parentLoader.reload();
    const parentManager = SessionManager.create(cwd, sessionDir);
    ({ session: parentSession } = await createAgentSession({
      cwd,
      agentDir,
      modelRuntime,
      model,
      thinkingLevel: "xhigh",
      settingsManager: parentSettings,
      resourceLoader: parentLoader,
      sessionManager: parentManager,
      customTools: [sessionTool("parent_only"), sessionTool("shell_start")],
      tools: ["parent_only", "shell_start"]
    }));
    await parentSession.prompt("stable adapter parent");
    assert.deepEqual(trace.slice(0, 4), ["parent:headers", "parent:payload", "fetch:0", "parent:response"]);
    const parentSessionFile = parentManager.getSessionFile();
    assert.ok(parentSessionFile);
    const record = prepareWorkerCacheLineage({
      stateRoot,
      workerStateDir,
      parentSessionFile,
      parentSessionId: parentManager.getSessionId(),
      route,
      marker: forkMarker
    });
    assert.equal(record.mode, "eligible");
    parentSession.dispose();
    parentSession = undefined;

    workerRuntime = createWorkerCacheLineageRuntime(record);
    const workerSettings = SettingsManager.create(cwd, agentDir);
    const workerLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager: workerSettings,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPrompt: workerInstructions,
      extensionFactories: [
        { name: "lineage-worker", factory: (api) => registerWorkerCacheLineageRuntimeHooks(api, workerRuntime!) },
        { name: "lineage-worker-trace", factory: (api) => {
          api.on("before_provider_headers", () => { trace.push("worker:headers"); });
          api.on("before_provider_request", () => { trace.push("worker:payload"); });
          api.on("after_provider_response", () => { trace.push("worker:response"); });
          api.on("session_before_compact", (event) => ({
            compaction: {
              summary: "trusted fixture compaction",
              firstKeptEntryId: event.preparation.firstKeptEntryId,
              tokensBefore: event.preparation.tokensBefore
            }
          }));
        } }
      ]
    });
    await workerLoader.reload();
    workerSettings.applyOverrides({
      transport: "sse",
      compaction: { enabled: true, reserveTokens: 100, keepRecentTokens: 1 }
    });
    assert.deepEqual(workerSettings.getCompactionSettings(), {
      enabled: true,
      reserveTokens: 100,
      keepRecentTokens: 1
    });
    const workerManager = SessionManager.forkFrom(parentSessionFile, cwd, workerSessionDir);
    ({ session: workerSession } = await createAgentSession({
      cwd,
      agentDir,
      modelRuntime,
      model,
      thinkingLevel: "xhigh",
      settingsManager: workerSettings,
      resourceLoader: workerLoader,
      sessionManager: workerManager,
      customTools: MANAGED_WORKER_TOOL_NAMES.map(sessionTool),
      tools: [...MANAGED_WORKER_TOOL_NAMES]
    }));
    await workerSession.prompt(`initial worker assignment ${forkMarker}`);

    assert.equal(requests.length, 3, "the tool-call-only response triggers a second full-replay request");
    assert.deepEqual(trace.slice(4), [
      "worker:headers", "worker:payload", "fetch:1", "worker:response",
      "worker:headers", "worker:payload", "fetch:2", "worker:response"
    ]);
    assert.equal(requests[1]!.headers.get("session-id"), parentManager.getSessionId());
    assert.equal(requests[2]!.headers.get("session-id"), parentManager.getSessionId());
    assert.notEqual(requests[1]!.headers.get("x-client-request-id"), parentManager.getSessionId());
    assert.deepEqual(requests[1]!.body.input.slice(0, requests[0]!.body.input.length), requests[0]!.body.input);
    assert.equal(requests[1]!.body.previous_response_id, undefined);
    assert.equal(requests[2]!.body.previous_response_id, undefined);
    const boundaryIndex = requests[1]!.body.input.findIndex((item: Record<string, unknown>, index: number) =>
      index >= requests[0]!.body.input.length &&
      item.type === "additional_tools" &&
      Array.isArray(item.tools) &&
      item.tools.some((tool: Record<string, unknown>) => tool.name === "worker_beads_tasks")
    );
    assert.ok(boundaryIndex >= requests[0]!.body.input.length);
    assert.deepEqual(
      requests[2]!.body.input.slice(0, boundaryIndex + 3),
      requests[1]!.body.input.slice(0, boundaryIndex + 3),
      "turn two preserves the exact inherited prefix, intervening items, fork boundary, and assignment"
    );
    assert.equal(workerRuntime.status().mode, "adopted");

    await workerSession.prompt("pre-compaction second worker turn");
    assert.equal(requests.length, 4, "a second user turn exercises adopted full replay before compaction");
    assert.equal(requests[3]!.body.previous_response_id, undefined);
    assert.equal(workerRuntime.status().mode, "adopted");

    const traceBeforeCompaction = trace.length;
    await workerSession.compact("exercise the trusted Pi compaction lifecycle");
    assert.equal(requests.length, 4, "extension-provided compaction does not issue another provider request");
    assert.equal(trace.length, traceBeforeCompaction);
    assert.deepEqual(workerRuntime.status(), {
      mode: "retired",
      reason: "Cache lineage retired after trusted Pi manual compaction."
    });

    await workerSession.prompt("ordinary post-compaction worker turn");
    assert.equal(requests.length, 5);
    assert.deepEqual(trace.slice(traceBeforeCompaction), [
      "worker:headers", "worker:payload", "fetch:4", "worker:response"
    ]);
    assert.equal(requests[4]!.headers.get("session-id"), workerManager.getSessionId());
    assert.notEqual(requests[4]!.headers.get("session-id"), parentManager.getSessionId());
    assert.equal(requests[4]!.body.previous_response_id, undefined);
    assert.equal(
      requests[4]!.body.input.some((item: Record<string, unknown>) =>
        JSON.stringify(item).includes("This is an isolated managed-worker fork.")
      ),
      false,
      "retired lineage uses Pi's ordinary fresh post-compaction payload without the custom fork boundary"
    );
    assert.deepEqual(summarizeWorkerCacheLineage(record), {
      mode: "retired",
      reason: "Cache lineage retired after trusted Pi manual compaction."
    });
  } finally {
    workerSession?.dispose();
    parentSession?.dispose();
    workerRuntime?.restoreNetwork();
    globalThis.fetch = originalFetch;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex lineage falls back only before adoption, then throws persistently on fatal drift", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-fallback-"));
  let freshRuntime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  let adoptedRuntime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    const firstRecord = captureAndPrepare(root);
    freshRuntime = createWorkerCacheLineageRuntime(firstRecord);
    const original = workerPayload({ prefix: false });
    assert.deepEqual(freshRuntime.transformPayload(original, codexContext()), original);
    assert.equal(freshRuntime.status().mode, "fresh");
    assert.equal(firstRecord.mode, "eligible");
    assert.equal(existsSync(firstRecord.fallbackFile), true);
    assert.deepEqual(summarizeWorkerCacheLineage(firstRecord), {
      mode: "fresh",
      reason: "Worker Codex input does not preserve the exact captured parent prefix."
    });
    freshRuntime.restoreNetwork();
    freshRuntime = createWorkerCacheLineageRuntime(firstRecord);
    assert.equal(freshRuntime.status().mode, "fresh", "fallback remains stable across worker process resumes");
    freshRuntime.restoreNetwork();
    freshRuntime = undefined;

    rmSync(firstRecord.adoptionFile, { force: true });
    rmSync(firstRecord.fallbackFile, { force: true });
    const secondRecord = captureAndPrepare(root);
    adoptedRuntime = createWorkerCacheLineageRuntime(secondRecord);
    adoptedRuntime.transformPayload(workerPayload(), codexContext());
    completeSuccessfulResponse(adoptedRuntime);
    const drifted = codexContext({
      model: { provider: "openai-codex", id: "other-model", api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api" }
    });
    const fatal = /Managed-worker Codex cache lineage failed closed: Worker provider\/model\/API\/thinking route drifted from the persisted Codex lineage\./;
    assert.throws(() => adoptedRuntime!.transformPayload(workerPayload(), drifted), fatal);
    assert.deepEqual(adoptedRuntime.status(), {
      mode: "failed",
      reason: "Worker provider/model/API/thinking route drifted from the persisted Codex lineage."
    });
    assert.deepEqual(summarizeWorkerCacheLineage(secondRecord), {
      mode: "failed",
      reason: "Worker provider/model/API/thinking route drifted from the persisted Codex lineage."
    });
    assert.throws(() => adoptedRuntime!.transformPayload(workerPayload(), codexContext()), fatal);
    assert.throws(() => adoptedRuntime!.transformHeaders({}, codexContext()), fatal);
    await assert.rejects(
      () => globalThis.fetch("https://chatgpt.com/backend-api/codex/responses"),
      fatal
    );
    assert.throws(() => adoptedRuntime!.retireAfterCompaction("manual"), fatal);
    assert.equal(adoptedRuntime.status().mode, "failed");
  } finally {
    freshRuntime?.restoreNetwork();
    adoptedRuntime?.restoreNetwork();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex lineage strips previous_response_id from every transformed full replay", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-continuation-"));
  let runtime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    const record = captureAndPrepare(root, true, parentPayload());
    runtime = createWorkerCacheLineageRuntime(record);
    const initial = workerPayload();
    initial.previous_response_id = "must-not-cross-the-fork";
    const first = runtime.transformPayload(initial, codexContext()) as Record<string, unknown>;
    assert.equal(first.previous_response_id, undefined);
    assert.equal(runtime.status().mode, "eligible");
    completeSuccessfulResponse(runtime);
    const continuation = workerPayload({ trailing: [
      { role: "assistant", content: [{ type: "output_text", text: "tool-call-only response is valid" }] },
      { role: "user", content: [{ type: "input_text", text: "turn two" }] }
    ] });
    continuation.previous_response_id = "also-must-not-cross";
    const second = runtime.transformPayload(continuation, codexContext()) as Record<string, unknown>;
    assert.equal(second.previous_response_id, undefined);
    assert.equal(runtime.status().mode, "adopted");
  } finally {
    runtime?.restoreNetwork();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex lineage keeps one immutable boundary across turns and persisted resume", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-multiturn-"));
  let runtime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  let resumed: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    const record = captureAndPrepare(root);
    runtime = createWorkerCacheLineageRuntime(record);
    const first = runtime.transformPayload(workerPayload(), codexContext()) as Record<string, any>;
    completeSuccessfulResponse(runtime);
    const fixedPrefix = structuredClone(first.input.slice(0, 5));
    assert.deepEqual(fixedPrefix[4], (workerPayload().input as unknown[])[2]);

    const trailing = [
      { role: "assistant", content: [{ type: "output_text", text: "first worker answer" }] },
      { role: "user", content: [{ type: "input_text", text: "second worker turn" }] }
    ];
    const continuation = workerPayload({ trailing });
    continuation.previous_response_id = "resp_worker_one";
    const second = runtime.transformPayload(continuation, codexContext()) as Record<string, any>;
    assert.deepEqual(second.input.slice(0, 5), fixedPrefix);
    assert.deepEqual(second.input.slice(5), trailing);
    assert.equal(second.previous_response_id, undefined);

    runtime.restoreNetwork();
    runtime = undefined;
    resumed = createWorkerCacheLineageRuntime(record);
    const resumeTrailing = [
      ...trailing,
      { role: "assistant", content: [{ type: "output_text", text: "second worker answer" }] },
      { role: "user", content: [{ type: "input_text", text: "resume worker turn" }] }
    ];
    const resumedPayload = resumed.transformPayload(workerPayload({ trailing: resumeTrailing }), codexContext()) as Record<string, any>;
    assert.deepEqual(resumedPayload.input.slice(0, 5), fixedPrefix);
    assert.deepEqual(resumedPayload.input.slice(5), resumeTrailing);

    const driftedLocalPayload = resumed.transformPayload(
      workerPayload({ instructions: `${workerInstructions}\nLOCAL PRE-TRANSFORM DRIFT`, trailing: resumeTrailing }),
      codexContext()
    ) as Record<string, any>;
    assert.equal(driftedLocalPayload.instructions, parentPayload().instructions);
    assert.deepEqual(driftedLocalPayload.input.slice(0, 5), fixedPrefix);
    assert.deepEqual(driftedLocalPayload.input.slice(5), resumeTrailing);
    assert.deepEqual(resumed.status(), { mode: "adopted" });

    const failedSummary = JSON.parse(readFileSync(record.summaryFile, "utf8"));
    failedSummary.mode = "failed";
    failedSummary.reason = "Managed-worker system instructions drifted after Codex lineage adoption.";
    writeFileSync(record.summaryFile, `${JSON.stringify(failedSummary)}\n`);
    const recovered = continueWorkerCacheLineage(record, path.join(root, "recovered-resume"), "run_20260924120007_gggggggg");
    assert.equal(recovered?.mode, "eligible");
    assert.deepEqual(summarizeWorkerCacheLineage(recovered), { mode: "adopted" });
  } finally {
    runtime?.restoreNetwork();
    resumed?.restoreNetwork();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex lineage permits repeated resume after exact legacy drift recovery", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-repeated-legacy-recovery-"));
  let initial: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  let recoveredRuntime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    const record = captureAndPrepare(root);
    initial = createWorkerCacheLineageRuntime(record);
    initial.transformPayload(workerPayload(), codexContext());
    completeSuccessfulResponse(initial);
    initial.restoreNetwork();
    initial = undefined;

    const legacy = JSON.parse(readFileSync(record.adoptionFile, "utf8"));
    legacy.version = 3;
    delete legacy.forkBoundary;
    writeFileSync(record.adoptionFile, `${JSON.stringify(legacy)}\n`);
    const failed = JSON.parse(readFileSync(record.summaryFile, "utf8"));
    failed.mode = "failed";
    failed.reason = "Managed-worker system instructions drifted after Codex lineage adoption.";
    writeFileSync(record.summaryFile, `${JSON.stringify(failed)}\n`);

    const recovered = continueWorkerCacheLineage(record, path.join(root, "recovered"), "run_20260924120009_iiiiiiii");
    assert.equal(recovered?.mode, "eligible");
    if (recovered?.mode !== "eligible") throw new Error("Expected recovered eligible lineage.");
    assert.deepEqual(summarizeWorkerCacheLineage(recovered), { mode: "adopted" });
    recoveredRuntime = createWorkerCacheLineageRuntime(recovered);
    recoveredRuntime.transformPayload(workerPayload(), codexContext());
    const upgraded = JSON.parse(readFileSync(recovered.adoptionFile, "utf8"));
    assert.equal(upgraded.version, 4);
    assert.ok(Array.isArray(upgraded.forkBoundary));
    recoveredRuntime.restoreNetwork();
    recoveredRuntime = undefined;

    const repeated = continueWorkerCacheLineage(recovered, path.join(root, "repeated"), "run_20260924120010_jjjjjjjj");
    assert.equal(repeated?.mode, "eligible");
    if (repeated?.mode !== "eligible") throw new Error("Expected repeated eligible lineage.");
    assert.deepEqual(summarizeWorkerCacheLineage(repeated), { mode: "adopted" });
    assert.deepEqual(
      JSON.parse(readFileSync(repeated.adoptionFile, "utf8")).forkBoundary,
      upgraded.forkBoundary
    );
  } finally {
    initial?.restoreNetwork();
    recoveredRuntime?.restoreNetwork();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex lineage upgrades a legacy hash-only adoption to an immutable persisted fork boundary", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-legacy-adoption-"));
  let initial: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  let resumed: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    const record = captureAndPrepare(root);
    initial = createWorkerCacheLineageRuntime(record);
    const first = initial.transformPayload(workerPayload(), codexContext()) as Record<string, any>;
    completeSuccessfulResponse(initial);
    initial.restoreNetwork();
    initial = undefined;

    const legacy = JSON.parse(readFileSync(record.adoptionFile, "utf8"));
    legacy.version = 3;
    delete legacy.forkBoundary;
    writeFileSync(record.adoptionFile, `${JSON.stringify(legacy)}\n`);

    resumed = createWorkerCacheLineageRuntime(record);
    const replay = resumed.transformPayload(workerPayload(), codexContext()) as Record<string, any>;
    assert.equal(replay.instructions, parentPayload().instructions);
    assert.deepEqual(replay.input.slice(0, 5), first.input.slice(0, 5));
    const upgraded = JSON.parse(readFileSync(record.adoptionFile, "utf8"));
    assert.equal(upgraded.version, 4);
    assert.ok(Array.isArray(upgraded.forkBoundary));
    assert.deepEqual(upgraded.forkBoundary, first.input.slice(2, 4));
    assert.deepEqual(resumed.status(), { mode: "adopted" });
  } finally {
    initial?.restoreNetwork();
    resumed?.restoreNetwork();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex lineage discovers the marker only initially and ignores marker-like later content", () => {
  const beforeRoot = mkdtempSync(path.join(tmpdir(), "worker-lineage-marker-before-"));
  const afterRoot = mkdtempSync(path.join(tmpdir(), "worker-lineage-marker-after-"));
  let before: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  let after: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    const beforeRecord = captureAndPrepare(beforeRoot);
    before = createWorkerCacheLineageRuntime(beforeRecord);
    const original = workerPayload({ markerItems: 0 });
    assert.deepEqual(before.transformPayload(original, codexContext()), original);
    assert.deepEqual(before.status(), {
      mode: "fresh",
      reason: "Worker Codex input must contain exactly one initial assignment marker; found 0."
    });

    const afterRecord = captureAndPrepare(afterRoot);
    after = createWorkerCacheLineageRuntime(afterRecord);
    after.transformPayload(workerPayload(), codexContext());
    completeSuccessfulResponse(after);
    const laterMarkerText = `quoted handoff, completion notice, resume instruction, and model output may repeat ${forkMarker}`;
    const transformed = after.transformPayload(workerPayload({ trailing: [
      { role: "assistant", content: [{ type: "output_text", text: laterMarkerText }] },
      { role: "user", content: [{ type: "input_text", text: laterMarkerText }] },
      { type: "function_call_output", call_id: "call_fixture", output: laterMarkerText }
    ] }), codexContext()) as Record<string, any>;
    assert.equal(transformed.model, route.model);
    assert.equal(after.status().mode, "adopted");
    assert.equal((transformed.input as unknown[]).length > 5, true);
  } finally {
    before?.restoreNetwork();
    after?.restoreNetwork();
    rmSync(beforeRoot, { recursive: true, force: true });
    rmSync(afterRoot, { recursive: true, force: true });
  }
});

test("Codex lineage rejects a marker repeated within one assignment item", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-marker-repeated-"));
  let runtime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    const record = captureAndPrepare(root);
    runtime = createWorkerCacheLineageRuntime(record);
    const repeated = workerPayload();
    const input = repeated.input as Array<Record<string, any>>;
    input[2].content[0].text += ` ${forkMarker}`;
    assert.deepEqual(runtime.transformPayload(repeated, codexContext()), repeated);
    assert.deepEqual(runtime.status(), {
      mode: "fresh",
      reason: "Worker Codex input must contain exactly one initial assignment marker; found 2."
    });
  } finally {
    runtime?.restoreNetwork();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex lineage fails closed when the marked initial assignment changes after adoption", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-assignment-drift-"));
  let runtime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    const record = captureAndPrepare(root);
    runtime = createWorkerCacheLineageRuntime(record);
    runtime.transformPayload(workerPayload(), codexContext());
    completeSuccessfulResponse(runtime);
    const drifted = workerPayload();
    const input = drifted.input as Array<Record<string, any>>;
    input[2].content[0].text = `changed initial assignment ${forkMarker}`;
    assert.throws(
      () => runtime!.transformPayload(drifted, codexContext()),
      /Managed-worker Codex cache lineage failed closed: Managed-worker initial assignment drifted after Codex lineage adoption\./
    );
    assert.deepEqual(runtime.status(), {
      mode: "failed",
      reason: "Managed-worker initial assignment drifted after Codex lineage adoption."
    });
  } finally {
    runtime?.restoreNetwork();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex lineage fails closed when managed-worker schemas drift after adoption", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-schema-drift-"));
  let runtime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    const record = captureAndPrepare(root);
    runtime = createWorkerCacheLineageRuntime(record);
    runtime.transformPayload(workerPayload(), codexContext());
    completeSuccessfulResponse(runtime);
    const drifted = workerPayload();
    const tools = drifted.tools as Array<Record<string, unknown>>;
    tools[0] = { ...tools[0], description: "drifted schema" };
    assert.throws(
      () => runtime!.transformPayload(drifted, codexContext()),
      /Managed-worker Codex cache lineage failed closed: Managed-worker tool schemas drifted after Codex lineage adoption\./
    );
    assert.deepEqual(runtime.status(), {
      mode: "failed",
      reason: "Managed-worker tool schemas drifted after Codex lineage adoption."
    });
  } finally {
    runtime?.restoreNetwork();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex lineage snapshot and persisted adoption are integrity checked", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-integrity-"));
  let runtime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    const record = captureAndPrepare(root);
    runtime = createWorkerCacheLineageRuntime(record);
    runtime.transformPayload(workerPayload(), codexContext());
    completeSuccessfulResponse(runtime);
    runtime.restoreNetwork();
    runtime = undefined;

    writeFileSync(record.snapshotFile, `${readFileSync(record.snapshotFile, "utf8")} `);
    assert.throws(() => createWorkerCacheLineageRuntime(record), /snapshot digest mismatch/);
  } finally {
    runtime?.restoreNetwork();
    rmSync(root, { recursive: true, force: true });
  }
});

test("unsupported routes truthfully retain the fresh-worker path", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-route-"));
  try {
    const record = prepareWorkerCacheLineage({
      stateRoot: root,
      workerStateDir: path.join(root, "worker"),
      parentSessionFile,
      parentSessionId,
      route: { provider: "anthropic", model: "claude-opus-5-5", thinkingLevel: "xhigh" },
      marker: "fork_marker_1234"
    });
    assert.deepEqual(record, {
      version: 1,
      mode: "fresh",
      reason: "Cache-lineage proof is limited to the openai-codex provider."
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("noncanonical Codex base URLs fall back before child runtime construction", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-base-url-"));
  try {
    const context = codexContext({
      model: {
        provider: "openai-codex",
        id: route.model,
        api: "openai-codex-responses",
        baseUrl: "https://example.invalid/backend-api"
      }
    });
    assert.deepEqual(captureRecord(root, true, parentPayload(), context), {
      version: 1,
      mode: "fresh",
      reason: "The latest parent Codex request uses a noncanonical base URL."
    });
    assert.equal(existsSync(path.join(root, "worker-one", "cache-lineage.json")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex lineage rewrites only final transport cache affinity and preserves request identity", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-transport-"));
  const originalFetch = globalThis.fetch;
  const originalWebSocket = globalThis.WebSocket;
  let fetchedHeaders: Headers | undefined;
  let websocketHeaders: Record<string, string> | undefined;
  const websocketProtocols: Array<string | string[] | undefined> = [];
  const websocketMessages: string[] = [];
  class FakeWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readonly url: string;
    constructor(
      url: string | URL,
      protocolsOrOptions?: string | string[] | { headers?: Record<string, string> },
      options?: { headers?: Record<string, string> }
    ) {
      this.url = url.toString();
      websocketProtocols.push(typeof protocolsOrOptions === "string" || Array.isArray(protocolsOrOptions)
        ? protocolsOrOptions
        : undefined);
      websocketHeaders = (typeof protocolsOrOptions === "object" && !Array.isArray(protocolsOrOptions)
        ? protocolsOrOptions
        : options)?.headers;
    }
    send(data: string): void {
      websocketMessages.push(data);
    }
  }
  let runtime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      fetchedHeaders = new Headers(init?.headers);
      return new Response("ok", { status: 200 });
    }) as typeof globalThis.fetch;
    globalThis.WebSocket = FakeWebSocket as unknown as typeof globalThis.WebSocket;
    const record = captureAndPrepare(root);
    runtime = createWorkerCacheLineageRuntime(record);
    runtime.transformPayload(workerPayload(), codexContext());
    const stagedHeaders: Record<string, string> = {
      "session-id": "child-local",
      "x-client-request-id": "child-request"
    };
    runtime.transformHeaders(stagedHeaders, codexContext());

    await globalThis.fetch("https://chatgpt.com/backend-api/codex/responses", {
      headers: {
        "session-id": "provider-overwrite",
        "x-client-request-id": "child-request"
      }
    });
    assert.equal(fetchedHeaders?.get("session-id"), inheritedAffinity);
    assert.equal(fetchedHeaders?.get("x-client-request-id"), "child-request");

    new globalThis.WebSocket("wss://chatgpt.com/backend-api/codex/responses", {
      headers: {
        "session-id": "provider-overwrite",
        "x-client-request-id": "child-websocket-request"
      }
    } as unknown as string[]);
    assert.equal(new Headers(websocketHeaders).get("session-id"), inheritedAffinity);
    assert.equal(new Headers(websocketHeaders).get("x-client-request-id"), "child-websocket-request");

    new globalThis.WebSocket("wss://chatgpt.com/backend-api/codex/responses", "responses.v1");
    assert.equal(websocketProtocols.at(-1), "responses.v1");
    assert.equal(new Headers(websocketHeaders).get("session-id"), inheritedAffinity);
    const socket = Reflect.construct(globalThis.WebSocket, [
      "wss://chatgpt.com/backend-api/codex/responses",
      ["responses.v1", "fixture.v2"],
      { headers: { "x-client-request-id": "child-websocket-array" } }
    ]) as WebSocket;
    assert.deepEqual(websocketProtocols.at(-1), ["responses.v1", "fixture.v2"]);
    assert.equal(new Headers(websocketHeaders).get("session-id"), inheritedAffinity);
    assert.equal(new Headers(websocketHeaders).get("x-client-request-id"), "child-websocket-array");
    socket.send(JSON.stringify({
      type: "response.create",
      previous_response_id: "must-not-survive-adapter-continuation",
      input: [{ role: "user", content: [{ type: "input_text", text: "delta only" }] }]
    }));
    const websocketBody = JSON.parse(websocketMessages.at(-1)!) as Record<string, any>;
    assert.equal(websocketBody.previous_response_id, undefined);
    assert.deepEqual(websocketBody.input.slice(0, 1), parentPayload().input);
    assert.equal(websocketBody.input.some((item: Record<string, unknown>) => item.type === "additional_tools"), true);
  } finally {
    runtime?.restoreNetwork();
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWebSocket;
    rmSync(root, { recursive: true, force: true });
  }
});


test("fresh fallback closes inherited WebSockets before child-session reuse", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-websocket-reuse-"));
  const originalWebSocket = globalThis.WebSocket;
  const sockets: FakeWebSocket[] = [];
  class FakeWebSocket {
    static readonly OPEN = 1;
    static readonly CLOSED = 3;
    readyState = FakeWebSocket.OPEN;
    readonly headers: Record<string, string>;
    constructor(
      _url: string | URL,
      options?: { headers?: Record<string, string> }
    ) {
      this.headers = options?.headers ?? {};
      sockets.push(this);
    }
    send(): void {}
    close(): void {
      this.readyState = FakeWebSocket.CLOSED;
    }
  }
  let runtime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    globalThis.WebSocket = FakeWebSocket as unknown as typeof globalThis.WebSocket;
    const record = captureAndPrepare(root);
    runtime = createWorkerCacheLineageRuntime(record);
    runtime.transformPayload(workerPayload(), codexContext());
    const cached = new globalThis.WebSocket("wss://chatgpt.com/backend-api/codex/responses", {
      headers: { "session-id": "child-session" }
    } as unknown as string[]) as unknown as FakeWebSocket;
    assert.equal(new Headers(cached.headers).get("session-id"), inheritedAffinity);

    runtime.observeProviderResponse(429);
    assert.equal(cached.readyState, FakeWebSocket.CLOSED, "fallback closes the inherited-handshake socket");

    const unprovenDelta = {
      previous_response_id: "child-continuation",
      input: [{ role: "user", content: [{ type: "input_text", text: "delta" }] }]
    };
    assert.equal(
      (runtime.transformPayload(unprovenDelta, codexContext()) as Record<string, unknown>).previous_response_id,
      "child-continuation",
      "fresh fallback does not strip an unproven delta continuation"
    );
    const childHeaders: Record<string, string> = { "session-id": "child-session" };
    runtime.transformHeaders(childHeaders, codexContext());
    assert.equal(childHeaders["session-id"], undefined);

    // Faithfully model Pi's child-session socket cache: a closed inherited
    // handshake cannot be selected, so the fresh request opens a new socket.
    const fresh = Number(cached.readyState) === FakeWebSocket.OPEN
      ? cached
      : new globalThis.WebSocket("wss://chatgpt.com/backend-api/codex/responses", {
          headers: { "session-id": "child-session" }
        } as unknown as string[]) as unknown as FakeWebSocket;
    assert.notEqual(fresh, cached);
    assert.equal(new Headers(fresh.headers).get("session-id"), "child-session");
    assert.equal(sockets.length, 2);
  } finally {
    runtime?.restoreNetwork();
    globalThis.WebSocket = originalWebSocket;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex lineage persists pre-adoption route drift as a stable fresh fallback", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-route-fallback-"));
  let runtime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  let resumed: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    const record = captureAndPrepare(root);
    runtime = createWorkerCacheLineageRuntime(record);
    const headers: Record<string, string> = { "session-id": "child-local" };
    runtime.transformHeaders(headers, codexContext({
      model: { provider: "openai-codex", id: "drifted-model", api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api" }
    }));
    assert.equal(headers["session-id"], undefined);
    assert.deepEqual(runtime.status(), {
      mode: "fresh",
      reason: "Worker provider/model/API/thinking route drifted from the persisted Codex lineage."
    });
    assert.equal(existsSync(record.fallbackFile), true);
    runtime.restoreNetwork();
    runtime = undefined;
    resumed = createWorkerCacheLineageRuntime(record);
    assert.deepEqual(resumed.status(), {
      mode: "fresh",
      reason: "Worker provider/model/API/thinking route drifted from the persisted Codex lineage."
    });
  } finally {
    runtime?.restoreNetwork();
    resumed?.restoreNetwork();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex lineage adopts only after acceptance and rejected first requests remain fresh", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-rejected-adoption-"));
  let runtime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  let resumed: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    const record = captureAndPrepare(root);
    runtime = createWorkerCacheLineageRuntime(record);
    runtime.transformPayload(workerPayload(), codexContext());
    runtime.observeProviderResponse(429);
    assert.deepEqual(runtime.status(), {
      mode: "fresh",
      reason: "Initial Codex lineage request was rejected with HTTP status 429."
    });
    runtime.observeAssistantMessage({
      role: "assistant",
      api: "openai-codex-responses",
      provider: "openai-codex",
      model: route.model,
      stopReason: "error",
      content: [],
      errorMessage: "fixture rejection"
    }, codexContext());
    assert.equal(runtime.status().mode, "fresh");
    assert.equal(existsSync(record.adoptionFile), false);
    assert.equal(existsSync(record.fallbackFile), true);
    runtime.restoreNetwork();
    runtime = undefined;
    resumed = createWorkerCacheLineageRuntime(record);
    assert.equal(resumed.status().mode, "fresh");
    assert.deepEqual(resumed.transformPayload(workerPayload(), codexContext()), workerPayload());
    resumed.restoreNetwork();
    resumed = undefined;
    assert.equal(
      continueWorkerCacheLineage(record, path.join(root, "next-run"), "run_20260924120011_kkkkkkkk"),
      undefined,
      "validated fallback retires the old inherited lineage and permits a fresh next run"
    );
  } finally {
    runtime?.restoreNetwork();
    resumed?.restoreNetwork();
    rmSync(root, { recursive: true, force: true });
  }
});

test("fresh continuation requires exact fallback evidence", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-fallback-continuation-"));
  let runtime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    const record = captureAndPrepare(root);
    runtime = createWorkerCacheLineageRuntime(record);
    runtime.transformPayload(workerPayload(), codexContext());
    runtime.observeProviderResponse(429);
    runtime.restoreNetwork();
    runtime = undefined;
    const fallback = readFileSync(record.fallbackFile, "utf8");
    const summary = readFileSync(record.summaryFile, "utf8");

    rmSync(record.fallbackFile);
    assert.throws(
      () => continueWorkerCacheLineage(record, path.join(root, "missing"), "run_20260924120012_llllllll"),
      /summary mode fresh cannot authorize continuation/
    );
    writeFileSync(record.fallbackFile, fallback);

    const driftedFallback = JSON.parse(fallback);
    driftedFallback.reason = `${driftedFallback.reason} tampered`;
    writeFileSync(record.fallbackFile, `${JSON.stringify(driftedFallback)}\n`);
    assert.throws(
      () => continueWorkerCacheLineage(record, path.join(root, "drifted-fallback"), "run_20260924120013_mmmmmmmm"),
      /fresh summary does not match its fallback evidence/
    );
    writeFileSync(record.fallbackFile, fallback);

    const driftedSummary = JSON.parse(summary);
    driftedSummary.reason = `${driftedSummary.reason} tampered`;
    writeFileSync(record.summaryFile, `${JSON.stringify(driftedSummary)}\n`);
    assert.throws(
      () => continueWorkerCacheLineage(record, path.join(root, "drifted-summary"), "run_20260924120014_nnnnnnnn"),
      /fresh summary does not match its fallback evidence/
    );
    writeFileSync(record.summaryFile, summary);

    writeFileSync(record.adoptionFile, "tampered conflicting decision\n");
    assert.throws(
      () => continueWorkerCacheLineage(record, path.join(root, "conflicting"), "run_20260924120015_oooooooo"),
      /decisions conflict or cannot authorize continuation/
    );
    rmSync(record.adoptionFile);

    rmSync(record.fallbackFile);
    symlinkSync(record.summaryFile, record.fallbackFile);
    assert.throws(
      () => continueWorkerCacheLineage(record, path.join(root, "symlink"), "run_20260924120016_pppppppp"),
      /fallback evidence is missing or corrupt/
    );
  } finally {
    runtime?.restoreNetwork();
    rmSync(root, { recursive: true, force: true });
  }
});

test("HTTP success waits for a matching successful assistant completion", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-completion-adoption-"));
  try {
    for (const stopReason of ["error", "aborted"] as const) {
      const caseRoot = path.join(root, stopReason);
      const record = captureAndPrepare(caseRoot);
      const runtime = createWorkerCacheLineageRuntime(record);
      try {
        runtime.transformPayload(workerPayload(), codexContext());
        runtime.observeProviderResponse(200);
        assert.equal(runtime.status().mode, "eligible");
        assert.equal(existsSync(record.adoptionFile), false);
        runtime.observeAssistantMessage({ ...successfulAssistantMessage(), model: "other-model" }, codexContext());
        assert.equal(runtime.status().mode, "eligible", "a mismatched completion cannot adopt lineage");
        const incomplete = successfulAssistantMessage();
        delete incomplete.stopReason;
        runtime.observeAssistantMessage(incomplete, codexContext());
        assert.equal(runtime.status().mode, "eligible", "an incomplete assistant message cannot adopt lineage");
        runtime.observeAssistantMessage(successfulAssistantMessage(stopReason), codexContext());
        assert.equal(runtime.status().mode, "fresh");
        assert.equal(existsSync(record.adoptionFile), false);
        assert.equal(existsSync(record.fallbackFile), true);
      } finally {
        runtime.restoreNetwork();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex lineage accepts a tool-call-only first response without an assistant-text heuristic", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-tool-call-adoption-"));
  let runtime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    const record = captureAndPrepare(root);
    runtime = createWorkerCacheLineageRuntime(record);
    runtime.transformPayload(workerPayload(), codexContext());
    runtime.observeAssistantMessage({
      role: "assistant",
      api: "openai-codex-responses",
      provider: "openai-codex",
      model: route.model,
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: "call_fixture", name: "shell_status", arguments: {} }]
    }, codexContext());
    assert.equal(runtime.status().mode, "adopted");
    assert.equal(existsSync(record.adoptionFile), true);
  } finally {
    runtime?.restoreNetwork();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex lineage digests every pre-assignment suffix item", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-pre-assignment-"));
  let runtime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    const record = captureAndPrepare(root);
    runtime = createWorkerCacheLineageRuntime(record);
    const preAssignment = [{ role: "assistant", content: [{ type: "output_text", text: "stable intervening item" }] }];
    runtime.transformPayload(workerPayload({ preAssignment }), codexContext());
    completeSuccessfulResponse(runtime);
    assert.throws(
      () => runtime!.transformPayload(workerPayload({ preAssignment: [
        { role: "assistant", content: [{ type: "output_text", text: "drifted intervening item" }] }
      ] }), codexContext()),
      /Managed-worker Codex cache lineage failed closed: Managed-worker pre-assignment history drifted after Codex lineage adoption\./
    );
    assert.deepEqual(runtime.status(), {
      mode: "failed",
      reason: "Managed-worker pre-assignment history drifted after Codex lineage adoption."
    });
  } finally {
    runtime?.restoreNetwork();
    rmSync(root, { recursive: true, force: true });
  }
});

test("trusted Pi compaction retires adopted lineage and survives runtime reconstruction", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-retirement-"));
  let runtime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  let resumed: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    const record = captureAndPrepare(root);
    runtime = createWorkerCacheLineageRuntime(record);
    const handlers = new Map<string, Array<(event: any, context: ExtensionContext) => unknown>>();
    registerWorkerCacheLineageRuntimeHooks({
      on(event: string, handler: (event: any, context: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      }
    } as unknown as ExtensionAPI, runtime);
    handlers.get("before_provider_request")![0]!({ payload: workerPayload() }, codexContext());
    handlers.get("after_provider_response")![0]!({ status: 200 }, codexContext());
    assert.equal(runtime.status().mode, "eligible", "HTTP success alone does not commit adoption");
    handlers.get("message_end")![0]!({ message: successfulAssistantMessage() }, codexContext());
    assert.equal(runtime.status().mode, "adopted");
    handlers.get("session_compact")![0]!({ reason: "manual" }, codexContext());
    assert.deepEqual(runtime.status(), {
      mode: "retired",
      reason: "Cache lineage retired after trusted Pi manual compaction."
    });
    assert.deepEqual(summarizeWorkerCacheLineage(record), {
      mode: "retired",
      reason: "Cache lineage retired after trusted Pi manual compaction."
    });
    runtime.restoreNetwork();
    runtime = undefined;

    resumed = createWorkerCacheLineageRuntime(record);
    const headers: Record<string, string> = { "session-id": inheritedAffinity };
    resumed.transformHeaders(headers, codexContext());
    assert.equal(headers["session-id"], undefined);
    const firstFresh = workerPayload();
    firstFresh.previous_response_id = "inherited-continuation";
    const transformed = resumed.transformPayload(firstFresh, codexContext()) as Record<string, unknown>;
    assert.equal(transformed.previous_response_id, undefined);
    assert.deepEqual(transformed.input, firstFresh.input, "retirement uses ordinary fresh payloads without inherited boundaries");
    resumed.observeProviderResponse(500);
    resumed.observeAssistantMessage(successfulAssistantMessage("error"), codexContext());
    assert.equal(JSON.parse(readFileSync(record.retirementFile, "utf8")).firstFreshRequestPending, true);

    const abortedRetry = workerPayload();
    abortedRetry.previous_response_id = "still-inherited";
    assert.equal(
      (resumed.transformPayload(abortedRetry, codexContext()) as Record<string, unknown>).previous_response_id,
      undefined,
      "a failed HTTP/stream attempt leaves the one-time strip pending"
    );
    resumed.observeProviderResponse(200);
    resumed.observeAssistantMessage(successfulAssistantMessage("aborted"), codexContext());
    assert.equal(JSON.parse(readFileSync(record.retirementFile, "utf8")).firstFreshRequestPending, true);

    const successfulRetry = workerPayload();
    successfulRetry.previous_response_id = "retry-after-abort";
    assert.equal(
      (resumed.transformPayload(successfulRetry, codexContext()) as Record<string, unknown>).previous_response_id,
      undefined
    );
    completeSuccessfulResponse(resumed);
    assert.equal(JSON.parse(readFileSync(record.retirementFile, "utf8")).firstFreshRequestPending, false);
    resumed.restoreNetwork();
    resumed = createWorkerCacheLineageRuntime(record);
    const normalContinuation = workerPayload();
    normalContinuation.previous_response_id = "new-worker-continuation";
    assert.equal(
      (resumed.transformPayload(normalContinuation, codexContext()) as Record<string, unknown>).previous_response_id,
      "new-worker-continuation",
      "only the first post-compaction request strips continuation state"
    );
  } finally {
    runtime?.restoreNetwork();
    resumed?.restoreNetwork();
    rmSync(root, { recursive: true, force: true });
  }
});

test("lineage summaries remain cheap, bounded, and non-throwing", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-summary-"));
  let runtime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    const record = captureAndPrepare(root);
    runtime = createWorkerCacheLineageRuntime(record);
    runtime.transformPayload(workerPayload(), codexContext());
    completeSuccessfulResponse(runtime);
    writeFileSync(record.snapshotFile, "corrupt large snapshot that operational summaries must not parse");
    for (let index = 0; index < 100; index += 1) {
      assert.deepEqual(summarizeWorkerCacheLineage(record), { mode: "adopted" });
    }
    writeFileSync(record.summaryFile, "not-json");
    assert.deepEqual(summarizeWorkerCacheLineage(record), {
      mode: "unavailable",
      reason: "Cache-lineage summary is unavailable or invalid."
    });
  } finally {
    runtime?.restoreNetwork();
    rmSync(root, { recursive: true, force: true });
  }
});

test("large ASCII parent payloads use their encoded size rather than a worst-case expansion", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-large-ascii-"));
  try {
    const payload = parentPayload();
    payload.input = [{
      role: "user",
      content: [{ type: "input_text", text: "x".repeat(2 * 1024 * 1024) }]
    }];
    const record = captureAndPrepare(root, false, payload);
    assert.equal(record.mode, "eligible");
    assert.ok(statSync(record.snapshotFile).size < WORKER_CACHE_LINEAGE_MAX_BYTES);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("JSON-compatible shared references and omitted values remain eligible", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-json-semantics-"));
  try {
    const payload = parentPayload() as Record<string, unknown>;
    const shared = { nested: "shared" };
    payload.first = shared;
    payload.second = shared;
    payload.omitted = undefined;
    payload.omittedFunction = () => "not serialized";
    payload.omittedSymbol = Symbol("not serialized");
    payload.arraySemantics = [undefined, () => "not serialized", Symbol("not serialized"), Number.NaN, Infinity, -0];
    const record = captureAndPrepare(root, false, payload);
    assert.equal(record.mode, "eligible");
    const snapshot = JSON.parse(readFileSync(record.snapshotFile, "utf8")) as {
      data: { payload: Record<string, unknown> };
    };
    assert.deepEqual(snapshot.data.payload.first, shared);
    assert.deepEqual(snapshot.data.payload.second, shared);
    assert.equal(Object.hasOwn(snapshot.data.payload, "omitted"), false);
    assert.equal(Object.hasOwn(snapshot.data.payload, "omittedFunction"), false);
    assert.equal(Object.hasOwn(snapshot.data.payload, "omittedSymbol"), false);
    assert.deepEqual(snapshot.data.payload.arraySemantics, [null, null, null, null, null, 0]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("capture eligibility accounts for the bounded persisted snapshot envelope", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-envelope-bound-"));
  try {
    const payload = parentPayload();
    const baseBytes = Buffer.byteLength(JSON.stringify({ ...payload, padding: "" }), "utf8");
    payload.padding = "x".repeat(WORKER_CACHE_LINEAGE_MAX_BYTES - baseBytes - 64);
    assert.deepEqual(captureRecord(root, false, payload), {
      version: 1,
      mode: "fresh",
      reason: "Parent Codex request snapshot exceeds the bounded size limit."
    });
    assert.equal(existsSync(path.join(root, "worker-one", "cache-lineage.json")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("capture freezes payloads and rejects accessors, toJSON, proxies, and exotic objects", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-live-shapes-"));
  try {
    let getterCalls = 0;
    const accessorPayload = parentPayload();
    Object.defineProperty(accessorPayload, "unstable", {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error("capture must not invoke getters");
      }
    });
    assert.deepEqual(captureRecord(path.join(root, "accessor"), false, accessorPayload), {
      version: 1,
      mode: "fresh",
      reason: "Parent Codex request payload is not bounded JSON within the snapshot limit."
    });
    assert.equal(getterCalls, 0);

    const toJsonPayload = parentPayload();
    toJsonPayload.toJSON = () => parentPayload();
    assert.equal(captureRecord(path.join(root, "to-json"), false, toJsonPayload).mode, "fresh");

    const proxyPayload = new Proxy(parentPayload(), {
      ownKeys() {
        throw new Error("capture must not traverse proxies");
      }
    });
    assert.doesNotThrow(() => captureRecord(path.join(root, "proxy"), false, proxyPayload));
    assert.equal(captureRecord(path.join(root, "proxy-result"), false, proxyPayload).mode, "fresh");

    const exoticPayload = parentPayload();
    exoticPayload.exotic = new Date(0);
    assert.equal(captureRecord(path.join(root, "exotic"), false, exoticPayload).mode, "fresh");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("capture validation rejects sparse and deeply nested payloads without unbounded traversal", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-structural-bounds-"));
  try {
    const sparse = parentPayload();
    sparse.input = new Array(Math.floor(WORKER_CACHE_LINEAGE_MAX_BYTES / 2) + 1);
    assert.doesNotThrow(() => captureRecord(path.join(root, "sparse"), false, sparse));
    assert.deepEqual(captureRecord(path.join(root, "sparse-result"), false, sparse), {
      version: 1,
      mode: "fresh",
      reason: "Parent Codex request payload is not bounded JSON within the snapshot limit."
    });

    const deep = parentPayload();
    let nested: Record<string, unknown> = {};
    deep.deep = nested;
    for (let depth = 0; depth < 130; depth += 1) {
      const child: Record<string, unknown> = {};
      nested.child = child;
      nested = child;
    }
    assert.deepEqual(captureRecord(path.join(root, "deep"), false, deep), {
      version: 1,
      mode: "fresh",
      reason: "Parent Codex request payload is not bounded JSON within the snapshot limit."
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("oversized parent payloads skip capture without throwing or persisting request artifacts", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-oversized-"));
  try {
    const legacyCaptureDir = path.join(root, ".cache-lineage");
    mkdirSync(legacyCaptureDir, { recursive: true });
    writeFileSync(path.join(legacyCaptureDir, "unreferenced-request.json"), "legacy");
    const handlers = new Map<string, Array<(event: any, context: ExtensionContext) => unknown>>();
    registerParentCacheLineageCapture({
      on(event: string, handler: (event: any, context: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      }
    } as unknown as ExtensionAPI, root, () => new Date("2026-09-24T12:00:00.000Z"));
    const context = codexContext();
    assert.doesNotThrow(() => handlers.get("before_provider_headers")![0]!({
      headers: { "session-id": inheritedAffinity }
    }, context));
    const oversized = parentPayload();
    oversized.instructions = "x".repeat(WORKER_CACHE_LINEAGE_MAX_BYTES);
    assert.doesNotThrow(() => handlers.get("before_provider_request")![0]!({ payload: oversized }, context));
    handlers.get("before_provider_headers")![0]!({ headers: { "session-id": inheritedAffinity } }, context);
    const cyclic = parentPayload();
    cyclic.self = cyclic;
    assert.doesNotThrow(() => handlers.get("before_provider_request")![0]!({ payload: cyclic }, context));
    const record = prepareWorkerCacheLineage({
      stateRoot: root,
      workerStateDir: path.join(root, "worker"),
      parentSessionFile,
      parentSessionId,
      route,
      marker: forkMarker,
      now: new Date("2026-09-24T12:00:01.000Z")
    });
    assert.deepEqual(record, {
      version: 1,
      mode: "fresh",
      reason: "Parent Codex request payload is not bounded JSON within the snapshot limit."
    });
    assert.equal(existsSync(path.join(root, ".cache-lineage")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("capture holder generations invalidate templates owned by an obsolete extension registration", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-generation-"));
  try {
    const firstRecord = captureAndPrepare(path.join(root, "first"));
    assert.equal(firstRecord.mode, "eligible");
    registerParentCacheLineageCapture({ on() {} } as unknown as ExtensionAPI, path.join(root, "second"));
    const stale = prepareWorkerCacheLineage({
      stateRoot: path.join(root, "second"),
      workerStateDir: path.join(root, "second", "worker"),
      parentSessionFile,
      parentSessionId,
      route,
      marker: forkMarker,
      now: new Date("2026-09-24T12:00:01.000Z")
    });
    assert.deepEqual(stale, {
      version: 1,
      mode: "fresh",
      reason: "No validated parent Codex request capture is available."
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parent cache capture canonicalizes a symlinked session ancestor before the session file exists", () => {
  const root = mkdtempSync(path.join(tmpdir(), "worker-lineage-session-alias-"));
  try {
    const realSessions = path.join(root, "real-sessions"); const aliasSessions = path.join(root, "alias-sessions"); mkdirSync(realSessions); symlinkSync(realSessions, aliasSessions, "dir");
    const aliasFile = path.join(aliasSessions, "parent.jsonl"); const realFile = path.join(realSessions, "parent.jsonl"); const sessionId = "alias-parent-session";
    const handlers = new Map<string, Function>(); const api = { on(name: string, handler: Function) { handlers.set(name, handler); } } as unknown as ExtensionAPI;
    registerParentCacheLineageCapture(api, path.join(root, "state"), () => new Date("2026-09-24T12:00:00.000Z"));
    const context = codexContext({ sessionManager: { getSessionFile: () => aliasFile, getSessionId: () => sessionId } });
    handlers.get("before_provider_headers")!({ headers: { "session-id": inheritedAffinity } }, context); handlers.get("before_provider_request")!({ payload: parentPayload() }, context);
    writeFileSync(realFile, "{}\n");
    const record = prepareWorkerCacheLineage({ stateRoot: path.join(root, "state"), workerStateDir: path.join(root, "worker"), parentSessionFile: realFile, parentSessionId: sessionId, route, marker: forkMarker, now: new Date("2026-09-24T12:00:01.000Z") });
    assert.equal(record.mode, "eligible", record.mode === "fresh" ? record.reason : undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("opt-in ACP provenance reconstructs the exact extended cache-lineage tool set", () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-worker-acp-lineage-"));
  const previous = process.env.PI_WORKER_RUNTIME_PROVENANCE;
  let runtime: ReturnType<typeof createWorkerCacheLineageRuntime> | undefined;
  try {
    const enabled = managedWorkerToolNames(["/opt/release/extensions/acp-agent/index.js"]);
    process.env.PI_WORKER_RUNTIME_PROVENANCE = JSON.stringify({ extensionPaths: ["/opt/release/extensions/acp-agent/index.js"] });
    runtime = createWorkerCacheLineageRuntime(captureAndPrepare(root));
    const transformed = runtime.transformPayload(workerPayload({ toolNames: enabled }), codexContext()) as Record<string, any>;
    assert.deepEqual(transformed.tool_choice.tools.map((tool: Record<string, unknown>) => tool.name), enabled);
  } finally {
    runtime?.restoreNetwork();
    rmSync(root, { recursive: true, force: true });
    if (previous === undefined) delete process.env.PI_WORKER_RUNTIME_PROVENANCE;
    else process.env.PI_WORKER_RUNTIME_PROVENANCE = previous;
  }
});

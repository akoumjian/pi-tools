#!/usr/bin/env node
import { execFile } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { isDeepStrictEqual, promisify } from "node:util";
import path from "node:path";
import { RpcClient } from "./worker-rpc/rpc-client.js";
import { captureAsyncJobProcessIdentity } from "../dist/worker-host/extensions/_shared/async-job-process.js";
import { hasAttestedManagedWorkerAcpExtension } from "../dist/worker-host/extensions/_shared/acp-delegate-provenance.js";
import { hasAttestedManagedPersonalAgyAdapter, parseWorkerGuestCapabilities } from "../dist/worker-host/extensions/_shared/agy-personal-contract.js";
import { writeAtomicJson } from "../dist/worker-host/extensions/_shared/atomic-json.js";
import { checkedWorkerPrompt } from "../dist/worker-host/extensions/_shared/worker-rpc-prompt.js";
import { executeWorkerBeadsHostRequest, executeWorkerResultHostRequest } from "../dist/worker-host/extensions/worker/host-runtime.js";

const execFileAsync = promisify(execFile);
const configFile = process.argv[2];
if (!configFile) throw new Error("Usage: worker-host.mjs <host-config.json>");
const config = JSON.parse(readFileSync(configFile, "utf8"));
const PROMPT_START_TIMEOUT_MS = 5_000;
const SETTLED_RESULT_GRACE_MS = 5_000;
const REVIEW_RESULT_REPAIR_PROMPT = "Your review turn settled without the required typed result. Do not restate the verdict in prose. Call worker_result_submit now with the review outcome, concise summary, and a detailed retained review artifact; use needs_input or blocked if a valid verdict cannot be submitted.";
if (config.version !== 2 || config.backend !== "docker-sandbox") throw new Error(`Unsupported worker host config: ${config.version}/${config.backend}`);
if (!Array.isArray(config.rpcArgs) || config.rpcArgs.length === 0) throw new Error("Worker host config requires trusted RPC arguments.");
if (typeof config.authorizationFile !== "string" || !path.isAbsolute(config.authorizationFile)) throw new Error("Worker host config requires exact launch authorization.");
if (typeof config.cancellationFile !== "string" || !path.isAbsolute(config.cancellationFile) || path.dirname(config.cancellationFile) !== path.dirname(config.authorizationFile)) throw new Error("Worker host config requires an exact host-only cancellation request path.");
if (typeof config.launchManifestFile !== "string" || !path.isAbsolute(config.launchManifestFile) || !/^[a-f0-9]{64}$/.test(config.launchManifestSha256 ?? "")) throw new Error("Worker host config requires an exact Sandbox launch manifest.");
if (createHash("sha256").update(readFileSync(config.launchManifestFile)).digest("hex") !== config.launchManifestSha256) throw new Error("Worker Sandbox launch manifest hash mismatch.");
if (config.timeoutMs !== undefined && (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs <= 0)) throw new Error("Worker host timeoutMs must be a positive safe integer when explicitly configured.");
// A capable release's complete capability record must be exact before any guest is trusted to echo it.
const expectedCapabilities = parseWorkerGuestCapabilities(config.runtimeProvenance?.capabilities, config.runtimeProvenance?.extensionPaths ?? [], "Worker host runtime provenance");
if (expectedCapabilities && !isDeepStrictEqual(expectedCapabilities, config.runtimeProvenance.capabilities)) throw new Error("Worker host runtime provenance capability is not the exact validated record.");
const processIdentity = captureAsyncJobProcessIdentity(process.pid, process.env.PI_WORKER_JOB_TOKEN);
writeAtomicJson(config.processFile, { version: 2, workerId: config.workerId, runId: config.runId, ...processIdentity, nonce: config.processNonce, hostConfigFile: config.hostConfigFile, startedAt: new Date().toISOString() });
assertLaunchAuthorization();

let acceptedHello;
let runtimeState;
let revoked = false;
let hostAdmissionState = "open";
let resultAdmission;
let admittedMutations = 0;
const mutationDrainWaiters = new Set();
const settlementObservers = new Set();
const signalSettlementChange = () => { setImmediate(() => { for (const observe of settlementObservers) observe(); }); };
const subscribeSettlementChange = (observe) => { settlementObservers.add(observe); return () => settlementObservers.delete(observe); };
const client = new RpcClient({
  cliPath: config.sandboxShimPath,
  cwd: config.workspaceRoot,
  env: { PI_WORKER_SANDBOX_LAUNCH_MANIFEST: config.launchManifestFile },
  args: config.rpcArgs,
  hostRequestHandlers: {
    worker_runtime_hello: async (payload) => {
      assertAuthorized("worker_runtime_hello");
      if (acceptedHello) throw new Error("Worker runtime hello was already accepted.");
      const hello = validateHello(payload);
      acceptedHello = hello;
      writeAtomicJson(config.helloFile, { ...hello, acceptedAt: new Date().toISOString() });
      return { accepted: true, protocolVersion: 1 };
    },
    worker_runtime_state: async (payload) => {
      assertAuthorized("worker_runtime_state");
      if (!acceptedHello) throw new Error("Worker runtime hello is required before state.");
      const state = validateState(payload);
      if (runtimeState && state.sequence <= runtimeState.sequence) throw new Error("Worker runtime state sequence must increase.");
      runtimeState = state;
      writeAtomicJson(config.stateFile, state);
      signalSettlementChange();
      return { accepted: true, sequence: state.sequence };
    },
    worker_result_submit: async (payload) => {
      assertAuthorized("worker_result_submit");
      if (!acceptedHello || !runtimeState) throw new Error("Worker runtime compatibility and state are required before result submission.");
      const recoveringAcceptedResult = hostAdmissionState === "accepted";
      if (hostAdmissionState === "submitting") { await resultAdmission; return executeWorkerResultHostRequest(payload); }
      if (!recoveringAcceptedResult) {
        if (runtimeState.admissionState !== "submitting" || runtimeState.activeJobCount !== 0 || runtimeState.activeDelegateCount !== 0 || runtimeState.pendingCompletionFollowUp) throw new Error("Worker runtime is not quiescent for result admission.");
        hostAdmissionState = "submitting";
        resultAdmission = (async () => { await drainAdmittedMutations(); return executeWorkerResultHostRequest(payload); })();
      } else resultAdmission = Promise.resolve().then(() => executeWorkerResultHostRequest(payload));
      try {
        const result = await resultAdmission;
        if (result?.details?.status === "accepted") { hostAdmissionState = "accepted"; revoked = true; }
        else if (!recoveringAcceptedResult) hostAdmissionState = "open";
        return result;
      } catch (error) { if (!recoveringAcceptedResult) hostAdmissionState = "open"; throw error; }
      finally { resultAdmission = undefined; signalSettlementChange(); }
    },
    worker_beads_tasks: async (payload) => {
      assertAuthorized("worker_beads_tasks");
      if (!acceptedHello) throw new Error("Worker runtime compatibility is required before Beads access.");
      const mutation = payload?.action === "update";
      if (mutation && hostAdmissionState !== "open") throw new Error("Worker mutation authority is sealed during or after result admission.");
      if (mutation) admittedMutations += 1;
      try { return await executeWorkerBeadsHostRequest(payload); }
      finally { if (mutation && --admittedMutations === 0) { for (const resolve of mutationDrainWaiters) resolve(); mutationDrainWaiters.clear(); } }
    }
  }
});

let stopping; let cancellationStarted = false;
const stop = () => stopping ??= (async () => { revoked = true; await drainAdmittedMutations(); await client.closeInputAndWait(); })();
const cancellationWatcher = setInterval(() => {
  if (cancellationStarted || !existsSync(config.cancellationFile)) return; cancellationStarted = true; rmSync(config.cancellationFile, { force: true }); revoked = true;
  void stopBoundedly().then(() => process.exit(143), (error) => { console.error(error); process.exit(1); });
}, 25);
cancellationWatcher.unref();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => { const exitCode = signal === "SIGINT" ? 130 : signal === "SIGHUP" ? 129 : 143; void stopBoundedly().then(() => process.exit(exitCode), (error) => { console.error(error); process.exit(1); }); });
let latestRuntimeError;
client.onEvent((event) => {
  const runtimeOutcome = terminalAssistantRuntimeOutcome(event);
  if (runtimeOutcome.observed) latestRuntimeError = runtimeOutcome.error;
  const summary = { type: event.type };
  for (const key of ["toolName", "toolCallId", "stopReason"]) if (typeof event[key] === "string") summary[key] = event[key];
  process.stdout.write(`${JSON.stringify({ type: "worker_rpc_event", workerId: config.workerId, runId: config.runId, event: summary })}\n`);
});

let completedSuccessfully = false;
try {
  await client.start();
  if (!acceptedHello) throw new Error("Worker RPC became ready without an accepted runtime hello.");
  const initialState = await client.getState(); assertSessionIdentity(initialState);
  if (config.provider === "agy" && (initialState.model?.provider !== config.provider || initialState.model.id !== config.model ||
      initialState.model.api !== "agy-acp-primary" || initialState.thinkingLevel !== config.thinkingLevel)) {
    throw new Error("Managed agy primary selected model or thinking level did not match the authorized route. No prompt sent.");
  }
  const resultSettlement = waitForResultSettlement(client, config.resultFile, config.timeoutMs, subscribeSettlementChange);
  const promptStart = observePromptStart(client);
  const promptAttempt = checkedWorkerPrompt(client, config.prompt).then(() => promptStart.acknowledge(), (error) => { if (isPromptResponseTimeout(error) && promptStart.sawCompaction()) return; promptStart.fail(error); });
  await Promise.all([promptAttempt, promptStart.promise, resultSettlement]);
  if (!runtimeState || runtimeState.admissionState !== "accepted" || runtimeState.agentPhase !== "idle" || runtimeState.activeJobCount !== 0 || runtimeState.activeDelegateCount !== 0 || runtimeState.pendingCompletionFollowUp) throw new Error(`Worker typed runtime state was not quiescent after result submission: ${JSON.stringify(runtimeState)}`);
  writeAtomicJson(config.settledFile, { version: 1, workerId: config.workerId, runId: config.runId, sessionId: config.sessionId, resultFile: config.resultFile, helloFile: config.helloFile, stateFile: config.stateFile, settledAt: new Date().toISOString() });
  completedSuccessfully = true;
  process.stdout.write(`${JSON.stringify({ type: "worker_host_result", workerId: config.workerId, runId: config.runId, sessionId: config.sessionId, resultFile: config.resultFile })}\n`);
} finally {
  clearInterval(cancellationWatcher);
  try { await stopBoundedly(); }
  catch (error) { if (!completedSuccessfully) throw error; console.error(`Worker RPC graceful shutdown failed after settled evidence: ${error instanceof Error ? error.message : String(error)}`); }
}

async function stopBoundedly() {
  const graceful = stop();
  const first = await boundedSettlement(graceful, 5_000);
  if (first.done && first.error === undefined) return;
  try { await execFileAsync(config.sbxPath, ["stop", config.sandbox.sandboxName], { encoding: "utf8", maxBuffer: 1024 * 1024, timeout: 5_000 }); } catch {}
  const hard = await boundedSettlement(graceful, 5_000);
  if (!hard.done) throw new Error(`Worker RPC did not exit after exact Sandbox stop for ${config.sandbox.sandboxName}.`);
  if (hard.error !== undefined) throw hard.error;
}
function boundedSettlement(promise, milliseconds) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; resolve({ done: false }); } }, milliseconds); timer.unref();
    promise.then(() => { if (!settled) { settled = true; clearTimeout(timer); resolve({ done: true }); } }, (error) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ done: true, error }); } });
  });
}

function assertAuthorized(service) {
  if (revoked && service !== "worker_runtime_state" && service !== "worker_result_submit") throw new Error("Worker host authority is revoked.");
  if (existsSync(config.resultFile) && (service === "worker_runtime_state" || service === "worker_result_submit")) return;
  assertLaunchAuthorization();
}
function assertLaunchAuthorization() {
  const value = JSON.parse(readFileSync(config.authorizationFile, "utf8"));
  if (value?.version !== 2 || value.workerId !== config.workerId || value.runId !== config.runId || value.processNonce !== config.processNonce || value.sandboxName !== config.sandbox.sandboxName || value.creationNonce !== config.sandbox.creationNonce) throw new Error(`Worker host launch authorization is no longer valid for ${config.workerId}/${config.runId}.`);
}
async function drainAdmittedMutations() {
  if (admittedMutations === 0) return;
  let resolveDrain; const drained = new Promise((resolve) => { resolveDrain = resolve; mutationDrainWaiters.add(resolve); });
  const outcome = await Promise.race([drained.then(() => "drained"), delay(15_000).then(() => "timeout")]);
  mutationDrainWaiters.delete(resolveDrain);
  if (outcome !== "drained" || admittedMutations !== 0) throw new Error("Timed out draining admitted worker mutations before authority settlement.");
}
function validateHello(value) {
  const expected = config.runtimeProvenance;
  const keys = ["version","workerId","runId","role","sessionId","protocolVersion","sandboxName","creationNonce","piRevision","profileRevision","piToolsRevision","piDocparserRevision","stagedLockSha256","resourceManifestSha256","runtimeProvenanceSha256","imageDigest","kitSha256","sbxVersion","sbxBuildCommit","inspectEvidenceSha256","sbxVersionEvidenceSha256","extensionPaths",...(expectedCapabilities ? ["capabilities"] : []),...(expected.observedSandboxId ? ["observedSandboxId"] : []),"observedRuntimeSha256"];
  assertExactObject(value, keys, "Worker runtime hello");
  if (value.version !== 1 || value.workerId !== config.workerId || value.runId !== config.runId || value.role !== config.role || value.sessionId !== config.sessionId || value.protocolVersion !== 1 || value.sandboxName !== config.sandbox.sandboxName || value.creationNonce !== config.sandbox.creationNonce) throw new Error("Worker runtime hello identity mismatch.");
  for (const key of ["piRevision", "profileRevision", "piToolsRevision", "piDocparserRevision", "stagedLockSha256", "resourceManifestSha256", "runtimeProvenanceSha256", "imageDigest", "kitSha256", "sbxVersion", "sbxBuildCommit", "inspectEvidenceSha256", "sbxVersionEvidenceSha256", ...(expected.observedSandboxId ? ["observedSandboxId"] : []), "observedRuntimeSha256"]) if (value[key] !== expected[key]) throw new Error(`Worker runtime hello ${key} mismatch.`);
  if (!Array.isArray(value.extensionPaths) || value.extensionPaths.length > 64 || value.extensionPaths.some((item) => typeof item !== "string" || item.length < 1 || item.length > 4096) || JSON.stringify(value.extensionPaths) !== JSON.stringify(expected.extensionPaths)) throw new Error("Worker runtime hello extensionPaths mismatch.");
  if (expectedCapabilities && !isDeepStrictEqual(value.capabilities, expectedCapabilities)) throw new Error("Worker runtime hello capabilities mismatch.");
  return value;
}
function validateState(value) {
  const legacy = value?.version === 1;
  assertExactObject(value, legacy
    ? ["version","workerId","runId","sequence","agentPhase","activeJobCount","pendingCompletionFollowUp","admissionState"]
    : ["version","workerId","runId","sequence","agentPhase","activeJobCount","activeDelegateCount","pendingCompletionFollowUp","admissionState"], "Worker runtime state");
  const acpAttested = hasAttestedManagedWorkerAcpExtension(config.runtimeProvenance.extensionPaths) || hasAttestedManagedPersonalAgyAdapter(config.runtimeProvenance.extensionPaths);
  if ((legacy && acpAttested) || ![1, 2].includes(value.version) || value.workerId !== config.workerId || value.runId !== config.runId || !Number.isSafeInteger(value.sequence) || value.sequence < 1 || !["active", "idle", "shutting_down"].includes(value.agentPhase) || !Number.isSafeInteger(value.activeJobCount) || value.activeJobCount < 0 || value.activeJobCount > 10000 || (!legacy && (!Number.isSafeInteger(value.activeDelegateCount) || value.activeDelegateCount < 0 || value.activeDelegateCount > 1000)) || typeof value.pendingCompletionFollowUp !== "boolean" || !["open", "submitting", "accepted"].includes(value.admissionState)) throw new Error("Invalid worker runtime state.");
  return legacy ? { ...value, activeDelegateCount: 0 } : value;
}
function assertExactObject(value, keys, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  const actual = Object.keys(value).sort(); const expected = [...keys].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${label} fields are invalid.`);
}
function assertSessionIdentity(state) { if (state.sessionId !== config.sessionId) throw new Error(`Worker RPC session mismatch: expected ${config.sessionId}, found ${state.sessionId}.`); }
function observePromptStart(rpcClient) {
  let finish; let finished = false; let promptAcknowledged = false; let compactionObserved = false; let timeout;
  const promise = new Promise((resolve, reject) => { finish = (error) => { if (finished) return; finished = true; if (timeout !== undefined) clearTimeout(timeout); unsubscribe(); if (error) reject(error); else resolve(); }; });
  const unsubscribe = rpcClient.onEvent((event) => { if (event.type === "compaction_start") { compactionObserved = true; return; } if (event.type === "response" && event.command === "prompt" && event.success === false) { finish(new Error(typeof event.error === "string" ? event.error : "Worker RPC prompt failed after compaction.")); return; } if (event.type === "agent_start") finish(); });
  return { promise, acknowledge() { if (finished || promptAcknowledged) return; promptAcknowledged = true; timeout = setTimeout(() => finish(new Error("Worker RPC prompt response did not begin an agent turn.")), PROMPT_START_TIMEOUT_MS); }, fail(error) { finish(error instanceof Error ? error : new Error("Worker RPC prompt failed.")); }, sawCompaction() { return compactionObserved; } };
}
function isPromptResponseTimeout(error) { return error instanceof Error && error.message.startsWith("Timeout waiting for response to prompt."); }
function terminalAssistantRuntimeOutcome(event) {
  if (!event || typeof event !== "object" || event.type !== "message_end" || !event.message || typeof event.message !== "object" || event.message.role !== "assistant") return { observed: false };
  const message = event.message;
  if (message.stopReason !== "error") return { observed: true, error: undefined };
  const detail = typeof message.errorMessage === "string" && message.errorMessage.trim() ? message.errorMessage.trim() : "Provider/runtime assistant turn failed.";
  return { observed: true, error: detail.length > 4_000 ? `${detail.slice(0, 3_997)}...` : detail };
}
function waitForResultSettlement(rpcClient, resultFile, timeoutMs, subscribeToSettlementChange) {
  return new Promise((resolve, reject) => {
    let finished = false; let turnStarted = false; let turnSettled = false; let turnStartStateSequence = 0; let requestedReviewResultRepair = false; let timeout; let graceTimeout;
    const clearGraceTimeout = () => { if (graceTimeout !== undefined) { clearTimeout(graceTimeout); graceTimeout = undefined; } };
    const finish = (error) => {
      if (finished) return;
      finished = true; clearGraceTimeout();
      if (timeout !== undefined) clearTimeout(timeout);
      unsubscribeEvents(); unsubscribeChanges();
      if (error) reject(error); else resolve();
    };
    const typedAcceptedIdle = () => runtimeState?.admissionState === "accepted" && runtimeState?.agentPhase === "idle" && runtimeState?.activeJobCount === 0 && runtimeState?.activeDelegateCount === 0 && !runtimeState?.pendingCompletionFollowUp;
    const typedSettledOpenIdle = () => hostAdmissionState === "open" && runtimeState?.admissionState === "open" && runtimeState?.agentPhase === "idle" && runtimeState?.activeJobCount === 0 && !runtimeState?.pendingCompletionFollowUp;
    const typedOpenIdle = () => typedSettledOpenIdle() && runtimeState.activeDelegateCount === 0;
    const typedUnresolvedDelegateIdle = () => typedSettledOpenIdle() && runtimeState.activeDelegateCount > 0 && runtimeState.sequence > turnStartStateSequence;
    const reconcile = () => {
      if (finished || !turnSettled) { clearGraceTimeout(); return; }
      if (existsSync(resultFile) && typedAcceptedIdle()) { finish(); return; }
      if (existsSync(resultFile) || (!typedOpenIdle() && !typedUnresolvedDelegateIdle())) { clearGraceTimeout(); return; }
      if (graceTimeout !== undefined) return;
      graceTimeout = setTimeout(async () => {
        graceTimeout = undefined;
        if (finished || !turnSettled || existsSync(resultFile) || (!typedOpenIdle() && !typedUnresolvedDelegateIdle())) return reconcile();
        if (typedUnresolvedDelegateIdle()) return finish(new Error(`Worker turn settled with ${runtimeState.activeDelegateCount} unresolved ACP delegate ownership record(s) and no worker_result_submit.`));
        if (latestRuntimeError) return finish(new Error(`Worker agent failed before result submission: ${latestRuntimeError}`));
        if (config.role !== "review" || requestedReviewResultRepair) return finish(new Error("Worker turn settled without worker_result_submit."));
        requestedReviewResultRepair = true; turnStarted = false; turnSettled = false;
        try { await checkedWorkerPrompt(rpcClient, REVIEW_RESULT_REPAIR_PROMPT, { streamingBehavior: "followUp" }); }
        catch (error) { finish(error); }
      }, SETTLED_RESULT_GRACE_MS);
    };
    const unsubscribeChanges = subscribeToSettlementChange(reconcile);
    const unsubscribeEvents = rpcClient.onEvent((event) => {
      if (event.type === "agent_start") { turnStarted = true; turnSettled = false; turnStartStateSequence = runtimeState?.sequence ?? 0; clearGraceTimeout(); return; }
      if (event.type === "agent_settled" && turnStarted) { turnSettled = true; setImmediate(reconcile); }
    });
    if (timeoutMs !== undefined) timeout = setTimeout(() => finish(new Error(`Worker result settlement timed out after ${timeoutMs}ms.`)), timeoutMs);
  });
}
function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

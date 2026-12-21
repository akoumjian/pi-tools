import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { startManagedAsyncJob, type ManagedAsyncJobHandle } from "../async-shell/index.js";
import { resolveExecutable } from "../_shared/executable.js";
import { assertSubagentRouteAllowed } from "../_shared/model-spec.js";
import { asyncJobTokenProcessIds } from "../_shared/async-job.js";
import { AGY_PRIMARY_PROVIDER, MANAGED_AGY_PRIMARY_ROUTE_ENV, WORKER_AGY_SESSION_ENV, assertManagedAgyPrimaryRoute, type WorkerAgyBinding, type WorkerAgySession } from "../_shared/agy-primary-route.js";
import { workerHostJobIdentity } from "../_shared/worker-host-job.js";
import type { WorkerRole } from "./registry.js";
import type { WorkerSandboxReference } from "./sandbox.js";
import type { WorkerCacheLineageRecord } from "./cache-lineage.js";
import { isEnrolledAgyIntent, MANAGED_PERSONAL_AGY_ENV, hasAttestedManagedPersonalAgyAdapter, parseManagedPersonalAgyGuestSelection, parseWorkerGuestCapabilities, type ManagedPersonalAgyGuestSelection, type WorkerGuestCapabilities } from "../_shared/agy-personal-contract.js";

export type WorkerBeadsRoute = { prefix: "personal"; path: string; databasePath: string };
export type WorkerLaunchRecord = {
  workerId: string; runId: string; jobId: string; sessionId: string; sessionFile: string; workerRoot: string; workspaceRoot: string;
  taskIds: string[]; role: WorkerRole; modelSelection: string; cacheLineage?: WorkerCacheLineageRecord;
  /** Host-provisioned private agy selection; only ever set for an exact selected run. */
  personalAgy?: ManagedPersonalAgyGuestSelection;
  nativeAgy?: WorkerAgyBinding;
};
export type WorkerRuntimeProvenance = { protocolVersion: 1; sandboxName: string; creationNonce: string; piRevision: string; profileRevision: string; piToolsRevision: string; piDocparserRevision: string; stagedLockSha256: string; resourceManifestSha256: string; runtimeProvenanceSha256: string; imageDigest: string; kitSha256: string; sbxVersion: "v0.49.1"; sbxBuildCommit: string; inspectEvidenceSha256: string; sbxVersionEvidenceSha256: string; extensionPaths: string[]; capabilities?: WorkerGuestCapabilities; observedSandboxId?: string; observedRuntimeSha256: string };
export type WorkerHostConfig = {
  version: 2; backend: "docker-sandbox"; workerId: string; runId: string; sessionId: string; sessionFile: string; sessionDir: string;
  workerRoot: string; workspaceRoot: string; supervisionRoot: string; asyncJobRoot: string; taskIds: string[]; role: WorkerRole; cacheLineage?: WorkerCacheLineageRecord;
  resultFile: string; settledFile: string; helloFile: string; stateFile: string; processFile: string; processNonce: string; hostConfigFile: string; cancellationFile: string;
  authorizationFile: string; launchManifestFile: string; launchManifestSha256: string; prompt: string; provider: string; model: string; thinkingLevel: string;
  bdPath: string; beadsRoute: WorkerBeadsRoute; sandbox: WorkerSandboxReference; sandboxShimPath: string; sbxPath: string;
  runtimeProvenance: WorkerRuntimeProvenance; rpcArgs: string[]; timeoutMs?: number;
};
export type WorkerHostProcess = { version: 2; workerId: string; runId: string; pid: number; processToken: string; processStartToken: string; nonce: string; hostConfigFile: string; startedAt: string };
export type WorkerHostSettlement = { version: 1; workerId: string; runId: string; sessionId: string; resultFile: string; helloFile?: string; stateFile?: string; settledAt: string };
export type LaunchWorkerHostInput = {
  record: WorkerLaunchRecord; prompt: string; resultFile: string; runDir: string; processFile: string; processNonce: string; hostJobRoot: string;
  timeoutMs?: number; bdPath?: string; beadsRoute: WorkerBeadsRoute; sandbox: WorkerSandboxReference; sbxPath: string;
};
export type ResolveWorkerBeadsRouteOptions = { signal?: AbortSignal; timeoutMs?: number; killGraceMs?: number };
const MAX_BEADS_ROUTE_OUTPUT_BYTES = 64 * 1024;
export const WORKER_LAUNCH_BEADS_ROUTE_TIMEOUT_MS = 180_000;
const WORKER_BEADS_ROUTE_KILL_GRACE_MS = 1_000;

export function launchWorkerHost(api: ExtensionAPI, context: ExtensionContext, input: LaunchWorkerHostInput): { handle: ManagedAsyncJobHandle; config: WorkerHostConfig; configFile: string } {
  const record = input.record; const route = parseModelSelection(record.modelSelection);
  assertSubagentRouteAllowed(route, `Worker ${record.workerId} host route`);
  const primaryRoute = managedAgyPrimaryWorkerRoute(record.modelSelection, record.role, record.personalAgy !== undefined);
  if (!record.sessionFile) throw new Error(`Worker ${record.workerId} has no retained session file.`);
  if (input.timeoutMs !== undefined && (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs <= 0)) throw new Error("Worker host timeoutMs must be a positive safe integer when explicitly configured.");
  const supervisionRoot = path.resolve(input.runDir);
  mkdirSync(input.runDir, { recursive: true, mode: 0o700 });
  const bdPath = input.bdPath ?? resolveExecutable("bd");
  const configFile = path.join(input.runDir, "host.json"); const authorizationFile = path.join(input.runDir, "host-authorization.json"); const launchManifestFile = path.join(input.runDir, "sandbox-launch.json");
  if (!input.sandbox.observedRuntimeSha256 || !input.sandbox.createEvidenceSha256 || !input.sandbox.inspectEvidenceSha256 || !input.sandbox.sbxVersionEvidenceSha256) throw new Error("Worker Sandbox host observation is required before supervisor launch.");
  if (record.role === "review" && !input.sandbox.reviewOverlay?.setupEvidenceSha256) throw new Error("Review worker launch requires exact writable disposable OverlayFS setup evidence.");
  if (record.role !== "review" && input.sandbox.reviewOverlay) throw new Error("Non-review worker launch refused unexpected review OverlayFS authority.");
  const runtimeProvenance = workerRuntimeProvenance(input.sandbox);
  const config: WorkerHostConfig = {
    version: 2, backend: "docker-sandbox", workerId: record.workerId, runId: record.runId, sessionId: record.sessionId,
    sessionFile: record.sessionFile, sessionDir: path.dirname(record.sessionFile), workerRoot: record.workerRoot, workspaceRoot: record.workspaceRoot,
    supervisionRoot, asyncJobRoot: path.join(record.workerRoot, "async-shell"), taskIds: [...record.taskIds], role: record.role, ...(record.cacheLineage ? { cacheLineage: record.cacheLineage } : {}),
    resultFile: input.resultFile, settledFile: path.join(input.runDir, "settled.json"), helloFile: path.join(input.runDir, "runtime-hello.json"), stateFile: path.join(input.runDir, "runtime-state.json"), processFile: input.processFile,
    processNonce: input.processNonce, hostConfigFile: configFile, cancellationFile: path.join(input.runDir, "cancel-request.json"), authorizationFile, launchManifestFile, launchManifestSha256: "", prompt: input.prompt,
    provider: route.provider, model: route.model, thinkingLevel: route.thinkingLevel, bdPath, beadsRoute: validateWorkerBeadsRoute(input.beadsRoute),
    sandbox: input.sandbox, sandboxShimPath: resolveSandboxShimScript(), sbxPath: input.sbxPath, runtimeProvenance, rpcArgs: [], ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs })
  };
  config.rpcArgs = buildWorkerRpcArgs(config);
  const authorization = { version: 2, workerId: config.workerId, runId: config.runId, processNonce: config.processNonce, sandboxName: config.sandbox.sandboxName, creationNonce: config.sandbox.creationNonce };
  writeFileSync(authorizationFile, `${JSON.stringify(authorization, null, 2)}\n`, { mode: 0o600 });
  const personalAgy = record.personalAgy === undefined ? undefined : verifiedPersonalAgyEnvironment(record, input.sandbox);
  const guestEnvironment: Record<string, string> = {
    HOME: "/home/agent", ANTHROPIC_OAUTH_TOKEN: "sk-ant-oat01-abcdefghijklmnop", PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", SHELL: "/bin/bash", GIT_OPTIONAL_LOCKS: "0", SEARXNG_URL: config.sandbox.searxngUrl, PI_CODING_AGENT_DIR: config.sandbox.codingAgentDir,
    PI_WORKER_HOST_RPC: "1", PI_WORKER_ID: config.workerId, PI_WORKER_RUN_ID: config.runId, PI_WORKER_WORKSPACE_ROOT: config.workspaceRoot,
    PI_WORKER_STATE_ROOT: config.workerRoot, PI_WORKER_ASYNC_JOB_ROOT: config.asyncJobRoot, PI_WORKER_TASK_IDS: JSON.stringify(config.taskIds), PI_WORKER_ROLE: config.role,
    PI_WORKER_RUNTIME_PROVENANCE: JSON.stringify(runtimeProvenance), ...(config.cacheLineage ? { PI_WORKER_CACHE_LINEAGE: JSON.stringify(config.cacheLineage) } : {}),
    ...(personalAgy ? { [MANAGED_PERSONAL_AGY_ENV]: personalAgy } : {}),
    ...(primaryRoute ? { [MANAGED_AGY_PRIMARY_ROUTE_ENV]: primaryRoute } : {}),
    ...workerAgySessionEnvironment(record)
  };
  const launchManifestText = `${JSON.stringify({ version: 1, sbxPath: config.sbxPath, sandbox: config.sandbox, guestEnvironment }, null, 2)}\n`;
  config.launchManifestSha256 = createHash("sha256").update(launchManifestText).digest("hex");
  writeFileSync(launchManifestFile, launchManifestText, { mode: 0o600 });
  writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  const hostProcessToken = randomUUID();
  const jobIdentity = workerHostJobIdentity(record.workerId, record.runId);
  const handle = startManagedAsyncJob(api, context, {
    jobId: record.jobId, job_name: `worker ${record.workerId}`, command: jobIdentity.command,
    cwd: record.workspaceRoot, executable: process.execPath, args: [resolveWorkerHostScript(), configFile],
    env: { ...process.env, PI_WORKER_JOB_TOKEN: hostProcessToken, PI_WORKER_ID: record.workerId, PI_WORKER_RUN_ID: record.runId, PI_WORKER_RESULT_FILE: input.resultFile,
      PI_WORKER_WORKSPACE_ROOT: record.workspaceRoot, PI_WORKER_STATE_ROOT: record.workerRoot, PI_WORKER_SUPERVISION_ROOT: supervisionRoot, PI_WORKER_ASYNC_JOB_ROOT: config.asyncJobRoot,
      PI_WORKER_TASK_IDS: JSON.stringify(record.taskIds), PI_WORKER_ROLE: config.role, PI_WORKER_BD_PATH: config.bdPath, PI_WORKER_BEADS_ROUTE: JSON.stringify(config.beadsRoute),
      PI_WORKER_AUTHORIZATION_FILE: config.authorizationFile, PI_WORKER_PROCESS_NONCE: config.processNonce, ...(config.cacheLineage ? { PI_WORKER_CACHE_LINEAGE: JSON.stringify(config.cacheLineage) } : {}) },
    notifyOnExit: false, settleProcessGroup: true, processToken: hostProcessToken,
    jobRoot: input.hostJobRoot, managedBy: jobIdentity.managedBy
  });
  return { handle, config, configFile };
}

/** Exact host launch provenance. A capable release carries its complete validated capability record. */
export function workerRuntimeProvenance(sandbox: WorkerSandboxReference): WorkerRuntimeProvenance {
  if (!sandbox.observedRuntimeSha256 || !sandbox.inspectEvidenceSha256 || !sandbox.sbxVersionEvidenceSha256) throw new Error("Worker Sandbox host observation is required before supervisor launch.");
  const capabilities = parseWorkerGuestCapabilities(sandbox.capabilities, sandbox.extensionPaths, "Worker Sandbox reference");
  return { protocolVersion: 1, sandboxName: sandbox.sandboxName, creationNonce: sandbox.creationNonce, piRevision: sandbox.revisions.pi, profileRevision: sandbox.revisions.profile, piToolsRevision: sandbox.revisions.piTools, piDocparserRevision: sandbox.revisions.piDocparser, stagedLockSha256: sandbox.stagedLockSha256, resourceManifestSha256: sandbox.resourceManifestSha256, runtimeProvenanceSha256: sandbox.runtimeProvenanceSha256, imageDigest: sandbox.imageDigest, kitSha256: sandbox.kitSha256, sbxVersion: sandbox.sbxVersion, sbxBuildCommit: sandbox.sbxBuildCommit, inspectEvidenceSha256: sandbox.inspectEvidenceSha256, sbxVersionEvidenceSha256: sandbox.sbxVersionEvidenceSha256, extensionPaths: [...sandbox.extensionPaths], ...(capabilities ? { capabilities } : {}), ...(sandbox.observedSandboxId ? { observedSandboxId: sandbox.observedSandboxId } : {}), observedRuntimeSha256: sandbox.observedRuntimeSha256 };
}

export function managedAgyPrimaryWorkerRoute(selection: string, role: WorkerRole, provisioned: boolean): string | undefined {
  if (parseModelSelection(selection).provider !== AGY_PRIMARY_PROVIDER) return undefined;
  assertManagedAgyPrimaryRoute(selection, role);
  if (!provisioned) throw new Error("agy primary requires an explicitly selected and attested dedicated agy runtime.");
  return selection;
}

export function workerAgySessionEnvironment(record: WorkerLaunchRecord): Record<string, string> {
  const { nativeAgy, personalAgy, workerId, runId, sessionId, sessionFile, role, modelSelection: route } = record;
  if (!personalAgy || !("liveTrial" in personalAgy) || !isEnrolledAgyIntent(personalAgy.liveTrial)) {
    if (nativeAgy) throw new Error("Unexpected durable agy worker binding.");
    return {};
  }
  if (!nativeAgy || !/^[a-f0-9]{64}$/.test(nativeAgy.identity) || typeof nativeAgy.initial !== "boolean") {
    throw new Error("Missing durable agy worker binding.");
  }
  const scope: WorkerAgySession = { identity: nativeAgy.identity, initial: nativeAgy.initial, workerId, runId, sessionId, sessionFile, role, route };
  return { [WORKER_AGY_SESSION_ENV]: JSON.stringify(scope) };
}

/** The guest selection is delivered only through this hash-bound launch manifest, for the exact attested run. */
export function verifiedPersonalAgyEnvironment(record: WorkerLaunchRecord, sandbox: WorkerSandboxReference): string {
  const text = JSON.stringify(record.personalAgy);
  const selection = parseManagedPersonalAgyGuestSelection(text);
  // Both the selection and the release capability are exact-parsed against the same pinned record.
  const releaseCapabilities = parseWorkerGuestCapabilities(sandbox.capabilities, sandbox.extensionPaths, "Worker Sandbox reference");
  const intent = "liveTrial" in selection ? selection.liveTrial : undefined;
  if (isEnrolledAgyIntent(intent)) {
    assertManagedAgyPrimaryRoute(record.modelSelection, record.role);
    if (selection.model !== parseModelSelection(record.modelSelection).model) throw new Error("Enrolled agy model mismatch.");
    if (intent.role !== record.role) throw new Error("Enrolled agy role mismatch.");
  } else if (record.role !== "work") throw new Error("Personal agy trial requires a capable work Sandbox.");
  if (selection.workerId !== record.workerId || selection.runId !== record.runId || sandbox.workerId !== record.workerId || sandbox.runId !== record.runId || Boolean(sandbox.reviewOverlay) !== (record.role === "review") || !hasAttestedManagedPersonalAgyAdapter(sandbox.extensionPaths) || !releaseCapabilities) {
    throw new Error("Personal agy launch selection does not match this exact attested capable work Sandbox.");
  }
  return text;
}
export function readWorkerHostProcess(processFile: string): WorkerHostProcess { const value = JSON.parse(readFileSync(processFile, "utf8")) as Partial<WorkerHostProcess>; if (value.version !== 2 || typeof value.workerId !== "string" || typeof value.runId !== "string" || !Number.isInteger(value.pid) || typeof value.processToken !== "string" || typeof value.processStartToken !== "string" || typeof value.nonce !== "string" || typeof value.hostConfigFile !== "string" || typeof value.startedAt !== "string") throw new Error(`Invalid worker host process marker: ${processFile}`); return value as WorkerHostProcess; }
export function readWorkerHostSettlement(settledFile: string): WorkerHostSettlement { const value = JSON.parse(readFileSync(settledFile, "utf8")) as Partial<WorkerHostSettlement>; if (value.version !== 1 || typeof value.workerId !== "string" || typeof value.runId !== "string" || typeof value.sessionId !== "string" || typeof value.resultFile !== "string" || typeof value.settledAt !== "string") throw new Error(`Invalid worker host settlement: ${settledFile}`); return value as WorkerHostSettlement; }
export function buildWorkerRpcArgs(config: WorkerHostConfig): string[] {
  return ["--session", config.sessionFile, "--session-dir", config.sessionDir, "--model", `${config.provider}/${config.model}`, "--thinking", config.thinkingLevel,
    "--no-approve", "--no-context-files", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-extensions",
    ...config.sandbox.extensionPaths.flatMap((extensionPath) => ["-e", extensionPath])];
}
export async function resolveWorkerBeadsRouteAsync(bdPath: string, cwd: string, options: ResolveWorkerBeadsRouteOptions = {}): Promise<WorkerBeadsRoute> {
  const timeoutMs = options.timeoutMs ?? WORKER_LAUNCH_BEADS_ROUTE_TIMEOUT_MS;
  const killGraceMs = options.killGraceMs ?? WORKER_BEADS_ROUTE_KILL_GRACE_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || !Number.isSafeInteger(killGraceMs) || killGraceMs <= 0) throw new Error("Worker Beads route bounds must be positive safe integers.");
  if (options.signal?.aborted) throw new Error("Worker Beads route resolution was cancelled before it started.");
  const output = await new Promise<string>((resolve, reject) => {
    const supervised = process.platform !== "win32";
    const processToken = randomUUID();
    const supervisorEnv = { ...process.env }; delete supervisorEnv.PI_WORKER_JOB_TOKEN; delete supervisorEnv.BD_DISABLE_EVENT_FLUSH;
    const directRouteEnv = { ...process.env, BD_DISABLE_EVENT_FLUSH: "1" };
    const child = supervised
      ? spawn(process.execPath, [resolveWorkerRouteSupervisorScript(), bdPath, processToken], { cwd, env: supervisorEnv, stdio: ["ignore", "pipe", "pipe", "ipc"], detached: true })
      : spawn(bdPath, ["where", "--json"], { cwd, env: directRouteEnv, stdio: ["ignore", "pipe", "pipe"] });
    const childPid = child.pid; const stdoutStream = child.stdout!; const stderrStream = child.stderr!;
    let stdout = Buffer.alloc(0); let stderrBytes = 0; let stopping: Error | undefined; let cleanupUnconfirmed: Error | undefined; let settled = false; let directChildExited = false; let stdioClosed = false; let supervisorExitRequested = false;
    let routeResult: { code: number | null; signal: NodeJS.Signals | null; error?: string } | undefined;
    let deadline: NodeJS.Timeout | undefined; let escalation: NodeJS.Timeout | undefined; let hardCleanup: NodeJS.Timeout | undefined; let directReapDeadline: NodeJS.Timeout | undefined;

    const ownedRouteProcessIds = (): number[] | undefined => {
      if (!supervised) return directChildExited || child.exitCode !== null || child.signalCode !== null ? [] : childPid === undefined ? undefined : [childPid];
      try { return asyncJobTokenProcessIds(processToken); } catch { return undefined; }
    };
    const sendSupervisorMessage = (message: { type: "signal"; signal: "SIGTERM" | "SIGKILL" } | { type: "exit" }): boolean => {
      if (!supervised || directChildExited || child.exitCode !== null || child.signalCode !== null || !child.connected) return false;
      try { child.send(message, () => {}); return true; } catch { return false; }
    };
    const signalOwnedProcess = (signal: "SIGTERM" | "SIGKILL"): boolean => {
      if (supervised) return sendSupervisorMessage({ type: "signal", signal });
      if (directChildExited || child.exitCode !== null || child.signalCode !== null) return false;
      try { return child.kill(signal); } catch { return false; }
    };
    const requestSupervisorExit = (): void => {
      if (!supervised || supervisorExitRequested || directChildExited) return;
      supervisorExitRequested = true;
      if (!sendSupervisorMessage({ type: "exit" }) && !stopping) stop(new Error("Worker Beads route supervisor could not confirm a clean exit."));
    };
    const routeExitError = (): Error | undefined => routeResult?.error
      ? new Error(`Worker Beads route process failed: ${routeResult.error}`)
      : routeResult && routeResult.code !== 0 ? new Error(`Worker Beads route process exited unsuccessfully (${routeResult.code ?? routeResult.signal ?? "unknown"}).`) : undefined;
    const advanceCompletedRoute = (): void => {
      if (!supervised || !routeResult || settled) return;
      const owned = ownedRouteProcessIds();
      if (owned?.length === 0) { requestSupervisorExit(); return; }
      if (!stopping) stop(new Error(owned ? "Worker Beads route process exited while attributable descendants remained." : "Worker Beads route descendant ownership could not be confirmed."));
    };
    const cleanupError = (directReapUnconfirmed = false): Error => new Error(`${stopping?.message ?? "Worker Beads route resolution stopped."} Attributable route-process cleanup could not be confirmed before its bounded deadline.${directReapUnconfirmed ? " Direct supervisor reaping also remained unconfirmed." : ""}`);
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      if (deadline) clearTimeout(deadline);
      if (escalation) clearTimeout(escalation);
      if (hardCleanup) clearTimeout(hardCleanup);
      if (directReapDeadline) clearTimeout(directReapDeadline);
      options.signal?.removeEventListener("abort", onAbort);
      stdoutStream.off("data", onStdoutData); stderrStream.off("data", onStderrData);
      child.off("error", onChildError); child.off("exit", onChildExit); child.off("close", onChildClose); child.off("message", onSupervisorMessage);
      if (error) reject(error); else resolve(stdout.toString("utf8"));
    };
    const hardSettle = (): void => {
      if (settled || !stopping) return;
      const directExited = directChildExited || child.exitCode !== null || child.signalCode !== null;
      if (directExited && stdioClosed && ownedRouteProcessIds()?.length === 0) return finish(stopping);
      cleanupUnconfirmed = cleanupError();
      stdoutStream.destroy(); stderrStream.destroy();
      if (directExited) return finish(cleanupUnconfirmed);
      try { child.kill("SIGKILL"); } catch {}
      directReapDeadline = setTimeout(() => finish(cleanupError(true)), killGraceMs);
    };
    const stop = (error: Error): void => {
      if (stopping || settled) return;
      stopping = error;
      signalOwnedProcess("SIGTERM");
      escalation = setTimeout(() => {
        if (settled) return;
        signalOwnedProcess("SIGKILL");
        hardCleanup = setTimeout(hardSettle, killGraceMs);
      }, killGraceMs);
    };
    const onAbort = (): void => stop(new Error("Worker Beads route resolution was cancelled."));
    const onStdoutData = (chunk: Buffer): void => {
      if (stopping) return;
      stdout = Buffer.concat([stdout, chunk]);
      if (stdout.length > MAX_BEADS_ROUTE_OUTPUT_BYTES) stop(new Error("Worker Beads route output exceeded its bounded limit."));
    };
    const onStderrData = (chunk: Buffer): void => {
      if (stopping) return;
      stderrBytes += chunk.length;
      if (stderrBytes > MAX_BEADS_ROUTE_OUTPUT_BYTES) stop(new Error("Worker Beads route diagnostics exceeded their bounded limit."));
    };
    const onSupervisorMessage = (message: unknown): void => {
      if (!supervised || routeResult || !message || typeof message !== "object") return;
      const value = message as { type?: unknown; code?: unknown; signal?: unknown; error?: unknown };
      if (value.type !== "route-complete" || value.code !== null && typeof value.code !== "number" || value.signal !== null && typeof value.signal !== "string" || value.error !== undefined && typeof value.error !== "string") return;
      routeResult = { code: value.code as number | null, signal: value.signal as NodeJS.Signals | null, ...(typeof value.error === "string" ? { error: value.error } : {}) };
      advanceCompletedRoute();
    };
    const onChildError = (error: Error): void => {
      const processError = new Error(`Worker Beads route supervisor failed: ${error.message}`);
      if (childPid !== undefined) { if (!stopping) stop(processError); return; }
      finish(stopping ?? processError);
    };
    const onChildExit = (): void => { directChildExited = true; if (cleanupUnconfirmed && stdioClosed) finish(cleanupUnconfirmed); };
    const onChildClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      stdioClosed = true;
      const owned = ownedRouteProcessIds();
      if (stopping) { if (owned?.length === 0) finish(cleanupUnconfirmed ?? stopping); return; }
      if (!supervised) return finish(code === 0 ? undefined : new Error(`Worker Beads route process exited unsuccessfully (${code ?? signal ?? "unknown"}).`));
      if (!routeResult) return stop(new Error(`Worker Beads route supervisor exited before reporting the route process (${code ?? signal ?? "unknown"}).`));
      if (owned?.length !== 0) return stop(new Error(owned ? "Worker Beads route supervisor exited while attributable descendants remained." : "Worker Beads route descendant ownership could not be confirmed."));
      finish(routeExitError());
    };

    stdoutStream.on("data", onStdoutData); stderrStream.on("data", onStderrData);
    child.once("error", onChildError); child.once("exit", onChildExit); child.once("close", onChildClose);
    if (supervised) child.on("message", onSupervisorMessage);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    if (!stopping) deadline = setTimeout(() => stop(new Error(`Worker Beads route resolution timed out after ${timeoutMs}ms.`)), timeoutMs);
  });
  let value: { prefix?: unknown; path?: unknown; database_path?: unknown };
  try { value = JSON.parse(output) as typeof value; }
  catch { throw new Error("Managed workers require a valid central personal Beads route response."); }
  return validateWorkerBeadsRoute({ prefix: value.prefix, path: value.path, databasePath: value.database_path });
}
export function validateWorkerBeadsRoute(value: { prefix?: unknown; path?: unknown; databasePath?: unknown }): WorkerBeadsRoute {
  if (value.prefix !== "personal" || typeof value.path !== "string" || typeof value.databasePath !== "string") throw new Error("Managed workers require the central personal Beads route.");
  const resolvedPath = path.resolve(value.path); const ambientPath = process.env.BEADS_DIR?.trim();
  if (!ambientPath || path.resolve(ambientPath) !== resolvedPath) throw new Error(`Managed workers require ambient BEADS_DIR to match the central route ${resolvedPath}.`);
  return { prefix: "personal", path: resolvedPath, databasePath: path.resolve(value.databasePath) };
}
export { resolveExecutable };
export function resolveWorkerHostScript(): string { return resolvePackageScript("worker-host.mjs"); }
export function resolveSandboxShimScript(): string { return resolvePackageScript("worker-sbx-rpc.mjs"); }
function resolveWorkerRouteSupervisorScript(): string { return resolvePackageScript("worker-route-supervisor.mjs"); }
function resolvePackageScript(name: string): string { let current = path.dirname(fileURLToPath(import.meta.url)); while (true) { const candidate = path.join(current, "scripts", name); if (existsSync(candidate)) return candidate; const parent = path.dirname(current); if (parent === current) throw new Error(`Worker script ${name} is missing above ${fileURLToPath(import.meta.url)}.`); current = parent; } }
function parseModelSelection(value: string): { provider: string; model: string; thinkingLevel: any } { const slash = value.indexOf("/"); const colon = value.lastIndexOf(":"); if (slash < 1 || colon <= slash + 1) throw new Error(`Invalid persisted model selection: ${value}.`); return { provider: value.slice(0, slash), model: value.slice(slash + 1, colon), thinkingLevel: value.slice(colon + 1) }; }

import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import { types as utilTypes } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { hasAttestedManagedWorkerAcpExtension } from "../_shared/acp-delegate-provenance.js";
import { MANAGED_PERSONAL_AGY_ENV, hasAttestedManagedPersonalAgyAdapter } from "../_shared/agy-personal-contract.js";
type WorkerRoute = { provider: string; model: string; thinkingLevel: string };

export const CODEX_CACHE_LINEAGE_API = "openai-codex-responses";
export const CODEX_CACHE_LINEAGE_PROVIDER = "openai-codex";
const CODEX_CACHE_LINEAGE_BASE_URL = "https://chatgpt.com/backend-api";
export const WORKER_CACHE_LINEAGE_MAX_BYTES = 8 * 1024 * 1024;
export const WORKER_CACHE_LINEAGE_MAX_AGE_MS = 5 * 60 * 1000;
export const WORKER_CACHE_LINEAGE_MAX_INSTRUCTIONS_BYTES = 1024 * 1024;

export const MANAGED_WORKER_TOOL_NAMES = [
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
] as const;

export const MANAGED_WORKER_ACP_TOOL_NAME = "acp_delegate" as const;

export function managedWorkerToolNames(
  extensionPaths: readonly string[] = workerRuntimeExtensionPaths(),
  personalAgySelected = process.env[MANAGED_PERSONAL_AGY_ENV] !== undefined
): string[] {
  // The personal agy adapter is inert without the host's exact run selection, so it authorizes the tool only then.
  const acpEnabled = hasAttestedManagedWorkerAcpExtension(extensionPaths) || (personalAgySelected && hasAttestedManagedPersonalAgyAdapter(extensionPaths));
  return acpEnabled
    ? [MANAGED_WORKER_TOOL_NAMES[0], MANAGED_WORKER_TOOL_NAMES[1], MANAGED_WORKER_ACP_TOOL_NAME, ...MANAGED_WORKER_TOOL_NAMES.slice(2)]
    : [...MANAGED_WORKER_TOOL_NAMES];
}
const CAPTURE_HOLDER_KEY = Symbol.for("@akoumjian/pi-tools/worker-cache-lineage-capture");
const CAPTURE_HOLDER_VERSION = 3;
const ADOPTION_VERSION = 4;
const LEGACY_ADOPTION_VERSION = 3;
const LINEAGE_SUMMARY_VERSION = 1;
const RETIREMENT_VERSION = 1;
const CAPTURE_HOLDER_MAX_SESSIONS = 4;
const CACHE_LINEAGE_FATAL_ERROR_PREFIX = "Managed-worker Codex cache lineage failed closed: ";
const WORKER_INSTRUCTIONS_DRIFT_REASON = "Managed-worker system instructions drifted after Codex lineage adoption.";

type JsonObject = Record<string, unknown>;

type ParentCaptureData = {
  version: 1;
  api: typeof CODEX_CACHE_LINEAGE_API;
  provider: typeof CODEX_CACHE_LINEAGE_PROVIDER;
  model: string;
  baseUrl: string;
  thinkingLevel: string;
  parentSessionFileSha256: string;
  parentSessionIdSha256: string;
  capturedAt: string;
  payload: JsonObject;
  payloadSha256: string;
  cacheAffinitySessionId: string;
};

export type ParentCacheLineageCapture = {
  data: ParentCaptureData;
  integritySha256: string;
};

export type WorkerCacheLineageRecord =
  | {
      version: 1;
      mode: "fresh";
      reason: string;
      hostGeneration?: string;
    }
  | {
      version: 1;
      mode: "eligible";
      provider: typeof CODEX_CACHE_LINEAGE_PROVIDER;
      model: string;
      thinkingLevel: string;
      snapshotFile: string;
      snapshotSha256: string;
      marker: string;
      adoptionFile: string;
      fallbackFile: string;
      retirementFile: string;
      summaryFile: string;
      runtimeFingerprint?: string;
      hostGeneration?: string;
    };

type PendingParentHeaders = {
  provider: typeof CODEX_CACHE_LINEAGE_PROVIDER;
  api: typeof CODEX_CACHE_LINEAGE_API;
  model: string;
  baseUrl: string;
  thinkingLevel: string;
  parentSessionFileSha256: string;
  parentSessionIdSha256: string;
  candidateCacheAffinitySessionId: string;
  observedCacheAffinitySessionId?: string;
  capturedAt: string;
};
type CaptureFailure = { generation: number; reason: string };
type CaptureHolder = {
  version: typeof CAPTURE_HOLDER_VERSION;
  generation: number;
  pendingHeadersBySessionFile: Map<string, PendingParentHeaders>;
  latestBySessionFile: Map<string, ParentCacheLineageCapture & { generation: number }>;
  latestFailureBySessionFile: Map<string, CaptureFailure>;
};

export type WorkerCacheLineageSummary = {
  mode: "eligible" | "adopted" | "fresh" | "retired" | "failed" | "unavailable";
  reason?: string;
};

export type WorkerCacheLineageRuntimeStatus = WorkerCacheLineageSummary;

type PersistedLineageSummary = {
  version: typeof LINEAGE_SUMMARY_VERSION;
  markerSha256: string;
  snapshotSha256: string;
  mode: "eligible" | "adopted" | "fresh" | "retired" | "failed";
  reason?: string;
};

function captureHolder(): CaptureHolder {
  const existing = Reflect.get(globalThis, CAPTURE_HOLDER_KEY) as Partial<CaptureHolder> | undefined;
  if (
    existing !== undefined &&
    existing !== null &&
    typeof existing === "object" &&
    existing.version === CAPTURE_HOLDER_VERSION &&
    typeof existing.generation === "number" &&
    existing.pendingHeadersBySessionFile instanceof Map &&
    existing.latestBySessionFile instanceof Map &&
    existing.latestFailureBySessionFile instanceof Map
  ) return existing as CaptureHolder;
  const created: CaptureHolder = {
    version: CAPTURE_HOLDER_VERSION,
    generation: 0,
    pendingHeadersBySessionFile: new Map(),
    latestBySessionFile: new Map(),
    latestFailureBySessionFile: new Map()
  };
  Reflect.set(globalThis, CAPTURE_HOLDER_KEY, created);
  return created;
}

export function registerParentCacheLineageCapture(
  api: ExtensionAPI,
  stateRoot: string,
  now: () => Date = () => new Date()
): void {
  const holder = captureHolder();
  const generation = ++holder.generation;
  holder.pendingHeadersBySessionFile.clear();
  holder.latestBySessionFile.clear();
  holder.latestFailureBySessionFile.clear();
  // Version 1 wrote one parent artifact per session. Snapshots are self-contained,
  // so these legacy request-time files are unreferenced and safe to prune.
  rmSync(path.join(path.resolve(stateRoot), ".cache-lineage"), { recursive: true, force: true });

  // Pi applies ModelRuntime.transformHeaders before the Codex adapter calls
  // onPayload. Record only small route/header metadata here; pair it with the
  // subsequently emitted payload in before_provider_request.
  api.on("before_provider_headers", (event, context) => {
    if (holder.generation !== generation || process.env.PI_WORKER_ID) return;
    const sessionFile = context.sessionManager.getSessionFile();
    const model = context.model;
    if (!sessionFile) return;
    const resolvedSessionFile = canonicalLineagePath(sessionFile);
    holder.pendingHeadersBySessionFile.delete(resolvedSessionFile);
    holder.latestBySessionFile.delete(resolvedSessionFile);
    if (
      !model ||
      model.provider !== CODEX_CACHE_LINEAGE_PROVIDER ||
      model.api !== CODEX_CACHE_LINEAGE_API
    ) {
      setCaptureFailure(holder, resolvedSessionFile, generation, "The latest parent provider request is not eligible Codex Responses traffic.");
      return;
    }
    const baseUrl = normalizeCodexBaseUrl(model.baseUrl);
    if (baseUrl !== CODEX_CACHE_LINEAGE_BASE_URL) {
      setCaptureFailure(holder, resolvedSessionFile, generation, "The latest parent Codex request uses a noncanonical base URL.");
      return;
    }
    const candidateCacheAffinitySessionId = clampCodexSessionId(context.sessionManager.getSessionId());
    setCaptureFailure(holder, resolvedSessionFile, generation, "Parent Codex headers were observed, but no matching request payload completed capture.");
    setBoundedCaptureEntry(holder.pendingHeadersBySessionFile, resolvedSessionFile, {
      provider: CODEX_CACHE_LINEAGE_PROVIDER,
      api: CODEX_CACHE_LINEAGE_API,
      model: model.id,
      baseUrl,
      thinkingLevel: String(context.thinkingLevel),
      parentSessionFileSha256: sha256(resolvedSessionFile),
      parentSessionIdSha256: sha256(context.sessionManager.getSessionId()),
      candidateCacheAffinitySessionId,
      observedCacheAffinitySessionId: boundedCodexSessionHeader(event.headers),
      capturedAt: now().toISOString()
    });
  });

  api.on("before_provider_request", (event, context) => {
    if (holder.generation !== generation || process.env.PI_WORKER_ID) return;
    const sessionFile = context.sessionManager.getSessionFile();
    const model = context.model;
    if (!sessionFile) return;
    const resolvedSessionFile = canonicalLineagePath(sessionFile);
    const pending = holder.pendingHeadersBySessionFile.get(resolvedSessionFile);
    holder.pendingHeadersBySessionFile.delete(resolvedSessionFile);
    if (!pending && holder.latestFailureBySessionFile.get(resolvedSessionFile)?.generation === generation) return;
    if (!model) {
      setCaptureFailure(holder, resolvedSessionFile, generation, "The parent provider request did not expose a JSON Codex payload.");
      return;
    }
    if (
      !pending ||
      pending.provider !== model.provider ||
      pending.api !== model.api ||
      pending.model !== model.id ||
      pending.baseUrl !== normalizeCodexBaseUrl(model.baseUrl) ||
      pending.thinkingLevel !== String(context.thinkingLevel)
    ) {
      setCaptureFailure(holder, resolvedSessionFile, generation, pending
        ? "Parent Codex header and payload metadata did not match."
        : "Parent Codex payload arrived without matching header capture.");
      return;
    }
    const canonicalPayload = canonicalizeBoundedJsonObject(event.payload, WORKER_CACHE_LINEAGE_MAX_BYTES);
    if (!canonicalPayload) {
      setCaptureFailure(holder, resolvedSessionFile, generation, "Parent Codex request payload is not bounded JSON within the snapshot limit.");
      return;
    }
    const cacheAffinitySessionId = pending.observedCacheAffinitySessionId ?? (
      canonicalPayload.value.prompt_cache_key === pending.candidateCacheAffinitySessionId
        ? pending.candidateCacheAffinitySessionId
        : undefined
    );
    if (!cacheAffinitySessionId) {
      setCaptureFailure(holder, resolvedSessionFile, generation, "Parent Codex request did not expose a provable cache-affinity session ID.");
      return;
    }
    const data: ParentCaptureData = {
      version: 1,
      api: CODEX_CACHE_LINEAGE_API,
      provider: CODEX_CACHE_LINEAGE_PROVIDER,
      model: pending.model,
      baseUrl: pending.baseUrl,
      thinkingLevel: pending.thinkingLevel,
      parentSessionFileSha256: pending.parentSessionFileSha256,
      parentSessionIdSha256: pending.parentSessionIdSha256,
      capturedAt: pending.capturedAt,
      payload: canonicalPayload.value,
      payloadSha256: sha256(canonicalPayload.json),
      cacheAffinitySessionId
    };
    setBoundedCaptureEntry(holder.latestBySessionFile, resolvedSessionFile, {
      data,
      integritySha256: "",
      generation
    });
    holder.latestFailureBySessionFile.delete(resolvedSessionFile);
  });
}
export function prepareWorkerCacheLineage(input: {
  stateRoot: string;
  workerStateDir: string;
  parentSessionFile: string;
  parentSessionId: string;
  route: WorkerRoute;
  marker?: string;
  now?: Date;
}): WorkerCacheLineageRecord {
  const unsupportedReason = cacheLineageRouteReason(input.route);
  if (unsupportedReason) return freshLineage(unsupportedReason);
  const resolvedParentSessionFile = canonicalLineagePath(input.parentSessionFile);
  const holder = captureHolder();
  const heldCapture = holder.latestBySessionFile.get(resolvedParentSessionFile);
  if (!heldCapture || heldCapture.generation !== holder.generation) {
    const failure = holder.latestFailureBySessionFile.get(resolvedParentSessionFile);
    return freshLineage(failure?.generation === holder.generation
      ? failure.reason
      : "No validated parent Codex request capture is available.");
  }
  const now = input.now ?? new Date();
  const ageMs = now.getTime() - Date.parse(heldCapture.data.capturedAt);
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > WORKER_CACHE_LINEAGE_MAX_AGE_MS) {
    return freshLineage("Parent Codex request capture is stale.");
  }
  if (
    heldCapture.data.parentSessionFileSha256 !== sha256(resolvedParentSessionFile) ||
    heldCapture.data.parentSessionIdSha256 !== sha256(input.parentSessionId)
  ) {
    return freshLineage("Parent Codex request capture is bound to another parent session.");
  }
  if (
    heldCapture.data.provider !== input.route.provider ||
    heldCapture.data.model !== input.route.model ||
    heldCapture.data.thinkingLevel !== input.route.thinkingLevel
  ) {
    return freshLineage("Parent Codex request capture route does not exactly match the worker route.");
  }
  if (heldCapture.data.baseUrl !== CODEX_CACHE_LINEAGE_BASE_URL) {
    return freshLineage("The latest parent Codex request uses a noncanonical base URL.");
  }
  if (!jsonValueFitsBound(heldCapture.data.payload, WORKER_CACHE_LINEAGE_MAX_BYTES)) {
    return freshLineage("The latest parent Codex request is no longer bounded JSON within the snapshot limit.");
  }
  const payloadJson = tryStringifyBounded(heldCapture.data.payload);
  if (payloadJson === undefined) return freshLineage("The latest parent Codex request exceeds the bounded snapshot limit.");
  const payload: unknown = JSON.parse(payloadJson);
  if (!isJsonObject(payload)) return freshLineage("The latest parent Codex request is not a JSON object.");
  const data: ParentCaptureData = { ...heldCapture.data, payload, payloadSha256: sha256(payloadJson) };
  const dataJson = tryStringifyBounded(data);
  if (dataJson === undefined) return freshLineage("Parent Codex request snapshot exceeds the bounded size limit.");
  const capture: ParentCacheLineageCapture = { data, integritySha256: sha256(dataJson) };
  const snapshotJson = tryStringifyBounded(capture);
  if (snapshotJson === undefined || Buffer.byteLength(`${snapshotJson}\n`, "utf8") > WORKER_CACHE_LINEAGE_MAX_BYTES) {
    return freshLineage("Parent Codex request snapshot exceeds the bounded size limit.");
  }
  mkdirSync(input.workerStateDir, { recursive: true, mode: 0o700 });
  const snapshotFile = path.join(input.workerStateDir, "cache-lineage.json");
  writePrivateText(snapshotFile, `${snapshotJson}\n`);
  const marker = normalizeMarker(input.marker ?? randomUUID());
  const record: Extract<WorkerCacheLineageRecord, { mode: "eligible" }> = {
    version: 1,
    mode: "eligible",
    provider: CODEX_CACHE_LINEAGE_PROVIDER,
    model: input.route.model,
    thinkingLevel: input.route.thinkingLevel,
    snapshotFile,
    snapshotSha256: sha256(`${snapshotJson}\n`),
    marker,
    adoptionFile: path.join(input.workerStateDir, "cache-lineage-adopted.json"),
    fallbackFile: path.join(input.workerStateDir, "cache-lineage-fallback.json"),
    retirementFile: path.join(input.workerStateDir, "cache-lineage-retired.json"),
    summaryFile: path.join(input.workerStateDir, "cache-lineage-summary.json")
  };
  writeLineageSummary(record, "eligible");
  return record;
}
export function continueWorkerCacheLineage(record: WorkerCacheLineageRecord, workerStateDir: string, hostGeneration: string): WorkerCacheLineageRecord | undefined {
  if (!/^run_[A-Za-z0-9_-]+$/.test(hostGeneration)) throw new Error("Retained cache-lineage continuation requires an exact fresh host generation.");
  if (record.mode === "fresh") return undefined;
  if (!validateWorkerCacheLineageRecord(record)) throw new Error("Retained cache-lineage metadata is corrupt or unsupported.");
  let status: WorkerCacheLineageSummary; try { status = readLineageSummary(record); } catch (error) { throw new Error(`Retained cache-lineage summary is missing or corrupt: ${error instanceof Error ? error.message : String(error)}`); }
  let snapshot: string; try { snapshot = readNoFollowBounded(record.snapshotFile, WORKER_CACHE_LINEAGE_MAX_BYTES); } catch (error) { throw new Error(`Retained cache-lineage snapshot is missing or unreadable: ${error instanceof Error ? error.message : String(error)}`); }
  if (sha256(snapshot) !== record.snapshotSha256) throw new Error("Retained cache-lineage snapshot integrity mismatch.");
  const capture = parseParentCapture(snapshot);
  const decision = readContinuationDecision(record, status, capture);
  if (decision.mode === "fresh") return undefined;
  mkdirSync(workerStateDir, { recursive: true, mode: 0o700 });
  const clone: Extract<WorkerCacheLineageRecord, { mode: "eligible" }> = { ...record, hostGeneration, snapshotFile: path.join(workerStateDir, "cache-lineage.json"), adoptionFile: path.join(workerStateDir, "cache-lineage-adopted.json"), fallbackFile: path.join(workerStateDir, "cache-lineage-fallback.json"), retirementFile: path.join(workerStateDir, "cache-lineage-retired.json"), summaryFile: path.join(workerStateDir, "cache-lineage-summary.json") };
  writePrivateText(clone.snapshotFile, snapshot);
  if (decision.mode === "adopted") writePrivateText(clone.adoptionFile, decision.adoption);
  writeLineageSummary(clone, decision.mode);
  return clone;
}

function readContinuationDecision(
  record: Extract<WorkerCacheLineageRecord, { mode: "eligible" }>,
  status: WorkerCacheLineageSummary,
  capture: ParentCacheLineageCapture
): { mode: "eligible" } | { mode: "adopted"; adoption: string } | { mode: "fresh" } {
  const hasAdoption = existsSync(record.adoptionFile);
  const hasFallback = existsSync(record.fallbackFile);
  const hasRetirement = existsSync(record.retirementFile);
  if (hasRetirement || hasAdoption && hasFallback) {
    throw new Error("Retained cache-lineage decisions conflict or cannot authorize continuation.");
  }
  if (hasFallback) {
    let reason: string;
    try { reason = readFallback(record.fallbackFile, record, capture); }
    catch (error) { throw new Error(`Retained cache-lineage fallback evidence is missing or corrupt: ${error instanceof Error ? error.message : String(error)}`); }
    if (status.mode !== "fresh" || status.reason !== reason) {
      throw new Error("Retained cache-lineage fresh summary does not match its fallback evidence.");
    }
    return { mode: "fresh" };
  }
  const recoverablePreDispatchDrift = status.mode === "failed" && status.reason === WORKER_INSTRUCTIONS_DRIFT_REASON;
  if (hasAdoption) {
    if (status.mode !== "adopted" && !recoverablePreDispatchDrift) {
      throw new Error(`Retained cache-lineage summary mode ${status.mode} does not match its adoption evidence.`);
    }
    let adoption: string;
    try { readAdoption(record.adoptionFile, record, capture); adoption = readNoFollowBounded(record.adoptionFile, WORKER_CACHE_LINEAGE_MAX_BYTES); }
    catch (error) { throw new Error(`Retained cache-lineage adoption evidence is missing or corrupt: ${error instanceof Error ? error.message : String(error)}`); }
    return { mode: "adopted", adoption };
  }
  if (status.mode === "adopted" || recoverablePreDispatchDrift) {
    throw new Error("Retained cache-lineage adoption evidence is missing or corrupt.");
  }
  if (status.mode !== "eligible") throw new Error(`Retained cache-lineage summary mode ${status.mode} cannot authorize continuation.`);
  return { mode: "eligible" };
}

export function validateWorkerCacheLineageRecord(value: unknown): value is WorkerCacheLineageRecord {
  if (!isJsonObject(value) || value.version !== 1) return false;
  if (value.mode === "fresh") {
    return typeof value.reason === "string" && value.reason.length > 0 && Buffer.byteLength(value.reason, "utf8") <= 512 && (value.hostGeneration === undefined || typeof value.hostGeneration === "string" && /^run_[A-Za-z0-9_-]+$/.test(value.hostGeneration));
  }
  return value.mode === "eligible" &&
    value.provider === CODEX_CACHE_LINEAGE_PROVIDER &&
    typeof value.model === "string" && value.model.length > 0 && value.model.length <= 256 &&
    typeof value.thinkingLevel === "string" && value.thinkingLevel.length > 0 && value.thinkingLevel.length <= 32 &&
    typeof value.snapshotFile === "string" && path.isAbsolute(value.snapshotFile) && path.basename(value.snapshotFile) === "cache-lineage.json" &&
    typeof value.snapshotSha256 === "string" && /^[0-9a-f]{64}$/.test(value.snapshotSha256) &&
    typeof value.marker === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(value.marker) &&
    typeof value.adoptionFile === "string" && path.isAbsolute(value.adoptionFile) && path.basename(value.adoptionFile) === "cache-lineage-adopted.json" &&
    typeof value.fallbackFile === "string" && path.isAbsolute(value.fallbackFile) && path.basename(value.fallbackFile) === "cache-lineage-fallback.json" &&
    typeof value.retirementFile === "string" && path.isAbsolute(value.retirementFile) && path.basename(value.retirementFile) === "cache-lineage-retired.json" &&
    typeof value.summaryFile === "string" && path.isAbsolute(value.summaryFile) && path.basename(value.summaryFile) === "cache-lineage-summary.json" &&
    (value.runtimeFingerprint === undefined || typeof value.runtimeFingerprint === "string" && /^[0-9a-f]{64}$/.test(value.runtimeFingerprint)) &&
    (value.hostGeneration === undefined || typeof value.hostGeneration === "string" && /^run_[A-Za-z0-9_-]+$/.test(value.hostGeneration)) &&
    path.dirname(value.snapshotFile) === path.dirname(value.adoptionFile) &&
    path.dirname(value.snapshotFile) === path.dirname(value.fallbackFile) &&
    path.dirname(value.snapshotFile) === path.dirname(value.retirementFile) &&
    path.dirname(value.snapshotFile) === path.dirname(value.summaryFile);
}

export function summarizeWorkerCacheLineage(
  record: WorkerCacheLineageRecord | undefined
): WorkerCacheLineageSummary | undefined {
  if (!record) return undefined;
  if (record.mode === "fresh") return { mode: "fresh", reason: record.reason };
  try {
    return readLineageSummary(record);
  } catch {
    return { mode: "unavailable", reason: "Cache-lineage summary is unavailable or invalid." };
  }
}
export type WorkerCacheLineageRuntime = {
  transformPayload(payload: unknown, context: ExtensionContext): unknown;
  transformHeaders(headers: Record<string, string | null | undefined>, context: ExtensionContext): void;
  observeProviderResponse(status: number): void;
  observeAssistantMessage(message: unknown, context: ExtensionContext): void;
  retireAfterCompaction(reason: "manual" | "threshold" | "overflow"): void;
  guardTool(toolName: string): { block: true; reason: string; terminate: true } | undefined;
  status(): WorkerCacheLineageRuntimeStatus;
  restoreNetwork(): void;
};

export function registerWorkerCacheLineageRuntimeHooks(api: ExtensionAPI, cacheLineage: WorkerCacheLineageRuntime): void {
  api.on("before_provider_request", (event, context) => cacheLineage.transformPayload(event.payload, context));
  api.on("before_provider_headers", (event, context) => cacheLineage.transformHeaders(event.headers, context));
  api.on("after_provider_response", (event) => cacheLineage.observeProviderResponse(event.status));
  api.on("message_end", (event, context) => cacheLineage.observeAssistantMessage(event.message, context));
  api.on("session_compact", (event) => cacheLineage.retireAfterCompaction(event.reason));
  api.on("tool_call", (event) => cacheLineage.guardTool(event.toolName));
  api.on("session_shutdown", () => cacheLineage.restoreNetwork());
}

export function createWorkerCacheLineageRuntime(record: WorkerCacheLineageRecord | undefined): WorkerCacheLineageRuntime {
  const allowedToolNames = managedWorkerToolNames();
  const allowedToolNameSet = new Set(allowedToolNames);
  const guardTool = (toolName: string) => guardManagedWorkerTool(toolName, allowedToolNameSet);
  if (!record || record.mode === "fresh") {
    return {
      transformPayload: (payload) => payload,
      transformHeaders: () => {},
      observeProviderResponse: () => {},
      observeAssistantMessage: () => {},
      retireAfterCompaction: () => {},
      guardTool,
      status: () => ({ mode: "fresh", reason: record?.reason ?? "Cache lineage was not configured." }),
      restoreNetwork: () => {}
    };
  }

  const controller = new EligibleRuntimeController(record, allowedToolNames);
  controller.installNetworkGuards();
  return {
    transformPayload: (payload, context) => controller.transformPayload(payload, context),
    transformHeaders: (headers, context) => controller.transformHeaders(headers, context),
    observeProviderResponse: (status) => controller.observeProviderResponse(status),
    observeAssistantMessage: (message, context) => controller.observeAssistantMessage(message, context),
    retireAfterCompaction: (reason) => controller.retireAfterCompaction(reason),
    guardTool,
    status: () => controller.status(),
    restoreNetwork: () => controller.restoreNetwork()
  };
}

type AdoptionState = {
  workerToolsSha256: string;
  workerInstructionsSha256: string;
  forkBoundarySha256: string;
  forkBoundary?: JsonObject[];
  initialAssignmentSha256: string;
  preAssignmentItemsSha256: string;
  assignmentInputIndex: number;
};

type RetirementState = {
  reason: string;
  firstFreshRequestPending: boolean;
};

class EligibleRuntimeController {
  private readonly capture: ParentCacheLineageCapture;
  private readonly managedToolNameSet: Set<string>;
  private adoption: AdoptionState | undefined;
  private pendingAdoption: AdoptionState | undefined;
  private disabledReason: string | undefined;
  private retired: RetirementState | undefined;
  private retiredFreshRequestInFlight = false;
  private fatalReason: string | undefined;
  private networkArmed = false;
  private transportPayload: JsonObject | undefined;
  private originalFetch: typeof globalThis.fetch | undefined;
  private originalWebSocket: typeof globalThis.WebSocket | undefined;
  private readonly inheritedWebSockets = new Set<WebSocket>();

  constructor(
    private readonly record: Extract<WorkerCacheLineageRecord, { mode: "eligible" }>,
    private readonly managedToolNames: readonly string[]
  ) {
    this.managedToolNameSet = new Set(managedToolNames);
    this.capture = readWorkerSnapshot(record);
    const hasAdoption = existsSync(record.adoptionFile);
    const hasFallback = existsSync(record.fallbackFile);
    const hasRetirement = existsSync(record.retirementFile);
    if (!hasRetirement && hasAdoption && hasFallback) {
      throw new Error("Worker cache-lineage has conflicting persisted decisions.");
    }
    if (hasRetirement) {
      this.retired = readRetirement(record.retirementFile, record, this.capture);
      writeLineageSummary(record, "retired", this.retired.reason);
    } else if (hasAdoption) {
      this.adoption = readAdoption(record.adoptionFile, record, this.capture);
      writeLineageSummary(record, "adopted");
    } else if (hasFallback) {
      this.disabledReason = readFallback(record.fallbackFile, record, this.capture);
      writeLineageSummary(record, "fresh", this.disabledReason);
    }
  }

  transformPayload(payload: unknown, context: ExtensionContext): unknown {
    if (this.fatalReason) throw new Error(`${CACHE_LINEAGE_FATAL_ERROR_PREFIX}${this.fatalReason}`);
    if (this.retired) return this.transformRetiredPayload(payload);
    if (this.disabledReason) {
      this.transportPayload = undefined;
      return payload;
    }
    try {
      if (!this.adoption && this.pendingAdoption) {
        this.persistFallback("Initial Codex lineage request did not receive trusted provider acceptance.");
        return payload;
      }
      const transformed = this.transformPayloadOrThrow(payload, context, this.adoption);
      if (!this.adoption) this.pendingAdoption = transformed.adoption;
      this.transportPayload = transformed.payload;
      this.networkArmed = true;
      return transformed.payload;
    } catch (error) {
      const reason = boundedReason(error);
      if (!this.adoption) {
        try {
          this.persistFallback(reason);
          return payload;
        } catch (persistenceError) {
          this.setFatal(`Unable to persist pre-adoption fallback: ${boundedReason(persistenceError)}`);
        }
      }
      this.setFatal(reason);
    }
  }

  transformHeaders(headers: Record<string, string | null | undefined>, context: ExtensionContext): void {
    if (this.fatalReason) throw new Error(`${CACHE_LINEAGE_FATAL_ERROR_PREFIX}${this.fatalReason}`);
    if (this.retired || this.disabledReason) {
      deleteHeader(headers, "session-id");
      this.networkArmed = false;
      this.transportPayload = undefined;
      return;
    }
    const drift = routeDriftReason(context, this.record, this.capture.data.baseUrl);
    if (drift) {
      if (this.adoption) {
        this.setFatal(drift);
      } else {
        try {
          this.persistFallback(drift);
        } catch (error) {
          this.setFatal(`Unable to persist pre-adoption fallback: ${boundedReason(error)}`);
        }
      }
      deleteHeader(headers, "session-id");
      return;
    }
    if (!this.adoption) return;
    setHeader(headers, "session-id", this.capture.data.cacheAffinitySessionId);
    // x-client-request-id intentionally remains the child's independent request identity.
    this.networkArmed = true;
  }

  observeProviderResponse(status: number): void {
    if (this.fatalReason) throw new Error(`${CACHE_LINEAGE_FATAL_ERROR_PREFIX}${this.fatalReason}`);
    if (!Number.isInteger(status) || this.retired) return;
    if (!this.pendingAdoption) {
      if (this.adoption && status >= 200 && status < 300) this.networkArmed = false;
      return;
    }
    if (status >= 200 && status < 300) return;
    try {
      this.persistFallback(`Initial Codex lineage request was rejected with HTTP status ${status}.`);
    } catch (error) {
      this.setFatal(`Unable to persist provider-observed lineage decision: ${boundedReason(error)}`);
    }
  }

  observeAssistantMessage(message: unknown, context: ExtensionContext): void {
    if (this.fatalReason) throw new Error(`${CACHE_LINEAGE_FATAL_ERROR_PREFIX}${this.fatalReason}`);
    if (!isJsonObject(message)) return;
    if (
      this.retired &&
      this.retiredFreshRequestInFlight &&
      message.role === "assistant" &&
      message.provider === this.record.provider &&
      message.model === this.record.model &&
      message.api === CODEX_CACHE_LINEAGE_API &&
      typeof message.stopReason === "string" &&
      message.stopReason !== "error" &&
      message.stopReason !== "aborted"
    ) {
      this.consumeRetiredFreshRequest();
      return;
    }
    if (!this.pendingAdoption) {
      if (
        this.adoption &&
        message.role === "assistant" &&
        message.provider === this.record.provider &&
        message.model === this.record.model &&
        message.api === CODEX_CACHE_LINEAGE_API
      ) this.networkArmed = false;
      return;
    }
    try {
      const drift = routeDriftReason(context, this.record, this.capture.data.baseUrl);
      if (drift) {
        this.persistFallback(drift);
        return;
      }
      if (
        message.role !== "assistant" ||
        message.provider !== this.record.provider ||
        message.model !== this.record.model ||
        message.api !== CODEX_CACHE_LINEAGE_API
      ) return;
      if (typeof message.stopReason !== "string") return;
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        this.persistFallback("Initial Codex lineage request was not accepted by the provider.");
        return;
      }
      this.commitPendingAdoption();
    } catch (error) {
      this.setFatal(`Unable to persist provider-observed lineage decision: ${boundedReason(error)}`);
    }
  }

  retireAfterCompaction(reason: "manual" | "threshold" | "overflow"): void {
    if (this.fatalReason) throw new Error(`${CACHE_LINEAGE_FATAL_ERROR_PREFIX}${this.fatalReason}`);
    if (this.retired || !this.adoption) return;
    const bounded = `Cache lineage retired after trusted Pi ${reason} compaction.`;
    const retirement = { reason: bounded, firstFreshRequestPending: true };
    try {
      writeRetirement(this.record.retirementFile, this.record, this.capture, retirement);
    } catch (error) {
      this.setFatal(`Unable to persist trusted compaction retirement: ${boundedReason(error)}`);
    }
    this.retired = retirement;
    this.adoption = undefined;
    this.pendingAdoption = undefined;
    this.disabledReason = undefined;
    this.fatalReason = undefined;
    this.networkArmed = false;
    this.transportPayload = undefined;
    this.closeInheritedWebSockets();
    writeLineageSummary(this.record, "retired", bounded);
  }

  status(): WorkerCacheLineageRuntimeStatus {
    if (this.fatalReason) return { mode: "failed", reason: this.fatalReason };
    if (this.retired) return { mode: "retired", reason: this.retired.reason };
    if (this.disabledReason) return { mode: "fresh", reason: this.disabledReason };
    return { mode: this.adoption ? "adopted" : "eligible" };
  }

  installNetworkGuards(): void {
    if (typeof globalThis.fetch === "function") {
      this.originalFetch = globalThis.fetch;
      const controller = this;
      globalThis.fetch = (async function lineageFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
        if (!controller.networkArmed || !isCodexHttpTarget(input)) {
          return controller.originalFetch!.call(globalThis, input, init);
        }
        controller.assertNetworkAllowed();
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        headers.set("session-id", controller.capture.data.cacheAffinitySessionId);
        return controller.originalFetch!.call(globalThis, input, { ...init, headers });
      }) as typeof globalThis.fetch;
    }
    if (typeof globalThis.WebSocket === "function") {
      this.originalWebSocket = globalThis.WebSocket;
      const Original = this.originalWebSocket;
      const controller = this;
      globalThis.WebSocket = new Proxy(Original, {
        construct(target, args, newTarget) {
          const [url, protocolsOrOptions, callerOptions] = args as [
            string | URL,
            string | string[] | Record<string, unknown> | undefined,
            Record<string, unknown> | undefined
          ];
          if (!controller.networkArmed || !isCodexWebSocketTarget(url)) return Reflect.construct(target, args, newTarget);
          controller.assertNetworkAllowed();
          if (typeof protocolsOrOptions === "string" || Array.isArray(protocolsOrOptions)) {
            const options = isJsonObject(callerOptions) ? { ...callerOptions } : {};
            const headers = new Headers(isJsonObject(options.headers) ? options.headers as Record<string, string> : undefined);
            headers.set("session-id", controller.capture.data.cacheAffinitySessionId);
            options.headers = Object.fromEntries(headers.entries());
            const socket = Reflect.construct(target, [url, protocolsOrOptions, options], newTarget) as WebSocket;
            return controller.guardWebSocketSend(socket);
          }
          const options = isJsonObject(protocolsOrOptions) ? { ...protocolsOrOptions } : {};
          const headers = new Headers(isJsonObject(options.headers) ? options.headers as Record<string, string> : undefined);
          headers.set("session-id", controller.capture.data.cacheAffinitySessionId);
          options.headers = Object.fromEntries(headers.entries());
          const socket = Reflect.construct(target, [url, options], newTarget) as WebSocket;
          return controller.guardWebSocketSend(socket);
        }
      }) as typeof globalThis.WebSocket;
    }
  }

  restoreNetwork(): void {
    this.closeInheritedWebSockets();
    if (this.originalFetch) globalThis.fetch = this.originalFetch;
    if (this.originalWebSocket) globalThis.WebSocket = this.originalWebSocket;
  }

  private guardWebSocketSend(socket: WebSocket): WebSocket {
    this.inheritedWebSockets.add(socket);
    if (typeof socket.addEventListener === "function") {
      socket.addEventListener("close", () => this.inheritedWebSockets.delete(socket), { once: true });
    }
    const originalSend = socket.send.bind(socket);
    socket.send = ((data: Parameters<WebSocket["send"]>[0]) => {
      if (!this.networkArmed) return originalSend(data);
      this.assertNetworkAllowed();
      if (!this.transportPayload || typeof data !== "string") {
        throw new Error("Managed-worker Codex WebSocket request cannot prove its full replay payload.");
      }
      let envelope: unknown;
      try {
        envelope = JSON.parse(data);
      } catch {
        throw new Error("Managed-worker Codex WebSocket request is not valid JSON.");
      }
      if (!isJsonObject(envelope) || envelope.type !== "response.create") {
        throw new Error("Managed-worker Codex WebSocket request is not a response.create frame.");
      }
      return originalSend(JSON.stringify({ ...this.transportPayload, type: "response.create" }));
    }) as WebSocket["send"];
    return socket;
  }

  private closeInheritedWebSockets(): void {
    for (const socket of this.inheritedWebSockets) {
      try { socket.close(1000, "cache_lineage_reset"); } catch {}
    }
    this.inheritedWebSockets.clear();
  }

  private transformPayloadOrThrow(
    payload: unknown,
    context: ExtensionContext,
    adoption: AdoptionState | undefined
  ): { payload: JsonObject; adoption: AdoptionState } {
    const drift = routeDriftReason(context, this.record, this.capture.data.baseUrl);
    if (drift) throw new Error(drift);
    if (!isJsonObject(payload)) throw new Error("Worker Codex provider payload is not an object.");
    if (payload.model !== this.record.model) throw new Error("Worker Codex payload model drifted before lineage adoption.");
    const currentInput = asObjectArray(payload.input, "worker Codex input");
    const parentInput = asObjectArray(this.capture.data.payload.input, "captured parent Codex input");
    if (currentInput.length < parentInput.length || !equalJson(currentInput.slice(0, parentInput.length), parentInput)) {
      throw new Error("Worker Codex input does not preserve the exact captured parent prefix.");
    }
    const rawSuffix = currentInput.slice(parentInput.length);
    const parentReplay = replayPayloadTools(this.capture.data.payload, parentInput, "captured parent Codex tools");
    const workerReplay = replayPayloadTools(payload, currentInput, "worker Codex tools");
    const effectiveWorkerToolNames = [...workerReplay.tools.keys()];
    if (
      effectiveWorkerToolNames.length !== this.managedToolNames.length ||
      effectiveWorkerToolNames.some((name) => !this.managedToolNameSet.has(name))
    ) {
      throw new Error("Worker Codex effective tool set does not exactly match the managed-worker allowlist.");
    }
    const workerToolNames = [...this.managedToolNames];
    const workerTools = workerToolNames.map((name) => workerReplay.tools.get(name)!);
    const suffixTouchedTools = replayToolItems(new Map(parentReplay.tools), rawSuffix, "worker Codex tools").touched;
    const appendedTools: JsonObject[] = [];
    for (const workerTool of workerTools) {
      const name = toolName(workerTool);
      const inherited = parentReplay.tools.get(name);
      if (suffixTouchedTools.has(name) || inherited === undefined) {
        appendedTools.push(workerTool);
      } else if (!equalJson(inherited, workerTool)) {
        throw new Error(`Inherited parent tool schema conflicts with managed-worker tool ${name}.`);
      }
    }

    let assignmentInputIndex: number;
    if (adoption) {
      assignmentInputIndex = adoption.assignmentInputIndex;
      if (assignmentInputIndex < parentInput.length || assignmentInputIndex >= currentInput.length) {
        throw new Error("Managed-worker initial assignment position drifted after Codex lineage adoption.");
      }
    } else {
      const markerOccurrences = rawSuffix.reduce(
        (total, item) => total + markerOccurrencesInInputItem(item, this.record.marker),
        0
      );
      const markerIndexes = rawSuffix.flatMap((item, index) =>
        inputItemContainsMarker(item, this.record.marker) ? [parentInput.length + index] : []
      );
      if (markerOccurrences !== 1 || markerIndexes.length !== 1) {
        throw new Error(`Worker Codex input must contain exactly one initial assignment marker; found ${markerOccurrences}.`);
      }
      assignmentInputIndex = markerIndexes[0]!;
    }
    const preAssignmentSuffix = rawSuffix.slice(0, assignmentInputIndex - parentInput.length);
    const systemUpdateIndexes = workerSystemUpdateIndexes(preAssignmentSuffix);
    const workerInstructions = adoption?.forkBoundary
      ? undefined
      : boundedWorkerInstructions(resolveWorkerInstructions(
        payload,
        this.capture.data.payload,
        preAssignmentSuffix,
        systemUpdateIndexes
      ));
    const workerInstructionsSha256 = workerInstructions === undefined
      ? adoption!.workerInstructionsSha256
      : sha256(workerInstructions);
    const initialAssignment = currentInput[assignmentInputIndex]!;
    const initialAssignmentSha256 = sha256(stringifyBounded(initialAssignment, "managed-worker initial assignment"));
    const preAssignmentItems = currentInput.slice(parentInput.length, assignmentInputIndex);
    const preAssignmentItemsSha256 = sha256(stringifyBounded(preAssignmentItems, "managed-worker pre-assignment items"));

    let boundary = adoption?.forkBoundary;
    if (!boundary) {
      if (workerInstructions === undefined) throw new Error("Worker Codex fork boundary instructions are unavailable.");
      boundary = [];
      if (appendedTools.length > 0) boundary.push({ type: "additional_tools", role: "developer", tools: appendedTools });
      boundary.push({
        role: "developer",
        content: [
          {
            type: "input_text",
            text: `This is an isolated managed-worker fork. Only these worker tools are executable: ${workerToolNames.join(", ")}. Parent tool schemas remain immutable historical cache context and are not executable.`
          },
          { type: "input_text", text: workerInstructions }
        ]
      });
    }
    const nextAdoption: AdoptionState = {
      workerToolsSha256: sha256(stringifyBounded(workerTools, "managed-worker Codex tool schemas")),
      workerInstructionsSha256,
      forkBoundarySha256: sha256(stringifyBounded(boundary, "managed-worker Codex fork boundary")),
      forkBoundary: boundary,
      initialAssignmentSha256,
      preAssignmentItemsSha256,
      assignmentInputIndex
    };
    if (adoption) {
      assertAdoptionUnchanged(adoption, nextAdoption);
      if (!adoption.forkBoundary) {
        writeAdoption(this.record.adoptionFile, this.record, this.capture, nextAdoption);
        this.adoption = nextAdoption;
      }
    }

    const suffixBeforeAssignment = preAssignmentSuffix.flatMap((item, index) => {
      if (item.type === "additional_tools") return [];
      if (!systemUpdateIndexes.has(index)) return [item];
      const removal = systemUpdateRemoval(item);
      return removal === undefined ? [] : [{ ...item, content: removal }];
    });
    const suffixFromAssignment = currentInput
      .slice(assignmentInputIndex)
      .filter((item) => item.type !== "additional_tools");
    const transformed = cloneJsonObject(this.capture.data.payload);
    transformed.input = [...parentInput, ...suffixBeforeAssignment, ...boundary, ...suffixFromAssignment];
    transformed.tool_choice = {
      type: "allowed_tools",
      mode: "auto",
      tools: workerToolNames.map((name) => ({ type: "function", name }))
    };
    delete transformed.previous_response_id;
    return { payload: transformed, adoption: nextAdoption };
  }

  private transformRetiredPayload(payload: unknown): unknown {
    this.networkArmed = false;
    this.transportPayload = undefined;
    if (!this.retired?.firstFreshRequestPending) return payload;
    this.retiredFreshRequestInFlight = true;
    // A trusted compaction event proves that this one request is Pi's complete
    // post-compaction replay rather than an adapter-generated delta continuation.
    return stripPreviousResponseIdFromCompleteReplay(payload);
  }

  private consumeRetiredFreshRequest(): void {
    if (!this.retired?.firstFreshRequestPending) return;
    const next = { ...this.retired, firstFreshRequestPending: false };
    try {
      writeRetirement(this.record.retirementFile, this.record, this.capture, next);
      this.retired = next;
      this.retiredFreshRequestInFlight = false;
    } catch (error) {
      this.setFatal(`Unable to persist post-compaction fresh request: ${boundedReason(error)}`);
    }
  }

  private commitPendingAdoption(): void {
    if (!this.pendingAdoption || this.adoption || this.retired || this.disabledReason) return;
    writeAdoption(this.record.adoptionFile, this.record, this.capture, this.pendingAdoption);
    this.adoption = this.pendingAdoption;
    this.pendingAdoption = undefined;
    this.networkArmed = false;
    this.transportPayload = undefined;
    writeLineageSummary(this.record, "adopted");
  }

  private persistFallback(reason: string): void {
    const bounded = boundedTextReason(reason);
    writeFallback(this.record.fallbackFile, this.record, this.capture, bounded);
    this.pendingAdoption = undefined;
    this.disabledReason = bounded;
    this.networkArmed = false;
    this.transportPayload = undefined;
    this.closeInheritedWebSockets();
    writeLineageSummary(this.record, "fresh", bounded);
  }

  private setFatal(reason: string): never {
    this.fatalReason = boundedTextReason(reason);
    this.networkArmed = true;
    this.transportPayload = undefined;
    this.closeInheritedWebSockets();
    try {
      writeLineageSummary(this.record, "failed", this.fatalReason);
    } catch {
      // Transport remains fail-closed even when diagnostic persistence fails.
    }
    throw new Error(`${CACHE_LINEAGE_FATAL_ERROR_PREFIX}${this.fatalReason}`);
  }

  private assertNetworkAllowed(): void {
    if (this.fatalReason) throw new Error(`${CACHE_LINEAGE_FATAL_ERROR_PREFIX}${this.fatalReason}`);
    if (!this.adoption && !this.pendingAdoption) {
      throw new Error("Managed-worker Codex cache lineage was not verified before transport.");
    }
  }
}

function boundedWorkerInstructions(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Worker Codex system instructions are missing or empty.");
  }
  if (Buffer.byteLength(value, "utf8") > WORKER_CACHE_LINEAGE_MAX_INSTRUCTIONS_BYTES) {
    throw new Error("Worker Codex system instructions exceed the lineage size bound.");
  }
  return value;
}

function markerOccurrencesInInputItem(item: JsonObject, marker: string): number {
  if (item.role !== "user" || !Array.isArray(item.content)) return 0;
  return item.content.reduce((total, block) => {
    if (!isJsonObject(block) || block.type !== "input_text" || typeof block.text !== "string") return total;
    return total + block.text.split(marker).length - 1;
  }, 0);
}

function inputItemContainsMarker(item: JsonObject, marker: string): boolean {
  return markerOccurrencesInInputItem(item, marker) > 0;
}

const REMOVED_TOOLS_MARKER = "The following tools are no longer available. Do not call them:";
const INCREMENTAL_TOOLS_NOTICE = "This is an incremental tools update.";

function resolveWorkerInstructions(
  payload: JsonObject,
  parentPayload: JsonObject,
  suffix: JsonObject[],
  systemUpdateIndexes: Set<number>
): unknown {
  if (payload.instructions !== parentPayload.instructions) return payload.instructions;
  const updates = [...systemUpdateIndexes].map((index) => {
    const content = suffix[index]?.content;
    if (typeof content !== "string") return "";
    const removalIndex = content.indexOf(`\n\n${REMOVED_TOOLS_MARKER}`);
    return content.slice(0, removalIndex < 0 ? undefined : removalIndex).trim();
  }).filter(Boolean);
  return updates.length === 1 ? updates[0] : undefined;
}

function workerSystemUpdateIndexes(suffix: JsonObject[]): Set<number> {
  const indexes = new Set<number>();
  for (let index = 1; index < suffix.length; index += 1) {
    const previous = suffix[index - 1];
    const item = suffix[index];
    if (
      previous?.type === "additional_tools" &&
      item?.role === "developer" &&
      typeof item.content === "string" &&
      !item.content.startsWith(INCREMENTAL_TOOLS_NOTICE)
    ) indexes.add(index);
  }
  return indexes;
}

function systemUpdateRemoval(item: JsonObject): string | undefined {
  if (item.role !== "developer" || typeof item.content !== "string") return undefined;
  const markerIndex = item.content.indexOf(REMOVED_TOOLS_MARKER);
  return markerIndex < 0 ? undefined : item.content.slice(markerIndex).trim();
}

type ToolReplay = { tools: Map<string, JsonObject>; touched: Set<string> };

function replayPayloadTools(payload: JsonObject, input: JsonObject[], label: string): ToolReplay {
  const tools = new Map<string, JsonObject>();
  for (const tool of optionalObjectArray(payload.tools, label)) tools.set(toolName(tool), tool);
  return replayToolItems(tools, input, label);
}

function replayToolItems(tools: Map<string, JsonObject>, input: JsonObject[], label: string): ToolReplay {
  const touched = new Set<string>();
  for (const item of input) {
    for (const name of removedToolNames(item)) {
      tools.delete(name);
      touched.add(name);
    }
    if (item.type !== "additional_tools") continue;
    for (const tool of asObjectArray(item.tools, label)) {
      const name = toolName(tool);
      tools.set(name, tool);
      touched.add(name);
    }
  }
  return { tools, touched };
}

function removedToolNames(item: JsonObject): string[] {
  if (item.role !== "developer" || typeof item.content !== "string") return [];
  const markerIndex = item.content.indexOf(REMOVED_TOOLS_MARKER);
  if (markerIndex < 0) return [];
  return item.content.slice(markerIndex + REMOVED_TOOLS_MARKER.length)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^- [A-Za-z0-9_-]+$/.test(line))
    .map((line) => line.slice(2));
}

function readWorkerSnapshot(record: Extract<WorkerCacheLineageRecord, { mode: "eligible" }>): ParentCacheLineageCapture {
  const metadata = lstatSync(record.snapshotFile);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size <= 0 || metadata.size > WORKER_CACHE_LINEAGE_MAX_BYTES) {
    throw new Error("Worker cache-lineage snapshot is not a bounded regular file.");
  }
  const bytes = readFileSync(record.snapshotFile);
  if (sha256(bytes) !== record.snapshotSha256) throw new Error("Worker cache-lineage snapshot digest mismatch.");
  return parseParentCapture(bytes.toString("utf8"));
}


function parseParentCapture(raw: string): ParentCacheLineageCapture {
  const parsed: unknown = JSON.parse(raw);
  if (!isJsonObject(parsed) || !isJsonObject(parsed.data) || typeof parsed.integritySha256 !== "string") {
    throw new Error("Cache-lineage capture envelope is invalid.");
  }
  const data = parsed.data;
  if (
    data.version !== 1 ||
    data.api !== CODEX_CACHE_LINEAGE_API ||
    data.provider !== CODEX_CACHE_LINEAGE_PROVIDER ||
    typeof data.model !== "string" || !data.model ||
    data.baseUrl !== CODEX_CACHE_LINEAGE_BASE_URL ||
    typeof data.thinkingLevel !== "string" || !data.thinkingLevel ||
    typeof data.parentSessionFileSha256 !== "string" || !/^[0-9a-f]{64}$/.test(data.parentSessionFileSha256) ||
    typeof data.parentSessionIdSha256 !== "string" || !/^[0-9a-f]{64}$/.test(data.parentSessionIdSha256) ||
    typeof data.capturedAt !== "string" || !Number.isFinite(Date.parse(data.capturedAt)) ||
    !isJsonObject(data.payload) ||
    typeof data.payloadSha256 !== "string" || !/^[0-9a-f]{64}$/.test(data.payloadSha256) ||
    typeof data.cacheAffinitySessionId !== "string" || !data.cacheAffinitySessionId || Array.from(data.cacheAffinitySessionId).length > 64
  ) throw new Error("Cache-lineage capture fields are invalid.");
  if (sha256(stringifyBounded(data.payload, "captured parent payload")) !== data.payloadSha256) {
    throw new Error("Captured parent payload digest mismatch.");
  }
  if (sha256(stringifyBounded(data, "captured parent lineage data")) !== parsed.integritySha256) {
    throw new Error("Cache-lineage capture integrity mismatch.");
  }
  return parsed as ParentCacheLineageCapture;
}

function writeAdoption(
  file: string,
  record: Extract<WorkerCacheLineageRecord, { mode: "eligible" }>,
  capture: ParentCacheLineageCapture,
  adoption: AdoptionState
): void {
  if (!adoption.forkBoundary) throw new Error("Worker cache-lineage adoption is missing its immutable fork boundary.");
  const value = {
    version: ADOPTION_VERSION,
    marker: record.marker,
    snapshotSha256: record.snapshotSha256,
    payloadSha256: capture.data.payloadSha256,
    markerSha256: sha256(record.marker),
    provider: record.provider,
    model: record.model,
    thinkingLevel: record.thinkingLevel,
    ...adoption
  };
  if (existsSync(file)) {
    const persisted = readAdoption(file, record, capture);
    assertAdoptionUnchanged(persisted, adoption);
    if (persisted.forkBoundary) return;
  }
  writePrivateJson(file, value);
}

function readAdoption(
  file: string,
  record: Extract<WorkerCacheLineageRecord, { mode: "eligible" }>,
  capture: ParentCacheLineageCapture
): AdoptionState {
  const metadata = lstatSync(file);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size <= 0 || metadata.size > WORKER_CACHE_LINEAGE_MAX_BYTES) {
    throw new Error("Worker cache-lineage adoption marker is invalid.");
  }
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (
    !isJsonObject(value) ||
    (value.version !== ADOPTION_VERSION && value.version !== LEGACY_ADOPTION_VERSION) ||
    value.marker !== record.marker ||
    value.snapshotSha256 !== record.snapshotSha256 ||
    value.provider !== record.provider ||
    value.model !== record.model ||
    value.thinkingLevel !== record.thinkingLevel ||
    value.payloadSha256 !== capture.data.payloadSha256 ||
    value.markerSha256 !== sha256(record.marker) ||
    typeof value.workerToolsSha256 !== "string" || !/^[0-9a-f]{64}$/.test(value.workerToolsSha256) ||
    typeof value.workerInstructionsSha256 !== "string" || !/^[0-9a-f]{64}$/.test(value.workerInstructionsSha256) ||
    typeof value.forkBoundarySha256 !== "string" || !/^[0-9a-f]{64}$/.test(value.forkBoundarySha256) ||
    typeof value.initialAssignmentSha256 !== "string" || !/^[0-9a-f]{64}$/.test(value.initialAssignmentSha256) ||
    typeof value.preAssignmentItemsSha256 !== "string" || !/^[0-9a-f]{64}$/.test(value.preAssignmentItemsSha256) ||
    !Number.isInteger(value.assignmentInputIndex) || (value.assignmentInputIndex as number) < 0 || (value.assignmentInputIndex as number) > 1_000_000
  ) throw new Error("Worker cache-lineage adoption marker does not match its persisted lineage.");
  const forkBoundary = value.version === ADOPTION_VERSION
    ? asObjectArray(value.forkBoundary, "persisted managed-worker fork boundary")
    : undefined;
  if (forkBoundary && sha256(stringifyBounded(forkBoundary, "persisted managed-worker fork boundary")) !== value.forkBoundarySha256) {
    throw new Error("Worker cache-lineage immutable fork boundary digest mismatch.");
  }
  return {
    workerToolsSha256: value.workerToolsSha256,
    workerInstructionsSha256: value.workerInstructionsSha256,
    forkBoundarySha256: value.forkBoundarySha256,
    forkBoundary,
    initialAssignmentSha256: value.initialAssignmentSha256,
    preAssignmentItemsSha256: value.preAssignmentItemsSha256,
    assignmentInputIndex: value.assignmentInputIndex as number
  };
}

function assertAdoptionUnchanged(expected: AdoptionState, actual: AdoptionState): void {
  const checks: Array<[keyof AdoptionState, string]> = [
    ["workerToolsSha256", "Managed-worker tool schemas drifted after Codex lineage adoption."],
    ["workerInstructionsSha256", WORKER_INSTRUCTIONS_DRIFT_REASON],
    ["forkBoundarySha256", "Managed-worker immutable fork boundary drifted after Codex lineage adoption."],
    ["initialAssignmentSha256", "Managed-worker initial assignment drifted after Codex lineage adoption."],
    ["preAssignmentItemsSha256", "Managed-worker pre-assignment history drifted after Codex lineage adoption."],
    ["assignmentInputIndex", "Managed-worker initial assignment position drifted after Codex lineage adoption."]
  ];
  for (const [field, message] of checks) {
    if (expected[field] === actual[field]) continue;
    throw new Error(message);
  }
}

function writeFallback(
  file: string,
  record: Extract<WorkerCacheLineageRecord, { mode: "eligible" }>,
  capture: ParentCacheLineageCapture,
  reason: string
): void {
  const bounded = truncateUtf8(reason, 400);
  if (existsSync(file)) {
    const persisted = readFallback(file, record, capture);
    if (persisted !== bounded) throw new Error("Worker cache-lineage fallback reason changed.");
    return;
  }
  writePrivateJson(file, {
    version: 1,
    marker: record.marker,
    snapshotSha256: record.snapshotSha256,
    payloadSha256: capture.data.payloadSha256,
    provider: record.provider,
    model: record.model,
    thinkingLevel: record.thinkingLevel,
    reason: bounded
  });
}

function readFallback(
  file: string,
  record: Extract<WorkerCacheLineageRecord, { mode: "eligible" }>,
  capture: ParentCacheLineageCapture
): string {
  const metadata = lstatSync(file);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size <= 0 || metadata.size > 4096) {
    throw new Error("Worker cache-lineage fallback marker is invalid.");
  }
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (
    !isJsonObject(value) ||
    value.version !== 1 ||
    value.marker !== record.marker ||
    value.snapshotSha256 !== record.snapshotSha256 ||
    value.payloadSha256 !== capture.data.payloadSha256 ||
    value.provider !== record.provider ||
    value.model !== record.model ||
    value.thinkingLevel !== record.thinkingLevel ||
    typeof value.reason !== "string" || !value.reason || Buffer.byteLength(value.reason, "utf8") > 400
  ) throw new Error("Worker cache-lineage fallback marker does not match its persisted lineage.");
  return value.reason;
}

function writeRetirement(
  file: string,
  record: Extract<WorkerCacheLineageRecord, { mode: "eligible" }>,
  capture: ParentCacheLineageCapture,
  retirement: RetirementState
): void {
  writePrivateJson(file, {
    version: RETIREMENT_VERSION,
    markerSha256: sha256(record.marker),
    snapshotSha256: record.snapshotSha256,
    payloadSha256: capture.data.payloadSha256,
    provider: record.provider,
    model: record.model,
    thinkingLevel: record.thinkingLevel,
    reason: truncateUtf8(retirement.reason, 400),
    firstFreshRequestPending: retirement.firstFreshRequestPending
  });
}

function readRetirement(
  file: string,
  record: Extract<WorkerCacheLineageRecord, { mode: "eligible" }>,
  capture: ParentCacheLineageCapture
): RetirementState {
  const metadata = lstatSync(file);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size <= 0 || metadata.size > 4096) {
    throw new Error("Worker cache-lineage retirement marker is invalid.");
  }
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (
    !isJsonObject(value) ||
    value.version !== RETIREMENT_VERSION ||
    value.markerSha256 !== sha256(record.marker) ||
    value.snapshotSha256 !== record.snapshotSha256 ||
    value.payloadSha256 !== capture.data.payloadSha256 ||
    value.provider !== record.provider ||
    value.model !== record.model ||
    value.thinkingLevel !== record.thinkingLevel ||
    typeof value.reason !== "string" || !value.reason || Buffer.byteLength(value.reason, "utf8") > 400 ||
    typeof value.firstFreshRequestPending !== "boolean"
  ) throw new Error("Worker cache-lineage retirement marker does not match its persisted lineage.");
  return { reason: value.reason, firstFreshRequestPending: value.firstFreshRequestPending };
}

function writeLineageSummary(
  record: Extract<WorkerCacheLineageRecord, { mode: "eligible" }>,
  mode: PersistedLineageSummary["mode"],
  reason?: string
): void {
  try {
    writePrivateJson(record.summaryFile, {
      version: LINEAGE_SUMMARY_VERSION,
      markerSha256: sha256(record.marker),
      snapshotSha256: record.snapshotSha256,
      mode,
      ...(reason ? { reason: truncateUtf8(reason, 512) } : {})
    });
  } catch {
    // Never leave stale observational state after an authoritative transition.
    try { rmSync(record.summaryFile, { force: true }); } catch {}
  }
}

function readLineageSummary(
  record: Extract<WorkerCacheLineageRecord, { mode: "eligible" }>
): WorkerCacheLineageSummary {
  const metadata = lstatSync(record.summaryFile);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size <= 0 || metadata.size > 2048) {
    throw new Error("Worker cache-lineage summary is invalid.");
  }
  const value: unknown = JSON.parse(readFileSync(record.summaryFile, "utf8"));
  if (
    !isJsonObject(value) ||
    value.version !== LINEAGE_SUMMARY_VERSION ||
    value.markerSha256 !== sha256(record.marker) ||
    value.snapshotSha256 !== record.snapshotSha256 ||
    !["eligible", "adopted", "fresh", "retired", "failed"].includes(String(value.mode)) ||
    (value.reason !== undefined && (typeof value.reason !== "string" || !value.reason || Buffer.byteLength(value.reason, "utf8") > 512))
  ) throw new Error("Worker cache-lineage summary does not match its record.");
  return {
    mode: value.mode as WorkerCacheLineageSummary["mode"],
    ...(typeof value.reason === "string" ? { reason: value.reason } : {})
  };
}

function cacheLineageRouteReason(route: WorkerRoute): string | undefined {
  if (route.provider !== CODEX_CACHE_LINEAGE_PROVIDER) {
    return "Cache-lineage proof is limited to the openai-codex provider.";
  }
  return undefined;
}

function routeDriftReason(
  context: ExtensionContext,
  record: Extract<WorkerCacheLineageRecord, { mode: "eligible" }>,
  expectedBaseUrl: string
): string | undefined {
  if (!context.model) return "Worker model is unavailable during Codex lineage verification.";
  if (
    context.model.provider !== record.provider ||
    context.model.id !== record.model ||
    context.model.api !== CODEX_CACHE_LINEAGE_API ||
    normalizeCodexBaseUrl(context.model.baseUrl) !== expectedBaseUrl ||
    String(context.thinkingLevel) !== record.thinkingLevel
  ) return "Worker provider/model/API/thinking route drifted from the persisted Codex lineage.";
  return undefined;
}


function readNoFollowBounded(file: string, maximumBytes: number): string {
  const descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { const metadata = fstatSync(descriptor); if (!metadata.isFile() || metadata.size <= 0 || metadata.size > maximumBytes) throw new Error("Cache-lineage file is not a bounded ordinary file."); return readFileSync(descriptor, "utf8"); }
  finally { closeSync(descriptor); }
}

function freshLineage(reason: string): WorkerCacheLineageRecord {
  return { version: 1, mode: "fresh", reason: truncateUtf8(reason, 512) };
}

function workerRuntimeExtensionPaths(): string[] {
  const raw = process.env.PI_WORKER_RUNTIME_PROVENANCE;
  if (raw === undefined) return [];
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch { throw new Error("Managed-worker runtime provenance is not valid JSON for tool authorization."); }
  const extensionPaths = isJsonObject(value) ? value.extensionPaths : undefined;
  if (!Array.isArray(extensionPaths) || extensionPaths.some((entry) => typeof entry !== "string")) {
    throw new Error("Managed-worker runtime provenance has no valid extension path list for tool authorization.");
  }
  return extensionPaths;
}

function guardManagedWorkerTool(toolNameValue: string, allowedToolNames: ReadonlySet<string>): { block: true; reason: string; terminate: true } | undefined {
  if (allowedToolNames.has(toolNameValue)) return undefined;
  return {
    block: true,
    reason: `Managed worker tool ${toolNameValue} is not authorized by the worker runtime allowlist.`,
    terminate: true
  };
}

function stripPreviousResponseIdFromCompleteReplay(payload: unknown): unknown {
  if (!isJsonObject(payload) || payload.previous_response_id === undefined) return payload;
  const stripped = cloneJsonObject(payload);
  delete stripped.previous_response_id;
  return stripped;
}

function isCodexHttpTarget(input: RequestInfo | URL): boolean {
  const raw = input instanceof Request ? input.url : input.toString();
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.hostname === "chatgpt.com" && url.pathname === "/backend-api/codex/responses";
  } catch {
    return false;
  }
}

function isCodexWebSocketTarget(input: string | URL): boolean {
  try {
    const url = new URL(input.toString());
    return url.protocol === "wss:" && url.hostname === "chatgpt.com" && url.pathname === "/backend-api/codex/responses";
  } catch {
    return false;
  }
}

function writePrivateJson(file: string, value: unknown): void {
  writePrivateText(file, `${stringifyBounded(value, "cache-lineage state")}\n`);
}

function writePrivateText(file: string, text: string): void {
  if (Buffer.byteLength(text, "utf8") > WORKER_CACHE_LINEAGE_MAX_BYTES) throw new Error("Cache-lineage state exceeds its bounded size.");
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
    chmodSync(file, 0o600);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function setCaptureFailure(
  holder: CaptureHolder,
  sessionFile: string,
  generation: number,
  reason: string
): void {
  holder.latestBySessionFile.delete(sessionFile);
  setBoundedCaptureEntry(holder.latestFailureBySessionFile, sessionFile, { generation, reason });
}

function setBoundedCaptureEntry<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > CAPTURE_HOLDER_MAX_SESSIONS) {
    const oldest = map.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

type JsonScanFrame =
  | { kind: "value"; value: unknown; arrayElement: boolean; depth: number }
  | { kind: "array"; value: unknown[]; index: number; depth: number }
  | { kind: "object"; value: JsonObject; keys: Iterator<string>; emitted: boolean; depth: number };

function jsonValueFitsBound(value: unknown, maxBytes: number): boolean {
  try {
    const active = new WeakSet<object>();
    let budget = maxBytes;
    let visits = 0;
    const stack: JsonScanFrame[] = [{ kind: "value", value, arrayElement: false, depth: 0 }];
    while (stack.length > 0) {
      visits += 1;
      if (visits > 1_000_000) return false;
      const frame = stack.pop()!;
      if (frame.kind === "array") {
        if (frame.index >= frame.value.length) {
          active.delete(frame.value);
          continue;
        }
        if (frame.index > 0) budget -= 1;
        if (budget < 0) return false;
        const key = String(frame.index);
        const descriptor = Object.getOwnPropertyDescriptor(frame.value, key);
        if (descriptor && !("value" in descriptor)) return false;
        if (!descriptor && key in frame.value) return false;
        stack.push({ ...frame, index: frame.index + 1 });
        stack.push({
          kind: "value",
          value: descriptor?.value,
          arrayElement: true,
          depth: frame.depth + 1
        });
        continue;
      }
      if (frame.kind === "object") {
        const next = frame.keys.next();
        if (next.done) {
          active.delete(frame.value);
          continue;
        }
        stack.push(frame);
        const descriptor = Object.getOwnPropertyDescriptor(frame.value, next.value);
        if (!descriptor || !descriptor.enumerable) continue;
        if (!("value" in descriptor)) return false;
        const child = descriptor.value;
        if (typeof child === "undefined" || typeof child === "function" || typeof child === "symbol") continue;
        if (frame.emitted) budget -= 1;
        const keyBytes = boundedJsonStringBytes(next.value, budget);
        if (keyBytes === undefined) return false;
        budget -= keyBytes + 1;
        if (budget < 0) return false;
        frame.emitted = true;
        stack.push({ kind: "value", value: child, arrayElement: false, depth: frame.depth + 1 });
        continue;
      }

      if (frame.depth > 128) return false;
      const current = frame.value;
      if (current === null) budget -= 4;
      else if (typeof current === "boolean") budget -= current ? 4 : 5;
      else if (typeof current === "number") budget -= Number.isFinite(current)
        ? (Object.is(current, -0) ? 1 : String(current).length)
        : 4;
      else if (typeof current === "string") {
        const stringBytes = boundedJsonStringBytes(current, budget);
        if (stringBytes === undefined) return false;
        budget -= stringBytes;
      } else if (typeof current === "undefined" || typeof current === "function" || typeof current === "symbol") {
        if (!frame.arrayElement) return false;
        budget -= 4;
      } else if (typeof current === "bigint") return false;
      else if (typeof current === "object" && current !== null && utilTypes.isProxy(current)) return false;
      else if (Array.isArray(current)) {
        if (active.has(current) || hasUnsupportedToJSON(current)) return false;
        const minimumBytes = current.length === 0 ? 2 : current.length * 2 + 1;
        if (!Number.isSafeInteger(minimumBytes) || minimumBytes > budget) return false;
        active.add(current);
        budget -= 2;
        stack.push({ kind: "array", value: current, index: 0, depth: frame.depth });
      } else if (isJsonObject(current)) {
        const prototype = Object.getPrototypeOf(current);
        if (
          active.has(current) ||
          (prototype !== Object.prototype && prototype !== null) ||
          hasUnsupportedToJSON(current)
        ) return false;
        active.add(current);
        budget -= 2;
        stack.push({
          kind: "object",
          value: current,
          keys: enumerableOwnStringKeys(current),
          emitted: false,
          depth: frame.depth
        });
      } else return false;
      if (budget < 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function* enumerableOwnStringKeys(value: JsonObject): IterableIterator<string> {
  for (const key in value) {
    if (Object.hasOwn(value, key)) yield key;
  }
}

function hasUnsupportedToJSON(value: object): boolean {
  let current: object | null = value;
  while (current) {
    const descriptor = Object.getOwnPropertyDescriptor(current, "toJSON");
    if (descriptor) return !("value" in descriptor) || typeof descriptor.value === "function";
    current = Object.getPrototypeOf(current) as object | null;
  }
  return false;
}

function canonicalizeBoundedJsonObject(
  value: unknown,
  maxBytes: number
): { value: JsonObject; json: string } | undefined {
  try {
    if (!isJsonObject(value) || !jsonValueFitsBound(value, maxBytes)) return undefined;
    const json = tryStringifyBounded(value);
    if (json === undefined) return undefined;
    const canonical: unknown = JSON.parse(json);
    return isJsonObject(canonical) ? { value: canonical, json } : undefined;
  } catch {
    return undefined;
  }
}

function boundedJsonStringBytes(value: string, maxBytes: number): number | undefined {
  let bytes = 2;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) {
      bytes += 2;
    } else if (code < 0x20 || (code >= 0xd800 && code <= 0xdfff)) {
      const next = value.charCodeAt(index + 1);
      if (code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 6;
      }
    } else if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else {
      bytes += 3;
    }
    if (bytes > maxBytes) return undefined;
  }
  return bytes;
}

function tryStringifyBounded(value: unknown): string | undefined {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined || Buffer.byteLength(serialized, "utf8") > WORKER_CACHE_LINEAGE_MAX_BYTES) return undefined;
    return serialized;
  } catch {
    return undefined;
  }
}

function stringifyBounded(value: unknown, label: string): string {
  const serialized = JSON.stringify(value);
  if (serialized === undefined || Buffer.byteLength(serialized, "utf8") > WORKER_CACHE_LINEAGE_MAX_BYTES) {
    throw new Error(`${label} exceeds the cache-lineage size bound.`);
  }
  return serialized;
}

function cloneJsonObject(value: JsonObject): JsonObject {
  return structuredClone(value) as JsonObject;
}

function optionalObjectArray(value: unknown, label: string): JsonObject[] {
  if (value === undefined) return [];
  return asObjectArray(value, label);
}

function asObjectArray(value: unknown, label: string): JsonObject[] {
  if (!Array.isArray(value) || value.some((item) => !isJsonObject(item))) throw new Error(`${label} is not an object array.`);
  return value as JsonObject[];
}

function toolName(tool: JsonObject): string {
  if (tool.type !== "function" || typeof tool.name !== "string" || !tool.name) {
    throw new Error("Managed-worker Codex tool schema is not a named function.");
  }
  return tool.name;
}

function normalizeMarker(value: string): string {
  const marker = value.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 128);
  if (marker.length < 8) throw new Error("Cache-lineage marker is too short.");
  return marker;
}

function equalJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function readHeader(headers: Record<string, string | null | undefined>, name: string): string | undefined {
  const expected = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === expected && typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function boundedCodexSessionHeader(headers: Record<string, string | null | undefined>): string | undefined {
  const value = readHeader(headers, "session-id");
  return value && Array.from(value).length <= 64 ? value : undefined;
}

function setHeader(headers: Record<string, string | null | undefined>, name: string, value: string): void {
  const expected = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === expected) delete headers[key];
  }
  headers[name] = value;
}

function deleteHeader(headers: Record<string, string | null | undefined>, name: string): void {
  const expected = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === expected) delete headers[key];
  }
}

function normalizeCodexBaseUrl(value: string): string {
  try {
    const url = new URL(value);
    url.hash = "";
    url.search = "";
    return url.toString().replace(/\/+$/, "");
  } catch {
    return "";
  }
}

function clampCodexSessionId(value: string): string {
  return Array.from(value).slice(0, 64).join("");
}

function truncateUtf8(value: string, maxBytes: number): string {
  let result = value;
  while (result && Buffer.byteLength(result, "utf8") > maxBytes) result = result.slice(0, -1);
  return result;
}

function boundedTextReason(value: string): string {
  return truncateUtf8(value.replace(/\s+/g, " ").trim() || "unknown cache-lineage state transition", 400);
}

function boundedReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return boundedTextReason(message || "unknown cache-lineage validation failure");
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalLineagePath(value: string): string {
  const resolved = path.resolve(value); const suffix: string[] = []; let cursor = resolved;
  while (!existsSync(cursor)) { const parent = path.dirname(cursor); if (parent === cursor) return resolved; suffix.unshift(path.basename(cursor)); cursor = parent; }
  try { return path.join(realpathSync(cursor), ...suffix); } catch { return resolved; }
}

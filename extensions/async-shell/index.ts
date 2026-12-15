import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { Type, type Static } from "typebox";
import { DynamicBorder, defineTool, type AgentToolResult, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, Key, matchesKey, SelectList, Text, truncateToWidth, type Component, type SelectItem, type TUI } from "@earendil-works/pi-tui";
import {
  asyncJobOutputBytes,
  createAsyncJobId,
  isAsyncJobExecutionAlive,
  signalAsyncJobExecution,
  spawnAsyncJobProcess
} from "../_shared/async-job.js";
import { throwIfAborted } from "../_shared/cancellation.js";
import { claimRoutedAsyncCompletion, type RoutedAsyncCompletionClaim } from "../_shared/async-completion-route.js";
import {
  CompletionDeliverySchema,
  resolveCompletionDelivery,
  type CompletionDelivery
} from "../_shared/completion-delivery.js";
import { registerCommandWithAliases } from "../_shared/deprecated-command.js";
import { buildWorkspaceSandboxEnvironment, prepareWorkspaceSandboxProcess } from "../_shared/workspace-sandbox.js";
import { RetainedToolOutputSchemas } from "../_shared/tool-output.js";
import { inputJsonSchemaGuideline, outputJsonSchemaGuideline } from "../_shared/tool-prompt.js";
import { workerResultAdmissionPath } from "../_shared/worker-contract.js";
import { readStrictWorkerJobMeta, workerJobIsSettled } from "../_shared/worker-job-settlement.js";
import { writeAtomicJson } from "../_shared/atomic-json.js";
import {
  isCanonicalAsyncShellJobId,
  parseAsyncShellLeftoverName,
  managedWorkerEvidenceReason,
  readManagedWorkerHostJobIds,
  scanAsyncShellRetention,
  summarizeAsyncShellRetentionEntries,
  type AsyncShellRetentionEntry,
  type AsyncShellRetentionProgress,
  type AsyncShellRetentionSnapshot
} from "./retention.js";

export type JobStatus = "running" | "exited" | "failed" | "cancelled" | "unknown";
export type AsyncShellJobOwner = {
  kind: "worker-run";
  workerId: string;
  runId: string;
};
export type AsyncShellManagedBy = {
  kind: "worker-host";
  workerId: string;
  runId: string;
};
type OutputStreamName = "stdout" | "stderr";
type ShellReadMode = "tail" | "range";

type JobOutput = {
  stdout: string;
  stderr: string;
};

type LogReadTruncation = {
  truncated: boolean;
  truncatedBy: "lines" | null;
  totalLines: number;
  outputLines: number;
  totalBytes: number;
  outputBytes: number;
  nextOffset?: number;
};

export type JobMeta = {
  jobId: string;
  job_name?: string;
  command: string;
  cwd: string;
  shell: string;
  status: JobStatus;
  pid?: number;
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
  exitCode?: number | null;
  signal?: string | null;
  error?: string;
  notifyOnExit: boolean;
  completionNotified: boolean;
  /** Terminal result was returned directly by shell_start and must never enqueue a notice. */
  reportedInBand: boolean;
  owner?: AsyncShellJobOwner;
  managedBy?: AsyncShellManagedBy;
  processToken?: string;
  logDir: string;
  stdoutLog: string;
  stderrLog: string;
  outputBytes: {
    stdout: number;
    stderr: number;
  };
};

export type StartManagedAsyncJobInput = {
  jobId?: string;
  job_name?: string;
  command: string;
  cwd: string;
  shell?: string;
  executable?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  notifyOnExit?: boolean;
  settleProcessGroup?: boolean;
  persistSpawnedMetadata?: (job: JobMeta) => void;
  /** Trusted callers may isolate internal job metadata from the project registry. */
  jobRoot?: string;
  /** Trusted callers mark parent host jobs as managed-worker evidence. */
  managedBy?: AsyncShellManagedBy;
  /** Trusted callers may bind an exact externally persisted process identity. */
  processToken?: string;
};

export type ManagedAsyncJobHandle = {
  jobId: string;
  completion: Promise<JobMeta>;
  snapshot(): JobMeta;
  cancel(signal?: NodeJS.Signals): void;
};

type JobStartDetails = Pick<JobMeta,
  | "jobId"
  | "job_name"
  | "command"
  | "cwd"
  | "status"
  | "durationMs"
  | "exitCode"
  | "signal"
  | "error"
  | "stdoutLog"
  | "stderrLog"
  | "outputBytes"
  | "reportedInBand"
>;

type CompletionDeliveryContext = {
  isIdle: () => boolean;
  sessionId: () => string | undefined;
};

type CompletionDeliveryRuntime = {
  active: boolean;
  generation: number;
  sessionId?: string;
  projectCwd?: string;
  api?: ExtensionAPI;
  context?: CompletionDeliveryContext;
  batchFlushTimer?: NodeJS.Timeout;
};

type AsyncShellActivityListener = () => void;
export const ASYNC_SHELL_ACTIVITY_STATUS_KEY = "01-pi-tools-async-activity";

type CompletionDeliveryBatch = {
  deliveryId: string;
  originSessionId: string;
  jobIds: Set<string>;
};

type JobRuntime = JobMeta & {
  process: ChildProcess;
  waiters: Array<() => void>;
  activeWaiters: number;
  // Suppresses completion notices until shell_start returns its in-band result.
  startResultPending: boolean;
  cancelRequested: boolean;
  originProjectCwd: string;
  originSessionId: string;
  completionDelivery: CompletionDelivery;
  completionRuntime: CompletionDeliveryRuntime;
  // Stays true after sendMessage accepts a delivery attempt and until Pi emits
  // the exact custom-message receipt for this job.
  completionFollowUpQueued: boolean;
  settleProcessGroup: boolean;
  showInActivity: boolean;
  startupError?: string;
  pendingLogDir?: string;
  cancellationEffect?: (signal: NodeJS.Signals) => void;
  groupMonitor?: NodeJS.Timeout;
  routedCompletionClaim?: RoutedAsyncCompletionClaim;
};

type JobSummaryDetails = {
  job: JobMeta;
  output: JobOutput;
};

type JobListDetails = {
  jobs: JobMeta[];
};

type StartDetails = {
  jobs: JobStartDetails[];
};

type LogReadStreamDetails = {
  stream: OutputStreamName;
  logPath: string;
  mode: ShellReadMode;
  offset?: number;
  requestedLimit?: number;
  requestedLines?: number;
  requestedMaxChars?: number;
  truncation?: LogReadTruncation;
  previewLines: string[];
};

type LogReadStreamResult = LogReadStreamDetails & {
  content: string;
};

type ShellReadDetails = {
  job: JobMeta;
  streams: LogReadStreamDetails[];
};

export type AsyncShellViewerStream = OutputStreamName | "both";

export type AsyncShellViewerArgs = {
  help: boolean;
  jobId?: string;
  stream: AsyncShellViewerStream;
  tailLines: number;
  follow: boolean;
};

export type AsyncShellPruneInventory = "eligible" | "ineligible" | "leftovers";

export type AsyncShellPruneArgs = {
  help: boolean;
  confirm: boolean;
  recover: boolean;
  inventory?: AsyncShellPruneInventory;
  after?: string;
  limit: number;
  targets: string[];
};

export type AsyncShellPruneEntry = {
  target: string;
  kind: "job" | "pending" | "prune";
  jobId: string;
  status?: JobStatus;
  bytes: number;
  logDir: string;
  recoveryEligible: boolean;
};

export type AsyncShellPrunePage = {
  inventory: AsyncShellPruneInventory;
  entries: AsyncShellRetentionEntry[];
  after?: string;
  nextAfter?: string;
  snapshot: AsyncShellRetentionSnapshot;
};

type AsyncShellRetentionState = {
  snapshot?: AsyncShellRetentionSnapshot;
  scan?: Promise<AsyncShellRetentionSnapshot>;
  progress?: AsyncShellRetentionProgress;
  progressListeners?: Set<(progress: AsyncShellRetentionProgress) => void>;
  removedNames?: Set<string>;
  mutationRevision?: number;
  lastError?: string;
};

export type AsyncShellViewerStreamSnapshot = {
  stream: OutputStreamName;
  logPath: string;
  exists: boolean;
  content: string;
};

export type AsyncShellViewerSnapshot = {
  job: JobMeta;
  projectRoot: string;
  streams: AsyncShellViewerStreamSnapshot[];
  outputLines: string[];
  refreshedAt: string;
};

export type AsyncShellViewerRenderState = {
  snapshot: AsyncShellViewerSnapshot;
  stream: AsyncShellViewerStream;
  tailLines: number;
  following: boolean;
  topLine: number;
  pinnedToEnd: boolean;
  error?: string;
};

export type AsyncShellViewerFrame = {
  lines: string[];
  topLine: number;
  pageSize: number;
};

export type AsyncShellCompletionBarrier = {
  jobIds: string[];
};

type StartUpdate = (partial: AgentToolResult<StartDetails>) => void;

type CompletionNotificationTarget = {
  notifyOnExit: boolean;
  completionNotified: boolean;
  reportedInBand: boolean;
};

type CompletionNotificationOptions = {
  isReady: () => boolean;
  queue: () => void;
};

type CommandSpec = {
  command: string;
  cwd: string;
  job_name?: string;
  shell?: string;
  notifyOnExit?: boolean;
  completionDelivery?: CompletionDelivery;
};

const START_WAIT_FOR_COMPLETION_SECONDS = 6;
const SHELL_STATUS_DEFAULT_TAIL_LINES = 40;
const SHELL_TAIL_DEFAULT_LINES = 80;
const SHELL_TAIL_MAX_LINES = 500;
const SHELL_TAIL_MIN_CHARS = 1000;
const SHELL_TAIL_DEFAULT_MAX_CHARS = 20000;
const SHELL_TAIL_MAX_CHARS = 120000;
const COMPLETION_BATCH_FLUSH_DELAY_MS = 500;
const ASYNC_SHELL_VIEWER_MAX_JOBS = 100;
const ASYNC_SHELL_VIEWER_DEFAULT_TAIL_LINES = SHELL_TAIL_MAX_LINES;
const ASYNC_SHELL_VIEWER_FOLLOW_INTERVAL_MS = 500;
const CommandItem = Type.Object({
  command: Type.String({ minLength: 1, description: "Shell command to start." }),
  cwd: Type.String({ minLength: 1, description: "Working directory for this command. Use per-command cwd; shell_start has no top-level cwd." }),
  job_name: Type.Optional(Type.String({ minLength: 1, description: "Optional human-readable name for this job." })),
  shell: Type.Optional(Type.String({ description: "Shell executable for this command. Defaults to $SHELL or /bin/zsh." })),
  notifyOnExit: Type.Optional(Type.Boolean({ default: true, description: "Notify when the command completes. Defaults to true." })),
  completionDelivery: Type.Optional(CompletionDeliverySchema)
}, { additionalProperties: false });

const StartParams = Type.Object({
  commands: Type.Array(CommandItem, {
    minItems: 1,
    maxItems: 12,
    description: "Required list of shell commands to start from one tool call. Each item is an object with command and per-command cwd, and optional job_name, shell, notifyOnExit, or completionDelivery. Multiple commands start in parallel, each command receives its own jobId, and a single call accepts at most 12 commands."
  })
}, { additionalProperties: false });

const AsyncJobIdSchema = Type.String({ pattern: "^job_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$", description: "Canonical async shell job id." });

const StatusParams = Type.Object({
  jobId: Type.Optional(Type.String({ minLength: 5, maxLength: 132, pattern: "^job_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$", description: "Async shell job id. Omit to list active and recent jobs." })),
  limit: Type.Optional(Type.Number({ minimum: 1, maximum: 100, default: 20, description: "When jobId is omitted, maximum number of recent jobs to list." })),
  tailLines: Type.Optional(Type.Number({ minimum: 1, maximum: SHELL_TAIL_MAX_LINES, default: SHELL_STATUS_DEFAULT_TAIL_LINES, description: "When jobId is set, diagnostic status tail lines per stream. Prefer shell_read mode='tail' for output reading and shell_read mode='range' for exact lines; max 500." }))
}, { additionalProperties: false });

const ReadParams = Type.Object({
  jobId: AsyncJobIdSchema,
  mode: Type.Optional(Type.Union([Type.Literal("tail"), Type.Literal("range")], { default: "tail", description: "Output read mode. Use mode='tail' (default) for recent output after a result/notification. Use mode='range' when you know exact line numbers, when continuing with nextOffset, or after search_many finds matching log lines. If offset or limit is provided without mode, range mode is inferred." })),
  stream: Type.Optional(Type.Union([Type.Literal("stdout"), Type.Literal("stderr")], { description: "Optional stream to read. Omit to read both stdout and stderr for the selected mode." })),
  lines: Type.Optional(Type.Number({ minimum: 1, maximum: SHELL_TAIL_MAX_LINES, default: SHELL_TAIL_DEFAULT_LINES, description: "Tail mode only: maximum recent lines per selected stream. Default 80, max 500. Prefer tail mode for progress, recent failures, and completion summaries." })),
  maxChars: Type.Optional(Type.Number({ minimum: SHELL_TAIL_MIN_CHARS, maximum: SHELL_TAIL_MAX_CHARS, default: SHELL_TAIL_DEFAULT_MAX_CHARS, description: "Tail mode only: maximum bytes per selected stream before line trimming. Default 20 KB, max 120 KB." })),
  offset: Type.Optional(Type.Number({ minimum: 1, description: "Range mode only: 1-indexed line number to start from, like read_many offset. Use returned nextOffset to continue a truncated log stream." })),
  limit: Type.Optional(Type.Number({ minimum: 1, description: "Range mode only: maximum lines per selected stream, like read_many limit. Omit only when the full remaining log output is actually needed." }))
}, { additionalProperties: false });

const CancelParams = Type.Object({
  jobId: AsyncJobIdSchema,
  signal: Type.Optional(Type.Union([Type.Literal("SIGTERM"), Type.Literal("SIGINT"), Type.Literal("SIGKILL")], { default: "SIGTERM", description: "Signal to send to the job process group." }))
}, { additionalProperties: false });

type StartInput = Static<typeof StartParams>;
type StatusInput = Static<typeof StatusParams>;
type ReadInput = Static<typeof ReadParams>;
type CancelInput = Static<typeof CancelParams>;

const ASYNC_SHELL_RUNTIME_HOLDER_KEY = Symbol.for("@akoumjian/pi-tools/async-shell-runtime");
const ASYNC_SHELL_RUNTIME_HOLDER_VERSION = 2;

type AsyncShellRuntimeHolder = {
  version: typeof ASYNC_SHELL_RUNTIME_HOLDER_VERSION;
  jobs: Map<string, JobRuntime>;
  activityListeners: Set<AsyncShellActivityListener>;
  pendingCompletionNotifications: Map<string, JobRuntime>;
  completionDeliveryBatches: Map<string, CompletionDeliveryBatch>;
  scheduledCompletionJobIds: Set<string>;
  completionRuntimes: Map<string, CompletionDeliveryRuntime>;
  retentionSnapshots: Map<string, AsyncShellRetentionState>;
  nextCompletionGeneration: number;
};

export function migrateAsyncShellRuntimeHolder(existingValue: unknown): AsyncShellRuntimeHolder {
  const existing = existingValue as Partial<Omit<AsyncShellRuntimeHolder, "version">> & { version?: number };
  if (
    existing === null ||
    typeof existing !== "object" ||
    (existing.version !== 1 && existing.version !== ASYNC_SHELL_RUNTIME_HOLDER_VERSION) ||
    !(existing.jobs instanceof Map) ||
    !(existing.activityListeners instanceof Set)
  ) {
    throw new Error(`Incompatible async-shell runtime holder for version ${ASYNC_SHELL_RUNTIME_HOLDER_VERSION}.`);
  }
  // Version 1 contained only jobs and activity listeners. Upgrade that object
  // in place so a compatible prior holder survives an uncached same-version
  // development reload. Version 2 fields are also initialized
  // defensively for the short-lived pre-release holder shape.
  existing.pendingCompletionNotifications ??= new Map<string, JobRuntime>();
  existing.completionDeliveryBatches ??= new Map<string, CompletionDeliveryBatch>();
  existing.scheduledCompletionJobIds ??= new Set<string>();
  existing.completionRuntimes ??= new Map<string, CompletionDeliveryRuntime>();
  existing.retentionSnapshots ??= new Map<string, AsyncShellRetentionState>();
  existing.nextCompletionGeneration ??= 0;
  for (const job of existing.jobs.values()) job.reportedInBand ??= false;
  if (
    !(existing.pendingCompletionNotifications instanceof Map) ||
    !(existing.completionDeliveryBatches instanceof Map) ||
    !(existing.scheduledCompletionJobIds instanceof Set) ||
    !(existing.completionRuntimes instanceof Map) ||
    !(existing.retentionSnapshots instanceof Map) ||
    typeof existing.nextCompletionGeneration !== "number"
  ) {
    throw new Error(`Incompatible async-shell runtime holder for version ${ASYNC_SHELL_RUNTIME_HOLDER_VERSION}.`);
  }
  existing.version = ASYNC_SHELL_RUNTIME_HOLDER_VERSION;
  return existing as AsyncShellRuntimeHolder;
}

function asyncShellRuntimeHolder(): AsyncShellRuntimeHolder {
  const existing = Reflect.get(globalThis, ASYNC_SHELL_RUNTIME_HOLDER_KEY);
  if (existing !== undefined) return migrateAsyncShellRuntimeHolder(existing);
  const created: AsyncShellRuntimeHolder = {
    version: ASYNC_SHELL_RUNTIME_HOLDER_VERSION,
    jobs: new Map<string, JobRuntime>(),
    activityListeners: new Set<AsyncShellActivityListener>(),
    pendingCompletionNotifications: new Map<string, JobRuntime>(),
    completionDeliveryBatches: new Map<string, CompletionDeliveryBatch>(),
    scheduledCompletionJobIds: new Set<string>(),
    completionRuntimes: new Map<string, CompletionDeliveryRuntime>(),
    retentionSnapshots: new Map<string, AsyncShellRetentionState>(),
    nextCompletionGeneration: 0
  };
  Reflect.set(globalThis, ASYNC_SHELL_RUNTIME_HOLDER_KEY, created);
  return created;
}

const asyncShellRuntime = asyncShellRuntimeHolder();
const jobs = asyncShellRuntime.jobs;
const asyncShellActivityListeners = asyncShellRuntime.activityListeners;
const pendingCompletionNotifications = asyncShellRuntime.pendingCompletionNotifications;
const completionDeliveryBatches = asyncShellRuntime.completionDeliveryBatches;
const scheduledCompletionJobIds = asyncShellRuntime.scheduledCompletionJobIds;
const retentionSnapshots = asyncShellRuntime.retentionSnapshots;

export function subscribeAsyncShellActivity(listener: AsyncShellActivityListener): () => void {
  asyncShellActivityListeners.add(listener);
  return () => asyncShellActivityListeners.delete(listener);
}

function notifyAsyncShellActivity(): void {
  for (const listener of asyncShellActivityListeners) {
    try {
      listener();
    } catch {
      // Activity display is observational and must never affect job lifecycle.
    }
  }
}


export function getAsyncShellCompletionBarrier(
  context: Pick<ExtensionContext, "cwd" | "sessionManager">,
  startedAtMs: number
): AsyncShellCompletionBarrier {
  const sessionId = context.sessionManager.getSessionId();
  const jobIds = Array.from(jobs.values())
    .filter((job) =>
      job.originProjectCwd === context.cwd &&
      job.originSessionId === sessionId &&
      Date.parse(job.startedAt) >= startedAtMs &&
      isAsyncShellCompletionBarrierTarget(job)
    )
    .map((job) => job.jobId);
  return { jobIds };
}

export function hasPendingAsyncShellCompletionFollowUpForOwner(owner: AsyncShellJobOwner): boolean { return Array.from(jobs.values()).some((job) => sameJobOwner(job.owner, owner) && isAsyncShellCompletionBarrierTarget(job)); }

export function isAsyncShellCompletionBarrierTarget(target: {
  status: JobStatus;
  notifyOnExit: boolean;
  completionNotified: boolean;
  completionFollowUpQueued: boolean;
  reportedInBand?: boolean;
}): boolean {
  return target.reportedInBand !== true && target.notifyOnExit && (!target.completionNotified || target.completionFollowUpQueued);
}

export default function asyncShellExtension(api: ExtensionAPI): void {
  const completionRuntime: CompletionDeliveryRuntime = {
    active: false,
    generation: 0
  };
  let unsubscribeActivity: (() => void) | undefined;

  api.on("session_start", (_event, context) => {
    bindCompletionRuntime(api, completionRuntime, context);
    unsubscribeActivity?.();
    unsubscribeActivity = undefined;
    if (context.mode !== "tui" || !context.hasUI) return;
    unsubscribeActivity = subscribeAsyncShellActivity(() => updateAsyncShellActivityStatus(context));
    updateAsyncShellActivityStatus(context);
  });
  api.on("input", (_event, context) => {
    // Pi 0.84.4 has no extension theme-change event. Re-render from the current
    // theme at the next submitted input as well as every shell lifecycle event.
    updateAsyncShellActivityStatus(context);
  });

  registerCommandWithAliases(
    api,
    "async:status",
    {
      description: "Show async-shell job storage and recent job diagnostics",
      handler: async (_args, context) => {
        context.ui.notify(buildLatestAsyncShellStatusText(context), "info");
      }
    },
    []
  );

  registerCommandWithAliases(
    api,
    "async:prune",
    {
      description: "Inspect retention inventory or preview, prune, and recover exact async-shell storage targets",
      handler: async (args, context) => {
        await handleAsyncShellPruneCommand(context, args);
      }
    },
    []
  );

  registerCommandWithAliases(
    api,
    "async:view",
    {
      description: "View live or historical async-shell stdout/stderr in a bounded read-only TUI",
      handler: async (args, context) => {
        await handleAsyncShellViewerCommand(context, args);
      }
    },
    []
  );

  api.registerMessageRenderer("async-shell", (message, options, theme) => {
    return renderAsyncShellMessage(message.details, options, theme);
  });

  api.on("message_end", (event, context) => {
    acknowledgeCompletionMessage(event.message, context);
    if (event.message.role === "user") {
      flushCompletionNotificationBatch(completionRuntime, { allowActive: true });
    }
  });
  api.on("turn_end", () => {
    flushCompletionNotificationBatch(completionRuntime, { allowActive: true });
  });
  api.on("agent_end", () => {
    scheduleCompletionBatchFlush(completionRuntime);
  });
  api.on("session_shutdown", async (_event, context) => {
    if (context.mode === "tui" && context.hasUI && typeof context.ui?.setStatus === "function") context.ui.setStatus(ASYNC_SHELL_ACTIVITY_STATUS_KEY, undefined);
    unsubscribeActivity?.();
    unsubscribeActivity = undefined;
    detachCompletionRuntime(completionRuntime);
    const owner = workerOwnerFromEnvironment();
    if (owner) await cancelAsyncShellJobsForOwner(owner);
  });

  api.registerTool(defineTool({
    name: "shell_start",
    label: "Async Shell Start",
    description: [
      "Use shell_start for shell commands. Pass inputs as commands: [...].",
      "Start independent shell work together in one commands list instead of making serial shell_start calls; split into separate calls only when commands depend on previous output, must run in order, or are not safe to run concurrently.",
      "Each command item must include its own command and cwd, and starts as a durable async job with its own jobId, status, cwd, stdout_log, stderr_log, and output byte counts. Standard input is ignored, so do not use shell_start for interactive commands.",
      "Results are grouped per job; shell_start does not return stdout/stderr samples. A single shell_start call accepts at most 12 commands.",
      `shell_start waits only for a fixed ${START_WAIT_FOR_COMPLETION_SECONDS}s grace period: jobs that finish quickly return status/log metadata in-band; unfinished jobs continue in the background and, by default, append completion notices when they exit.`,
      "In-band shell_start results include compact job fields plus stdout_log/stderr_log paths only. Completion notices are short result notices with log paths, batched into history/TUI, then the host triggers one assistant turn for each flushed batch; use shell_read mode='tail' for recent output, shell_read mode='range' for exact line ranges, or search_many/read_many on log paths for targeted output.",
      "Continue useful work while jobs run. If there is no useful work, stop after reporting that jobs are running; completion notices will appear in history and resume the agent. Do not poll or wait.",
      "Per-command notifyOnExit defaults to true. Use completionDelivery:steer to get results as soon as they are ready. Use completionDelivery:followUp for lower-priority tasks that should be investigated after other work is finished.",
      "Use shell_status to inspect jobs and shell_read to read stdout/stderr. Prefer shell_read mode='tail' after a result/notification or for progress/failure summaries; use shell_read mode='range' only when you know line numbers, are continuing nextOffset, or searched log paths first. Use search_many/read_many on stdout_log/stderr_log for targeted file inspection. Do not use status/read for polling."
    ].join(" "),
    promptSnippet: "Run shell commands as durable async jobs. Start independent shell work together in one commands list, keep doing useful work, and rely on per-job completion notices instead of polling.",
    promptGuidelines: [
      "shell_start use: Use shell_start for shell commands instead of bash. Prefer search_many for normal code/file discovery; use custom rg --files, rg -n, git grep -n, or bounded find shell inspection only when needed.",
      inputJsonSchemaGuideline("shell_start", StartParams),
      outputJsonSchemaGuideline("shell_start", RetainedToolOutputSchemas.shell_start),
      `shell_start constraints: Continue useful work while jobs run; otherwise report that they are running and let the completion batch resume the agent. Do not poll or wait, do not repeatedly call status/read, and do not paste raw shell output unless explicitly requested. Set notifyOnExit:false only when completion is unimportant. After the fixed ${START_WAIT_FOR_COMPLETION_SECONDS}s grace, unfinished jobs continue and notify by default. Only result content is provider-visible; details are internal, and thrown errors use the host's out-of-band error result.`
    ],
    parameters: StartParams,
    executionMode: "parallel",
    renderShell: "self",
    async execute(_toolCallId, params, signal, onUpdate, context): Promise<AgentToolResult<StartDetails>> {
      return startJobs(api, context, params, onUpdate, signal, completionRuntime);
    },
    renderCall(args, theme) {
      return renderShellStartCall(args, theme);
    },
    renderResult(result, options, theme, context) {
      return renderShellStartResult(result, options, theme, context);
    }
  }));

  api.registerTool(defineTool({
    name: "shell_status",
    label: "Async Shell Status",
    description: "Get async shell job status. Pass jobId for one job; omit jobId to list active and recent jobs. Use shell_status for job metadata/health, not routine output reading. Single-job results include job metadata, stdout_log/stderr_log paths, and a small diagnostic tail; prefer shell_read mode='tail' for recent stdout/stderr, shell_read mode='range' for exact line ranges/nextOffset continuation, or search_many/read_many on log paths for targeted file inspection.",
    promptSnippet: "Inspect async job metadata/health by jobId or list active/recent jobs; use shell_read, not shell_status, for output.",
    promptGuidelines: [
      "shell_status use: Use shell_status for specific async job metadata/health or to list active/recent jobs; use shell_read for stdout/stderr content.",
      inputJsonSchemaGuideline("shell_status", StatusParams),
      outputJsonSchemaGuideline("shell_status", RetainedToolOutputSchemas.shell_status),
      "shell_status constraints: Do not poll shell_status. Call it only after a result/notification or when inspection of a specific active job is necessary. Only result content is provider-visible; details are internal, and thrown errors use the host's out-of-band error result."
    ],
    parameters: StatusParams,
    executionMode: "parallel",
    renderShell: "self",
    async execute(_toolCallId, params: StatusInput, signal, _onUpdate, context): Promise<AgentToolResult<JobSummaryDetails | JobListDetails>> {
      throwIfAborted(signal);
      if (params.jobId === undefined) {
        const hadSnapshot = latestAsyncShellRetentionSnapshot(context) !== undefined;
        const jobsList = await listJobs(context, params.limit ?? 20);
        const retentionError = retentionState(context).state.lastError;
        return {
          content: [{ type: "text", text: formatJobList(jobsList, !hadSnapshot, retentionError) }],
          details: { jobs: jobsList }
        };
      }

      const job = requireJob(context, params.jobId);
      return jobResult(job, "Job status", params.tailLines ?? SHELL_STATUS_DEFAULT_TAIL_LINES);
    },
    renderCall(args, theme) {
      if (args.jobId === undefined) {
        return new Text(claudeToolCall("Status", `last ${args.limit ?? 20}`, theme), 0, 0);
      }
      return renderJobCall("Status", args.jobId, theme);
    },
    renderResult(result, options, theme, context) {
      return renderShellStatusResult(result, options, theme, context);
    }
  }));

  api.registerTool(defineTool({
    name: "shell_read",
    label: "Async Shell Read",
    description: "Read async shell stdout/stderr logs by jobId. Use mode='tail' (default) for recent output after shell_start results or completion notices. Use mode='range' for exact read_many-style line ranges, when continuing with nextOffset, or after search_many finds log matches. Choose stream='stdout' or 'stderr', or omit stream to read both selected streams. Tail mode accepts lines/maxChars; range mode accepts offset/limit. Internal details identify the job, selected streams, log paths, mode, request bounds, and previews.",
    promptSnippet: "Read async stdout/stderr by jobId with tail mode for recent output or range mode for exact lines and continuation.",
    promptGuidelines: [
      "shell_read use: Use shell_read for async job stdout/stderr after a start result, completion notice, targeted log search, or when specific active-job output is necessary; use shell_status only for metadata/health.",
      inputJsonSchemaGuideline("shell_read", ReadParams),
      outputJsonSchemaGuideline("shell_read", RetainedToolOutputSchemas.shell_read),
      "shell_read constraints: Do not poll or repeatedly reread unchanged output. Use search_many/read_many on stdout_log/stderr_log first when targeted inspection is more efficient. Stream text is provider-visible in content and omitted from internal details; thrown errors use the host's out-of-band error result."
    ],
    parameters: ReadParams,
    executionMode: "parallel",
    renderShell: "self",
    async execute(_toolCallId, params: ReadInput, signal, _onUpdate, context): Promise<AgentToolResult<ShellReadDetails>> {
      throwIfAborted(signal);
      const job = requireJob(context, params.jobId);
      acknowledgeObservedJobCompletion(job);
      return shellReadResult(job, params);
    },
    renderCall(args, theme) {
      return renderShellReadCall(args, theme);
    },
    renderResult(result, options, theme, context) {
      return renderShellReadResult(result, options, theme, context);
    }
  }));

  api.registerTool(defineTool({
    name: "shell_cancel",
    label: "Async Shell Cancel",
    description: "Cancel one async shell job by jobId using SIGTERM, SIGINT, or SIGKILL. The immediate result includes the updated job metadata and bounded stdout/stderr tails.",
    promptSnippet: "Stop an active async job by jobId with SIGTERM, SIGINT, or SIGKILL and return its updated job summary.",
    promptGuidelines: [
      "shell_cancel use: Use shell_cancel only to stop an active async job started by shell_start.",
      inputJsonSchemaGuideline("shell_cancel", CancelParams),
      outputJsonSchemaGuideline("shell_cancel", RetainedToolOutputSchemas.shell_cancel),
      "shell_cancel constraints: Prefer SIGTERM unless a stronger signal is necessary; do not call shell_cancel for jobs that already exited. The immediate result may still report running. Only result content is provider-visible; details are internal, and thrown errors use the host's out-of-band error result."
    ],
    parameters: CancelParams,
    executionMode: "parallel",
    renderShell: "self",
    async execute(_toolCallId, params, signal, _onUpdate, context): Promise<AgentToolResult<JobSummaryDetails>> {
      throwIfAborted(signal);
      const job = requireActiveJob(context, params.jobId);
      cancelJob(job, params.signal ?? "SIGTERM");
      return jobResult(job, "Cancellation requested", 80);
    },
    renderCall(args, theme) {
      return new Text(claudeToolCall("Cancel", `${shortDisplayId(args.jobId)} ${args.signal ?? "SIGTERM"}`, theme), 0, 0);
    },
    renderResult(result, options, theme, context) {
      return renderJobSummaryResult(result, options, theme, context, "cancel requested");
    }
  }));

}

async function startJobs(
  api: ExtensionAPI,
  context: ExtensionContext,
  input: StartInput,
  onUpdate: StartUpdate | undefined,
  signal: AbortSignal | undefined,
  completionRuntime: CompletionDeliveryRuntime
): Promise<AgentToolResult<StartDetails>> {
  throwIfAborted(signal);
  assertWorkerRunAcceptsSideEffects();
  if (
    !completionRuntime.active ||
    completionRuntime.api !== api ||
    completionRuntime.sessionId !== context.sessionManager.getSessionId() ||
    completionRuntime.projectCwd !== context.cwd
  ) {
    bindCompletionRuntime(api, completionRuntime, context);
  }
  const specs = normalizeCommandSpecs(input);

  const runtimes: JobRuntime[] = [];
  try {
    for (const spec of specs) {
      runtimes.push(startJob(api, context, {
        command: spec.command,
        cwd: spec.cwd,
        job_name: spec.job_name,
        shell: spec.shell,
        notifyOnExit: spec.notifyOnExit ?? true,
        completionDelivery: resolveCompletionDelivery(spec.completionDelivery),
        completionRuntime
      }));
    }
  } catch (error) {
    releaseStartResultBarriers(api, runtimes);
    const startedIds = runtimes.map((job) => job.jobId);
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${message}${startedIds.length > 0 ? `; already-started async job IDs: ${startedIds.join(", ")}` : ""}`, { cause: error });
  }

  try {
    onUpdate?.(partialStartResult(runtimes));
    await waitForJobsWithUpdates(runtimes, secondsToMilliseconds(START_WAIT_FOR_COMPLETION_SECONDS), onUpdate, signal);
  } finally {
    finishStartGracePeriod(runtimes);
  }
  return startResult(runtimes);
}

function startJob(
  api: ExtensionAPI,
  context: ExtensionContext,
  input: StartManagedAsyncJobInput & {
    notifyOnExit: boolean;
    completionDelivery?: CompletionDelivery;
    completionRuntime?: CompletionDeliveryRuntime;
    showInActivity?: boolean;
  }
): JobRuntime {
  const cwd = resolveCwd(context, input.cwd);
  const owner = workerOwnerFromEnvironment();
  const shell = input.shell?.trim() || (owner ? "/bin/bash" : process.env.SHELL || "/bin/zsh");
  const jobId = input.jobId ?? createAsyncJobId();
  assertValidAsyncJobId(jobId);
  const root = input.jobRoot === undefined ? jobsRoot(context.cwd) : path.resolve(input.jobRoot);
  const jobsDirectory = path.join(root, "jobs");
  const logDir = path.join(jobsDirectory, jobId);
  if (jobs.has(jobId) || existsSync(logDir)) throw new Error(`Async shell job directory already exists: ${jobId}`);
  const pendingLogDir = path.join(jobsDirectory, `.pending-${jobId}-${randomUUID()}`);
  const processToken = input.processToken ?? (owner ? randomUUID() : undefined);
  if (processToken !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(processToken)) throw new Error("Managed async job processToken must be a UUID.");
  const executable = input.executable ?? shell;
  const args = input.args ?? (owner ? managedWorkerShellArgs(executable, input.command) : ["-lc", input.command]);
  const processEnvironment = processToken
    ? { ...(input.env ?? process.env), PI_WORKER_JOB_TOKEN: processToken }
    : input.env ?? process.env;
  const processInput: { executable: string; args: string[]; env: NodeJS.ProcessEnv; hostCwd?: string; cancellationEffect?: (signal: NodeJS.Signals) => void } = owner
    ? prepareManagedWorkerProcess({
        jobId,
        cwd,
        executable,
        args,
        env: processEnvironment,
        workspaceRoot: workerWorkspaceRoot(context)
      })
    : { executable, args, env: processEnvironment };

  mkdirSync(pendingLogDir, { recursive: true });

  const startedAtMs = Date.now();
  const job = createJobMeta({
    jobId,
    job_name: input.job_name,
    command: input.command,
    cwd,
    shell,
    logDir,
    startedAtMs,
    notifyOnExit: input.notifyOnExit ?? true,
    owner,
    managedBy: input.managedBy,
    processToken
  });
  const routedCompletionClaim = input.notifyOnExit
    ? claimRoutedAsyncCompletion({
        piSessionId: context.sessionManager.getSessionId(),
        source: "shell",
        id: jobId
      })
    : undefined;

  let child: ChildProcess;
  try {
    child = spawnAsyncJobProcess({
      executable: processInput.executable,
      args: processInput.args,
      cwd: processInput.hostCwd ?? cwd,
      env: processInput.env,
      stdoutLog: path.join(pendingLogDir, "stdout.log"),
      stderrLog: path.join(pendingLogDir, "stderr.log")
    });
  } catch (error) {
    routedCompletionClaim?.release();
    rmSync(pendingLogDir, { recursive: true, force: true });
    throw error;
  }

  const pid = child.pid;
  const failedBeforeSpawn = pid === undefined;
  const runtime: JobRuntime = {
    ...job,
    ...(failedBeforeSpawn
      ? {
          status: "failed" as const,
          endedAt: new Date().toISOString(),
          durationMs: Date.now() - startedAtMs,
          error: `Unable to spawn async job process: ${processInput.executable} did not receive a process id.`
        }
      : {}),
    process: child,
    waiters: [],
    activeWaiters: 0,
    startResultPending: true,
    cancelRequested: false,
    originProjectCwd: context.cwd,
    originSessionId: context.sessionManager.getSessionId(),
    completionDelivery: resolveCompletionDelivery(input.completionDelivery),
    completionRuntime: input.completionRuntime ?? completionRuntimeForJob(api, context),
    completionFollowUpQueued: false,
    settleProcessGroup: input.settleProcessGroup ?? false,
    showInActivity: input.showInActivity ?? true,
    pendingLogDir,
    cancellationEffect: processInput.cancellationEffect,
    routedCompletionClaim,
    pid
  };

  child.on("error", (error) => {
    if (failedBeforeSpawn) {
      runtime.error = runtime.error ? `${runtime.error}; ${error.message}` : error.message;
      try {
        writeMeta(runtime);
      } catch (cause) {
        const persistenceError = `Terminal metadata persistence failed: ${cause instanceof Error ? cause.message : String(cause)}`;
        runtime.error = `${runtime.error}; ${persistenceError}`;
      }
      try { notifyAsyncShellActivity(); } catch {}
      return;
    }
    finalizeJob(api, runtime, "failed", undefined, undefined, error.message);
  });
  child.on("close", (code, signal) => {
    if (!failedBeforeSpawn) finalizeJobAfterProcessGroupExit(api, runtime, code, signal);
  });
  jobs.set(jobId, runtime);
  try {
    if (!failedBeforeSpawn) input.persistSpawnedMetadata?.(runtime);
    writeMeta(runtime);
  } catch (cause) {
    runtime.startupError = `Unable to persist spawned async job metadata: ${cause instanceof Error ? cause.message : String(cause)}`;
    runtime.notifyOnExit = false;
    releaseRoutedCompletion(runtime);
    if (failedBeforeSpawn) runtime.error = runtime.error ? `${runtime.error}; ${runtime.startupError}` : runtime.startupError;
    if (!failedBeforeSpawn) {
      try {
        signalAsyncJobExecution(runtime.pid, runtime.processToken, "SIGKILL");
      } catch {}
      finalizeJob(api, runtime, "failed", null, null, runtime.startupError);
    }
  }
  notifyAsyncShellActivity();
  child.unref();

  return runtime;
}

export function startManagedAsyncJob(
  api: ExtensionAPI,
  context: ExtensionContext,
  input: StartManagedAsyncJobInput
): ManagedAsyncJobHandle {
  const runtime = startJob(api, context, {
    ...input,
    notifyOnExit: input.notifyOnExit ?? false,
    showInActivity: false
  });
  runtime.startResultPending = false;
  return {
    jobId: runtime.jobId,
    completion: waitForManagedJobCompletion(runtime),
    snapshot: () => publicJob(runtime),
    cancel: (signal = "SIGTERM") => cancelJob(runtime, signal)
  };
}

function waitForManagedJobCompletion(job: JobRuntime): Promise<JobMeta> {
  if (isTerminal(job.status)) return Promise.resolve(publicJob(job));
  return new Promise((resolve) => {
    job.waiters.push(() => resolve(publicJob(job)));
  });
}

export function activeAsyncShellJobCount(
  context: Pick<ExtensionContext, "cwd" | "sessionManager">
): number {
  const sessionId = context.sessionManager.getSessionId();
  if (!sessionId) return 0;
  return Array.from(jobs.values()).filter((job) =>
    job.showInActivity &&
    !isTerminal(job.status) &&
    job.originSessionId === sessionId &&
    isJobInContext(context, job)
  ).length;
}

export function renderAsyncShellActivityStatus(count: number, theme: Pick<Theme, "fg">): string | undefined {
  if (count <= 0) return undefined;
  return theme.fg("warning", `sh${count}`);
}

function updateAsyncShellActivityStatus(context: ExtensionContext): void {
  if (context.mode !== "tui" || !context.hasUI || typeof context.ui?.setStatus !== "function" || !context.ui.theme) return;
  context.ui.setStatus(
    ASYNC_SHELL_ACTIVITY_STATUS_KEY,
    renderAsyncShellActivityStatus(activeAsyncShellJobCount(context), context.ui.theme)
  );
}

export function activeAsyncShellJobsForOwner(owner: AsyncShellJobOwner): JobMeta[] {
  return Array.from(jobs.values())
    .filter((job) => !isTerminal(job.status) && sameJobOwner(job.owner, owner))
    .map(publicJob);
}

export function unsettledAsyncShellJobsForOwner(owner: AsyncShellJobOwner): JobMeta[] {
  return Array.from(jobs.values())
    .filter((job) => sameJobOwner(job.owner, owner))
    .filter((job) => !isTerminal(job.status) || (job.notifyOnExit && !job.completionNotified))
    .map(publicJob);
}

export function unsettledPersistedAsyncShellJobsForOwner(
  asyncJobRoot: string,
  owner: AsyncShellJobOwner
): JobMeta[] {
  const jobsDirectory = path.join(path.resolve(asyncJobRoot), "jobs");
  if (!existsSync(jobsDirectory)) return [];
  return readdirSync(jobsDirectory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && isValidAsyncJobId(entry.name))
    .map((entry) => readStrictWorkerJobMeta(jobsDirectory, entry.name) as JobMeta)
    .filter((job) => sameJobOwner(job.owner, owner))
    .filter((job) => !workerJobIsSettled(job));
}

export function sealAsyncShellCompletionForOwner(owner: AsyncShellJobOwner): void {
  for (const job of jobs.values()) { if (!sameJobOwner(job.owner, owner)) continue; job.notifyOnExit = false; job.completionNotified = true; job.completionFollowUpQueued = false; pendingCompletionNotifications.delete(job.jobId); writeMeta(job); }
  notifyAsyncShellActivity();
}

export async function cancelAsyncShellJobsForOwner(
  owner: AsyncShellJobOwner,
  signal: NodeJS.Signals = "SIGTERM",
  graceMs = 2_000
): Promise<JobMeta[]> {
  const owned = Array.from(jobs.values()).filter((job) => !isTerminal(job.status) && sameJobOwner(job.owner, owner));
  for (const job of owned) cancelJob(job, signal);
  const settled = await Promise.all(owned.map((job) => waitForJob(job, graceMs)));
  for (let index = 0; index < owned.length; index += 1) {
    const job = owned[index];
    if (!settled[index] && !isTerminal(job.status)) cancelJob(job, "SIGKILL");
  }
  await Promise.all(owned.map((job) => waitForManagedJobCompletion(job)));
  return owned.map(publicJob);
}

export async function cancelPersistedAsyncShellJobsForOwner(
  asyncJobRoot: string,
  owner: AsyncShellJobOwner,
  graceMs = 2_000
): Promise<JobMeta[]> {
  const jobsDirectory = path.join(path.resolve(asyncJobRoot), "jobs");
  if (!existsSync(jobsDirectory)) return [];
  const candidates = readdirSync(jobsDirectory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && isValidAsyncJobId(entry.name))
    .map((entry) => readMetaFile(path.join(jobsDirectory, entry.name, "meta.json"), jobsDirectory, entry.name))
    .filter((job): job is JobMeta => job !== undefined && sameJobOwner(job.owner, owner))
    .filter((job) => !isTerminal(job.status));
  const unverifiable = candidates.filter((job) => !job.processToken);
  if (unverifiable.length > 0) {
    throw new Error(`Worker-owned async-shell jobs lack ownership tokens: ${unverifiable.map((job) => job.jobId).join(", ")}.`);
  }
  const owned = candidates.filter((job) => isAsyncJobExecutionAlive(job.pid, job.processToken));
  for (const job of owned) signalPersistedJob(job, "SIGTERM");
  await waitForPersistedJobGroups(owned, graceMs);
  for (const job of owned.filter((candidate) => isAsyncJobExecutionAlive(candidate.pid, candidate.processToken))) {
    signalPersistedJob(job, "SIGKILL");
  }
  await waitForPersistedJobGroups(owned, 2_000);
  const survivors = owned.filter((job) => isAsyncJobExecutionAlive(job.pid, job.processToken));
  if (survivors.length > 0) {
    throw new Error(`Worker-owned async-shell process groups survived cancellation: ${survivors.map((job) => job.jobId).join(", ")}.`);
  }
  const endedAt = new Date().toISOString();
  for (const job of candidates) {
    const updated: JobMeta = {
      ...job,
      status: "cancelled",
      endedAt,
      durationMs: Date.parse(endedAt) - Date.parse(job.startedAt),
      signal: "SIGKILL",
      notifyOnExit: false,
      completionNotified: true,
      outputBytes: asyncJobOutputBytes(job.stdoutLog, job.stderrLog)
    };
    writeMeta(updated);
  }
  return candidates.map((job) => ({ ...job, status: "cancelled", endedAt, notifyOnExit: false, completionNotified: true }));
}


export async function reconcileTerminatedPersistedAsyncShellJobsForOwner(
  asyncJobRoot: string,
  owner: AsyncShellJobOwner,
  graceMs = 2_000
): Promise<JobMeta[]> {
  const jobsDirectory = path.join(path.resolve(asyncJobRoot), "jobs");
  if (!existsSync(jobsDirectory)) return [];
  const candidates = readdirSync(jobsDirectory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && isValidAsyncJobId(entry.name))
    .map((entry) => readMetaFile(path.join(jobsDirectory, entry.name, "meta.json"), jobsDirectory, entry.name))
    .filter((job): job is JobMeta => job !== undefined && sameJobOwner(job.owner, owner))
    .filter((job) => !isTerminal(job.status));
  const unverifiable = candidates.filter((job) => !job.processToken);
  if (unverifiable.length) throw new Error(`Worker-owned async-shell jobs lack ownership tokens: ${unverifiable.map((job) => job.jobId).join(", ")}.`);
  await waitForPersistedJobGroups(candidates, graceMs);
  const survivors = candidates.filter((job) => isAsyncJobExecutionAlive(job.pid, job.processToken));
  if (survivors.length) throw new Error(`Worker-owned async-shell process groups remain alive after the worker boundary exited: ${survivors.map((job) => job.jobId).join(", ")}.`);
  const endedAt = new Date().toISOString();
  for (const job of candidates) {
    const updated: JobMeta = { ...job, status: "cancelled", endedAt, durationMs: Date.parse(endedAt) - Date.parse(job.startedAt), notifyOnExit: false, completionNotified: true, outputBytes: asyncJobOutputBytes(job.stdoutLog, job.stderrLog) };
    writeMeta(updated);
  }
  return candidates.map((job) => ({ ...job, status: "cancelled", endedAt, notifyOnExit: false, completionNotified: true }));
}

function signalPersistedJob(job: JobMeta, signal: NodeJS.Signals): void {
  signalAsyncJobExecution(job.pid, job.processToken, signal);
}

async function waitForPersistedJobGroups(jobsToWait: JobMeta[], timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (jobsToWait.some((job) => isAsyncJobExecutionAlive(job.pid, job.processToken)) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function finalizeJobAfterProcessGroupExit(
  api: ExtensionAPI,
  job: JobRuntime,
  exitCode: number | null,
  signal: NodeJS.Signals | null
): void {
  const finish = () => {
    const status = job.startupError ? "failed" : job.cancelRequested ? "cancelled" : exitCode === 0 ? "exited" : "failed";
    finalizeJob(api, job, status, exitCode, signal, job.startupError);
  };
  if ((!job.owner && !job.settleProcessGroup) || !isAsyncJobExecutionAlive(job.pid, job.processToken)) {
    finish();
    return;
  }
  const monitor = setInterval(() => {
    if (isAsyncJobExecutionAlive(job.pid, job.processToken)) return;
    clearInterval(monitor);
    job.groupMonitor = undefined;
    finish();
  }, 50);
  job.groupMonitor = monitor;
  if (!job.owner && !job.settleProcessGroup && !job.cancelRequested) monitor.unref();
}

function createJobMeta(input: {
  jobId: string;
  job_name?: string;
  command: string;
  cwd: string;
  shell: string;
  logDir: string;
  startedAtMs: number;
  notifyOnExit: boolean;
  owner?: AsyncShellJobOwner;
  managedBy?: AsyncShellManagedBy;
  processToken?: string;
}): JobMeta {
  return {
    jobId: input.jobId,
    job_name: input.job_name,
    command: input.command,
    cwd: input.cwd,
    shell: input.shell,
    status: "running",
    startedAt: new Date(input.startedAtMs).toISOString(),
    notifyOnExit: input.notifyOnExit,
    completionNotified: false,
    reportedInBand: false,
    owner: input.owner,
    managedBy: input.managedBy,
    processToken: input.processToken,
    logDir: input.logDir,
    stdoutLog: path.join(input.logDir, "stdout.log"),
    stderrLog: path.join(input.logDir, "stderr.log"),
    outputBytes: {
      stdout: 0,
      stderr: 0
    }
  };
}

function finalizeJob(
  api: ExtensionAPI,
  job: JobRuntime,
  status: JobStatus,
  exitCode: number | null | undefined,
  signal: NodeJS.Signals | null | undefined,
  error?: string
): void {
  if (isTerminal(job.status)) return;

  const endedAtMs = Date.now();
  job.status = status;
  job.endedAt = new Date(endedAtMs).toISOString();
  job.durationMs = endedAtMs - Date.parse(job.startedAt);
  job.exitCode = exitCode;
  job.signal = signal;
  if (error !== undefined && !job.error?.includes(error)) job.error = job.error ? `${job.error}; ${error}` : error;

  try {
    job.outputBytes = asyncJobOutputBytes(job.stdoutLog, job.stderrLog);
    writeMeta(job);
  } catch (cause) {
    const persistenceError = `Terminal metadata persistence failed: ${cause instanceof Error ? cause.message : String(cause)}`;
    job.status = "failed";
    job.error = job.error ? `${job.error}; ${persistenceError}` : persistenceError;
    // A transient first failure may still permit a truthful failed record. A
    // persistent filesystem failure remains represented by the in-memory
    // result; it must never prevent waiters or the interactive host settling.
    try {
      job.outputBytes = asyncJobOutputBytes(job.stdoutLog, job.stderrLog);
      writeMeta(job);
    } catch {}
  }

  try { notifyAsyncShellActivity(); } catch {}
  for (const resolve of job.waiters.splice(0)) {
    try { resolve(); } catch {}
  }
  scheduleCompletionNotification(api, job);
}

function scheduleCompletionNotification(api: ExtensionAPI, job: JobRuntime): void {
  scheduleCompletionFollowUp(job, {
    isReady: () => (job.completionRuntime.active || job.routedCompletionClaim !== undefined) && !job.startResultPending && job.activeWaiters === 0,
    queue: () => queueCompletionNotification(api, job)
  });
}

function scheduleCompletionFollowUp(target: CompletionNotificationTarget, options: CompletionNotificationOptions): void {
  const scheduledJobId = "jobId" in target && typeof target.jobId === "string" ? target.jobId : undefined;
  if (!target.notifyOnExit || target.completionNotified || target.reportedInBand || (scheduledJobId !== undefined && scheduledCompletionJobIds.has(scheduledJobId))) {
    return;
  }

  if (scheduledJobId !== undefined) scheduledCompletionJobIds.add(scheduledJobId);
  setTimeout(() => {
    if (scheduledJobId !== undefined) scheduledCompletionJobIds.delete(scheduledJobId);

    // The timer intentionally runs after waiter promises and shell_start's
    // finishStartGracePeriod() continuation have had a chance to suppress an
    // in-band result. The inner latch check is still required because multiple
    // job finalizers can schedule work before any timer callback runs.
    if (target.completionNotified || target.reportedInBand || !target.notifyOnExit || !options.isReady()) {
      return;
    }

    options.queue();
  }, 0);
}

function queueCompletionNotification(_api: ExtensionAPI, job: JobRuntime): void {
  if (job.completionNotified || job.reportedInBand || !job.notifyOnExit) {
    releaseRoutedCompletion(job);
    return;
  }
  completeRoutedShellCompletion(job);
  if (!job.completionRuntime.active) return;
  pendingCompletionNotifications.set(job.jobId, job);
  scheduleCompletionBatchFlush(job.completionRuntime);
}

function scheduleCompletionBatchFlush(runtime: CompletionDeliveryRuntime): void {
  if (!runtime.active || runtime.api === undefined || runtime.context === undefined || runtime.batchFlushTimer !== undefined) return;
  const generation = runtime.generation;
  runtime.batchFlushTimer = setTimeout(() => {
    runtime.batchFlushTimer = undefined;
    if (!runtime.active || runtime.generation !== generation) return;
    flushCompletionNotificationBatch(runtime, { allowActive: false });
  }, COMPLETION_BATCH_FLUSH_DELAY_MS);
}

function flushCompletionNotificationBatch(runtime: CompletionDeliveryRuntime, options: { allowActive: boolean }): void {
  const api = runtime.api;
  const context = runtime.context;
  if (!runtime.active || api === undefined || context === undefined || pendingCompletionNotifications.size === 0) return;
  if (!options.allowActive && !context.isIdle()) return;
  const sessionId = context.sessionId();
  if (!sessionId || runtime.sessionId !== sessionId) return;
  for (const [jobId, job] of pendingCompletionNotifications) {
    if (job.reportedInBand || !job.notifyOnExit) pendingCompletionNotifications.delete(jobId);
  }
  const eligible = Array.from(pendingCompletionNotifications.values()).filter((job) =>
    job.completionRuntime === runtime &&
    job.originSessionId === sessionId &&
    !job.completionNotified &&
    !job.completionFollowUpQueued &&
    !job.reportedInBand &&
    job.notifyOnExit
  );
  const byMode = new Map<CompletionDelivery, JobRuntime[]>();
  for (const job of eligible) {
    byMode.set(job.completionDelivery, [...(byMode.get(job.completionDelivery) ?? []), job]);
  }
  for (const [mode, groupedJobs] of byMode) {
    const deliveryId = `async-shell:${randomUUID()}`;
    const batch: CompletionDeliveryBatch = {
      deliveryId,
      originSessionId: sessionId,
      jobIds: new Set(groupedJobs.map((job) => job.jobId))
    };
    completionDeliveryBatches.set(deliveryId, batch);
    for (const job of groupedJobs) job.completionFollowUpQueued = true;
    const completedJobs = groupedJobs.map(publicJob);
    const deliveryDetails = completedJobs.length === 1
      ? { ...completedJobs[0], deliveryId, originSessionId: sessionId }
      : { jobs: completedJobs, deliveryId, originSessionId: sessionId };

    try {
      api.sendMessage(
        {
          customType: "async-shell",
          content: formatCompletionBatchMessage(completedJobs),
          display: true,
          details: deliveryDetails
        },
        { triggerTurn: true, deliverAs: mode }
      );
    } catch {
      completionDeliveryBatches.delete(deliveryId);
      for (const job of groupedJobs) job.completionFollowUpQueued = false;
    }
  }
}

function acknowledgeCompletionMessage(message: unknown, context: ExtensionContext): void {
  if (!isRecord(message) || message.role !== "custom" || message.customType !== "async-shell") return;
  const details = message.details;
  if (!isRecord(details) || typeof details.deliveryId !== "string") return;
  const batch = completionDeliveryBatches.get(details.deliveryId);
  if (
    !batch ||
    batch.originSessionId !== context.sessionManager.getSessionId() ||
    details.originSessionId !== batch.originSessionId
  ) return;
  acknowledgeCompletionBatch(batch);
}

function bindCompletionRuntime(api: ExtensionAPI, runtime: CompletionDeliveryRuntime, context: ExtensionContext): void {
  const sessionId = context.sessionManager.getSessionId();
  if (!sessionId) return;
  const retainBinding = completionSessionIsPersistent(context);
  const prior = retainBinding ? asyncShellRuntime.completionRuntimes.get(sessionId) : undefined;
  if (prior !== undefined && prior !== runtime) detachCompletionRuntime(prior);

  runtime.active = true;
  runtime.generation = ++asyncShellRuntime.nextCompletionGeneration;
  runtime.sessionId = sessionId;
  runtime.projectCwd = context.cwd;
  runtime.api = api;
  runtime.context = createCompletionDeliveryContext(context);
  if (retainBinding) asyncShellRuntime.completionRuntimes.set(sessionId, runtime);

  const observedDeliveryIds = asyncShellSessionDeliveryIds(context);
  for (const batch of completionDeliveryBatches.values()) {
    if (batch.originSessionId === sessionId && observedDeliveryIds.has(batch.deliveryId)) acknowledgeCompletionBatch(batch);
    // An accepted send absent from the session ledger is ambiguous because Pi may
    // still hold the custom message in its queue. Keep it claimed rather than
    // replaying and risking a duplicate turn.
  }

  for (const job of jobs.values()) {
    if (job.originProjectCwd !== context.cwd || job.originSessionId !== sessionId) continue;
    if (job.completionRuntime !== runtime && job.completionRuntime.active) continue;
    job.completionRuntime = runtime;
    if (job.reportedInBand) {
      job.completionFollowUpQueued = false;
      pendingCompletionNotifications.delete(job.jobId);
      forgetCompletionDelivery(job.jobId);
      continue;
    }
    if (isTerminal(job.status) && job.notifyOnExit && !job.completionNotified && !job.completionFollowUpQueued) {
      pendingCompletionNotifications.set(job.jobId, job);
    }
  }
  if (Array.from(pendingCompletionNotifications.values()).some((job) => job.completionRuntime === runtime)) {
    scheduleCompletionBatchFlush(runtime);
  }
}

function completionSessionIsPersistent(context: ExtensionContext): boolean {
  const manager = context.sessionManager as unknown as { getSessionFile?: () => string | undefined };
  if (typeof manager.getSessionFile !== "function") return true;
  try {
    return manager.getSessionFile() !== undefined;
  } catch {
    return false;
  }
}

function completionRuntimeForJob(api: ExtensionAPI, context: ExtensionContext): CompletionDeliveryRuntime {
  const sessionId = context.sessionManager.getSessionId();
  const bound = sessionId ? asyncShellRuntime.completionRuntimes.get(sessionId) : undefined;
  if (bound?.active && bound.api === api && bound.projectCwd === context.cwd) return bound;
  return {
    active: true,
    generation: ++asyncShellRuntime.nextCompletionGeneration,
    sessionId,
    projectCwd: context.cwd,
    api,
    context: createCompletionDeliveryContext(context)
  };
}

function asyncShellSessionDeliveryIds(context: ExtensionContext): Set<string> {
  const ids = new Set<string>();
  const visit = (value: unknown): void => {
    if (!isRecord(value)) return;
    if (typeof value.deliveryId === "string" && value.deliveryId.startsWith("async-shell:")) ids.add(value.deliveryId);
    for (const child of Object.values(value)) Array.isArray(child) ? child.forEach(visit) : visit(child);
  };
  try {
    for (const entry of context.sessionManager.getEntries()) visit(entry);
  } catch {}
  return ids;
}

function acknowledgeCompletionBatch(batch: CompletionDeliveryBatch): void {
  completionDeliveryBatches.delete(batch.deliveryId);
  for (const jobId of batch.jobIds) {
    const job = jobs.get(jobId);
    if (!job || job.originSessionId !== batch.originSessionId || !isTerminal(job.status)) continue;
    job.completionNotified = true;
    job.completionFollowUpQueued = false;
    pendingCompletionNotifications.delete(job.jobId);
    try { writeMeta(job); } catch {}
  }
  notifyAsyncShellActivity();
}

function detachCompletionRuntime(runtime: CompletionDeliveryRuntime): void {
  runtime.active = false;
  if (runtime.batchFlushTimer !== undefined) {
    clearTimeout(runtime.batchFlushTimer);
    runtime.batchFlushTimer = undefined;
  }
  if (runtime.sessionId && asyncShellRuntime.completionRuntimes.get(runtime.sessionId) === runtime) {
    asyncShellRuntime.completionRuntimes.delete(runtime.sessionId);
  }
  runtime.api = undefined;
  runtime.context = undefined;
}

function createCompletionDeliveryContext(
  context: Partial<Pick<ExtensionContext, "isIdle" | "sessionManager">> | undefined
): CompletionDeliveryContext {
  return {
    isIdle: () => {
      try {
        return typeof context?.isIdle !== "function" || context.isIdle() === true;
      } catch {
        return false;
      }
    },
    sessionId: () => {
      try {
        return context?.sessionManager?.getSessionId();
      } catch {
        return undefined;
      }
    }
  };
}

function formatCompletionMessage(job: JobMeta): string {
  return [
    `async shell result: ${formatShellJobStatus(job)}`,
    formatCompletionAccess(job)
  ].join("\n");
}

function formatCompletionBatchMessage(jobsList: JobMeta[]): string {
  if (jobsList.length === 1) {
    return formatCompletionMessage(jobsList[0]);
  }

  return [
    `async shell results: ${jobsList.length} jobs completed`,
    ...jobsList.map((job) => `- ${formatShellJobStatus(job)}\n  ${indentLines(formatCompletionAccess(job), "  ")}`)
  ].join("\n");
}

function formatCompletionAccess(job: JobMeta): string {
  return [
    `stdout_log: ${job.stdoutLog}`,
    `stderr_log: ${job.stderrLog}`,
    `recent_output: shell_read jobId=${job.jobId} mode=tail lines=${SHELL_TAIL_DEFAULT_LINES} (recent stdout/stderr; max ${SHELL_TAIL_MAX_LINES} lines / ${formatBytes(SHELL_TAIL_MAX_CHARS)})`,
    `range_output: shell_read jobId=${job.jobId} mode=range stream=stdout offset=<line> limit=<lines> (exact line ranges; use nextOffset to continue)`,
    "targeted_output: use search_many on stdout_log/stderr_log, then shell_read mode=range or read_many around relevant lines"
  ].join("\n");
}

function indentLines(text: string, indent: string): string {
  return text.split("\n").join(`\n${indent}`);
}

function formatJobMessage(job: JobMeta, output: JobOutput, tailLines: number, maxChars: number, stream?: OutputStreamName): string {
  return [
    formatJobMessageFields(job),
    formatJobOutputAccess(job, tailLines, maxChars, stream),
    formatJobMessageOutput(output, stream),
    `more: shell_read jobId=${job.jobId} mode=tail lines=${SHELL_TAIL_DEFAULT_LINES} (recent output; max ${SHELL_TAIL_MAX_LINES} lines)`
  ].filter((line) => line.length > 0).join("\n");
}

function formatJobMessageFields(job: JobMeta): string {
  const lines = [
    `job_id: ${job.jobId}`,
    job.job_name ? `job_name: ${job.job_name}` : undefined,
    `status: ${shellStatusText(job)}`,
    job.exitCode === undefined || job.exitCode === null ? undefined : `exit_code: ${job.exitCode}`,
    job.signal === undefined || job.signal === null ? undefined : `signal: ${job.signal}`,
    job.durationMs === undefined ? undefined : `duration: ${formatDuration(job.durationMs)}`,
    job.error === undefined ? undefined : `error: ${job.error}`,
    `cwd: ${job.cwd}`,
    `command: ${truncateOneLine(job.command, 160)}`
  ].filter((line): line is string => line !== undefined);

  return lines.join("\n");
}

function startJobDetails(job: JobMeta): JobStartDetails {
  return {
    jobId: job.jobId,
    job_name: job.job_name,
    command: job.command,
    cwd: job.cwd,
    status: job.status,
    durationMs: job.durationMs,
    exitCode: job.exitCode,
    signal: job.signal,
    error: job.error,
    stdoutLog: job.stdoutLog,
    stderrLog: job.stderrLog,
    outputBytes: asyncJobOutputBytes(job.stdoutLog, job.stderrLog),
    reportedInBand: job.reportedInBand === true
  };
}

function formatStartJobMessage(job: JobStartDetails): string {
  const lines = [
    `job_id: ${job.jobId}`,
    job.job_name ? `job_name: ${job.job_name}` : undefined,
    `status: ${shellStatusText(job)}`,
    job.exitCode === undefined || job.exitCode === null ? undefined : `exit_code: ${job.exitCode}`,
    job.signal === undefined || job.signal === null ? undefined : `signal: ${job.signal}`,
    job.durationMs === undefined ? undefined : `duration: ${formatDuration(job.durationMs)}`,
    job.error === undefined ? undefined : `error: ${job.error}`,
    `cwd: ${job.cwd}`,
    `command: ${truncateOneLine(job.command, 160)}`,
    `stdout_log: ${job.stdoutLog}`,
    `stderr_log: ${job.stderrLog}`,
    `output_bytes: stdout=${formatBytes(job.outputBytes.stdout)} stderr=${formatBytes(job.outputBytes.stderr)}`,
    `recent_output: shell_read jobId=${job.jobId} mode=tail lines=${SHELL_TAIL_DEFAULT_LINES} (recent stdout/stderr; max ${SHELL_TAIL_MAX_LINES} lines / ${formatBytes(SHELL_TAIL_MAX_CHARS)})`,
    `range_output: shell_read jobId=${job.jobId} mode=range stream=stdout offset=<line> limit=<lines> (exact line ranges; use nextOffset to continue)`
  ].filter((line): line is string => line !== undefined);

  return lines.join("\n");
}

function formatJobOutputAccess(job: JobMeta, tailLines: number, maxChars: number, stream?: OutputStreamName): string {
  const streams = selectedStreams(stream);
  return [
    ...streams.map((selected) => `${selected}_log: ${selected === "stdout" ? job.stdoutLog : job.stderrLog}`),
    `tail_window: showing last up to ${tailLines} line${tailLines === 1 ? "" : "s"} and ${formatBytes(maxChars)} per selected stream (shell_read mode=tail max ${SHELL_TAIL_MAX_LINES} lines / ${formatBytes(SHELL_TAIL_MAX_CHARS)}).`,
    `recent_output: use shell_read jobId=${job.jobId} mode=tail lines=${SHELL_TAIL_DEFAULT_LINES} for recent stdout/stderr.`,
    `range_output: use shell_read jobId=${job.jobId} mode=range stream=stdout offset=<line> limit=<lines> for exact log lines.`,
    "targeted_output: use search_many/read_many on stdout_log or stderr_log for targeted file inspection."
  ].join("\n");
}

function selectedStreams(stream?: OutputStreamName): OutputStreamName[] {
  if (stream === "stdout" || stream === "stderr") {
    return [stream];
  }
  return ["stdout", "stderr"];
}

function formatJobMessageOutput(output: JobOutput, stream?: OutputStreamName): string {
  const sections: string[] = [];
  const includeStdout = stream === "stdout" || (stream === undefined && output.stdout.length > 0);
  const includeStderr = stream === "stderr" || (stream === undefined && output.stderr.length > 0);

  if (includeStdout) {
    sections.push("stdout:", fenced(output.stdout || "(no output)"));
  }
  if (includeStderr) {
    sections.push("stderr:", fenced(output.stderr || "(no output)"));
  }
  return sections.length === 0 ? "output: (no output)" : sections.join("\n");
}

function cancelJob(job: JobRuntime, signal: NodeJS.Signals): void {
  if (isTerminal(job.status)) return;
  if (job.pid === undefined) throw new Error(`Job ${job.jobId} has no process id to cancel.`);

  job.cancelRequested = true;
  job.process.ref();
  job.groupMonitor?.ref();
  job.notifyOnExit = false;
  releaseRoutedCompletion(job);
  try {
    job.cancellationEffect?.(signal);
    signalAsyncJobExecution(job.pid, job.processToken, signal);
  } finally {
    persistJobMetadataBestEffort(job, "Cancellation metadata persistence failed");
  }
}

async function waitForJob(job: JobRuntime, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  if (isTerminal(job.status)) {
    return true;
  }
  if (signal?.aborted) {
    return false;
  }

  job.activeWaiters += 1;
  try {
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      let timeout: NodeJS.Timeout;
      const cleanup = () => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", aborted);
        const index = job.waiters.indexOf(done);
        if (index !== -1) {
          job.waiters.splice(index, 1);
        }
      };
      const settle = (completed: boolean) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(completed);
      };
      const done = () => settle(true);
      const aborted = () => settle(false);

      timeout = setTimeout(() => settle(false), timeoutMs);
      signal?.addEventListener("abort", aborted, { once: true });
      job.waiters.push(done);
      if (signal?.aborted) {
        aborted();
      }
    });
  } finally {
    job.activeWaiters -= 1;
  }
}

async function waitForJobsWithUpdates(
  jobsList: JobRuntime[],
  timeoutMs: number,
  onUpdate: StartUpdate | undefined,
  signal?: AbortSignal
): Promise<void> {
  if (onUpdate === undefined) {
    await Promise.all(jobsList.map((job) => waitForJob(job, timeoutMs, signal)));
    return;
  }

  const interval = setInterval(() => {
    onUpdate(partialStartResult(jobsList));
  }, 500);

  try {
    await Promise.all(jobsList.map((job) => waitForJob(job, timeoutMs, signal)));
  } finally {
    clearInterval(interval);
    onUpdate(partialStartResult(jobsList));
  }
}

function readJobOutput(job: JobMeta, tailLines: number, maxChars: number, stream?: OutputStreamName): JobOutput {
  const lines = clampInteger(tailLines, 1, SHELL_TAIL_MAX_LINES);
  const chars = clampInteger(maxChars, SHELL_TAIL_MIN_CHARS, SHELL_TAIL_MAX_CHARS);
  return {
    stdout: stream === "stderr" ? "" : readLogTail(job.stdoutLog, lines, chars),
    stderr: stream === "stdout" ? "" : readLogTail(job.stderrLog, lines, chars)
  };
}

function jobResult(
  job: JobMeta,
  _title: string,
  tailLines: number,
  stream?: OutputStreamName,
  maxChars = SHELL_TAIL_DEFAULT_MAX_CHARS
): AgentToolResult<JobSummaryDetails> {
  const output = readJobOutput(job, tailLines, maxChars, stream);
  const lines = clampInteger(tailLines, 1, SHELL_TAIL_MAX_LINES);
  const chars = clampInteger(maxChars, SHELL_TAIL_MIN_CHARS, SHELL_TAIL_MAX_CHARS);
  const text = formatJobMessage(job, output, lines, chars, stream);

  return {
    content: [{ type: "text", text }],
    details: {
      job: publicJob(job),
      output
    }
  };
}

function shellReadResult(job: JobMeta, input: ReadInput): AgentToolResult<ShellReadDetails> {
  const mode = normalizeShellReadMode(input);
  if (mode === "tail") {
    return shellReadTailResult(job, input);
  }
  return shellReadRangeResult(job, input);
}

function normalizeShellReadMode(input: ReadInput): ShellReadMode {
  const hasRangeParams = input.offset !== undefined || input.limit !== undefined;
  const hasTailParams = input.lines !== undefined || input.maxChars !== undefined;
  const mode = inferShellReadMode(input);

  if (mode === "tail" && hasRangeParams) {
    throw new Error("shell_read offset/limit require mode='range'. Use mode='tail' with lines/maxChars for recent output.");
  }
  if (mode === "range" && hasTailParams) {
    throw new Error("shell_read lines/maxChars require mode='tail'. Use mode='range' with offset/limit for exact log lines.");
  }
  return mode;
}

function inferShellReadMode(input: ReadInput): ShellReadMode {
  return input.mode ?? (input.offset !== undefined || input.limit !== undefined ? "range" : "tail");
}

function shellReadTailResult(job: JobMeta, input: ReadInput): AgentToolResult<ShellReadDetails> {
  const lines = clampInteger(input.lines ?? SHELL_TAIL_DEFAULT_LINES, 1, SHELL_TAIL_MAX_LINES);
  const maxChars = clampInteger(input.maxChars ?? SHELL_TAIL_DEFAULT_MAX_CHARS, SHELL_TAIL_MIN_CHARS, SHELL_TAIL_MAX_CHARS);
  const streams = selectedStreams(input.stream as OutputStreamName | undefined).map((selected) => readLogTailResult(job, selected, lines, maxChars));
  return logReadResult(job, "Read recent async shell output", streams, formatLogTail);
}

function shellReadRangeResult(job: JobMeta, input: ReadInput): AgentToolResult<ShellReadDetails> {
  const offset = input.offset ?? 1;
  const streams = selectedStreams(input.stream as OutputStreamName | undefined).map((selected) => readLogRange(job, selected, offset, input.limit));
  return logReadResult(job, "Read async shell output range", streams, formatLogRange);
}

function logReadResult(job: JobMeta, title: string, streams: LogReadStreamResult[], formatStream: (result: LogReadStreamResult) => string): AgentToolResult<ShellReadDetails> {
  const details = streams.map(({ content: _content, ...detail }) => detail);
  const text = [
    `${title} for ${job.jobId}.`,
    "",
    streams.map(formatStream).join("\n\n")
  ].join("\n");

  return {
    content: [{ type: "text", text }],
    details: {
      job: publicJob(job),
      streams: details
    }
  };
}

function startResult(jobsList: JobRuntime[]): AgentToolResult<StartDetails> {
  const jobSummaries = jobsList.map(startJobDetails);
  const text = jobSummaries.map(formatStartJobMessage).join("\n\n");

  return {
    content: [{ type: "text", text }],
    details: {
      jobs: jobSummaries
    }
  };
}

function partialStartResult(jobsList: JobRuntime[]): AgentToolResult<StartDetails> {
  return {
    content: [{ type: "text", text: "Async shell jobs running." }],
    details: {
      jobs: jobsList.map(startJobDetails)
    }
  };
}

function formatJobList(jobsList: JobMeta[], historyRefreshPending = false, retentionError?: string): string {
  const protection = retentionError === undefined ? "" : `Async-shell history protection failed closed: ${retentionError}\n\n`;
  if (jobsList.length === 0) {
    return `${protection}${historyRefreshPending
      ? "No attached async shell jobs. Historical registry refresh started in the background; call shell_status later only if another lifecycle event requires it."
      : "No async shell jobs for this project."}`;
  }

  return protection + jobsList.map((job) => {
    const jobName = job.job_name ? ` (${job.job_name})` : "";
    const outcome = job.exitCode === undefined ? "" : ` exit=${job.exitCode}`;
    return `${job.jobId}${jobName}: ${job.status}${outcome}\n  ${job.command}\n  cwd: ${job.cwd}`;
  }).join("\n\n");
}

function requireJob(context: ExtensionContext, jobId: string, jobRoot?: string): JobMeta {
  const active = activeJobForContext(context, jobId, jobRoot);
  if (active !== undefined) {
    return active;
  }

  const meta = readMeta(context, jobId, jobRoot);
  if (meta === undefined) {
    throw new Error(`Unknown async shell job: ${jobId}`);
  }

  if (meta.status === "running" && !isAsyncJobExecutionAlive(meta.pid, meta.processToken)) {
    return { ...meta, status: "unknown", error: "Job was running in a previous Pi process and is no longer attached." };
  }

  return meta;
}

function requireActiveJob(context: ExtensionContext, jobId: string): JobRuntime {
  const job = activeJobForContext(context, jobId);
  if (job === undefined) {
    const meta = readMeta(context, jobId);
    if (meta === undefined) {
      throw new Error(`Unknown async shell job: ${jobId}`);
    }
    throw new Error(`Job ${jobId} is not attached to this Pi process; status is ${meta.status}.`);
  }

  return job;
}

async function listJobs(context: ExtensionContext, limit: number): Promise<JobMeta[]> {
  const state = beginAsyncShellRetentionRefresh(context);
  return jobsFromRetentionSnapshot(context, state.snapshot, limit);
}

function jobsFromRetentionSnapshot(context: ExtensionContext, snapshot: AsyncShellRetentionSnapshot | undefined, limit: number): JobMeta[] {
  const owner = workerOwnerFromEnvironment();
  const diskJobs = (snapshot?.recentJobs ?? [])
    .filter(isSnapshotJobMeta)
    .map((job) => job as JobMeta)
    .filter((job) => owner === undefined || sameJobOwner(job.owner, owner))
    .map(publicJob);
  const activeJobs = Array.from(jobs.values())
    .filter((job) => isJobInContext(context, job))
    .filter((job) => owner === undefined || sameJobOwner(job.owner, owner))
    .map(publicJob);
  const byId = new Map<string, JobMeta>();
  for (const job of diskJobs) byId.set(job.jobId, job);
  for (const job of activeJobs) byId.set(job.jobId, job);
  return Array.from(byId.values())
    .sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt))
    .slice(0, clampInteger(limit, 1, 100));
}

function isSnapshotJobMeta(value: Record<string, unknown>): boolean {
  return typeof value.jobId === "string" && typeof value.command === "string" && typeof value.cwd === "string" &&
    typeof value.startedAt === "string" && typeof value.status === "string" && typeof value.logDir === "string" &&
    typeof value.stdoutLog === "string" && typeof value.stderrLog === "string";
}

function activeJobForContext(context: Pick<ExtensionContext, "cwd">, jobId: string, jobRoot?: string): JobRuntime | undefined {
  const job = jobs.get(jobId);
  return job !== undefined && isJobInContext(context, job, jobRoot) ? job : undefined;
}

function isJobInContext(context: Pick<ExtensionContext, "cwd">, job: Pick<JobMeta, "logDir">, jobRoot?: string): boolean {
  const root = jobRoot === undefined ? jobsRoot(context.cwd) : path.resolve(jobRoot);
  return path.dirname(job.logDir) === path.join(root, "jobs");
}

function readMeta(context: ExtensionContext, jobId: string, jobRoot?: string): JobMeta | undefined {
  assertValidAsyncJobId(jobId);
  const root = path.join(jobRoot === undefined ? jobsRoot(context.cwd) : path.resolve(jobRoot), "jobs");
  return readMetaFile(path.join(root, jobId, "meta.json"), root, jobId);
}

function readMetaFile(metaPath: string, jobsDirectory: string, expectedJobId: string): JobMeta | undefined {
  if (!existsSync(metaPath)) {
    return undefined;
  }

  const raw = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<JobMeta> & { label?: unknown };
  if (typeof raw.jobId !== "string" || typeof raw.command !== "string" || typeof raw.cwd !== "string") {
    return undefined;
  }
  if (raw.managedBy !== undefined && (
    !isRecord(raw.managedBy) ||
    raw.managedBy.kind !== "worker-host" ||
    typeof raw.managedBy.workerId !== "string" ||
    typeof raw.managedBy.runId !== "string"
  )) return undefined;
  const expectedLogDir = path.join(path.resolve(jobsDirectory), expectedJobId);
  if (
    raw.jobId !== expectedJobId ||
    path.resolve(String(raw.logDir ?? "")) !== expectedLogDir ||
    path.resolve(String(raw.stdoutLog ?? "")) !== path.join(expectedLogDir, "stdout.log") ||
    path.resolve(String(raw.stderrLog ?? "")) !== path.join(expectedLogDir, "stderr.log")
  ) return undefined;
  const owner = workerOwnerFromEnvironment();
  if (owner && !sameJobOwner(raw.owner, owner)) return undefined;

  const legacyName = raw.job_name === undefined && typeof raw.label === "string" && raw.label.trim() !== ""
    ? raw.label
    : undefined;
  return publicJob({
    ...raw,
    job_name: raw.job_name ?? legacyName
  } as JobMeta);
}

function isValidAsyncJobId(jobId: string): boolean {
  return /^job_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(jobId);
}

function assertValidAsyncJobId(jobId: string): void {
  if (!isValidAsyncJobId(jobId)) throw new Error(`Invalid async shell job id: ${jobId}`);
}

function writeMeta(job: JobMeta): void {
  const pendingLogDir = (job as JobRuntime).pendingLogDir;
  if (!pendingLogDir) {
    writeAtomicJson(path.join(job.logDir, "meta.json"), publicJob(job));
    return;
  }
  const outputBytes = asyncJobOutputBytes(path.join(pendingLogDir, "stdout.log"), path.join(pendingLogDir, "stderr.log"));
  writeAtomicJson(path.join(pendingLogDir, "meta.json"), { ...publicJob(job), outputBytes });
  renameSync(pendingLogDir, job.logDir);
  (job as JobRuntime).pendingLogDir = undefined;
  job.outputBytes = outputBytes;
}

function publicJob(job: JobMeta): JobMeta {
  return {
    jobId: job.jobId,
    job_name: job.job_name,
    command: job.command,
    cwd: job.cwd,
    shell: job.shell,
    status: job.status,
    pid: job.pid,
    startedAt: job.startedAt,
    endedAt: job.endedAt,
    durationMs: job.durationMs,
    exitCode: job.exitCode,
    signal: job.signal,
    error: job.error,
    notifyOnExit: job.notifyOnExit,
    completionNotified: job.completionNotified,
    reportedInBand: job.reportedInBand === true,
    owner: job.owner ? { ...job.owner } : undefined,
    managedBy: job.managedBy ? { ...job.managedBy } : undefined,
    processToken: job.processToken,
    logDir: job.logDir,
    stdoutLog: job.stdoutLog,
    stderrLog: job.stderrLog,
    outputBytes: asyncJobOutputBytes(job.stdoutLog, job.stderrLog)
  };
}

function normalizeCommandSpecs(input: StartInput): CommandSpec[] {
  if (input.commands.length === 0) {
    throw new Error("shell_start requires a non-empty commands list.");
  }

  return input.commands.map((item) => {
    const command = item.command.trim();
    const cwd = item.cwd.trim();
    if (command === "" || cwd === "") {
      throw new Error("shell_start commands require non-empty command and cwd fields.");
    }

    return {
      command,
      cwd,
      job_name: item.job_name,
      shell: item.shell,
      notifyOnExit: item.notifyOnExit,
      completionDelivery: item.completionDelivery
    };
  });
}

function finishStartGracePeriod(jobsList: JobRuntime[]): void {
  for (const job of jobsList) {
    try {
      if (!isTerminal(job.status)) continue;
      // This holder-backed latch is authoritative even when the metadata write
      // below fails. Mark it before shell_start can release the in-band result.
      job.reportedInBand = true;
      job.notifyOnExit = false;
      job.completionFollowUpQueued = false;
      pendingCompletionNotifications.delete(job.jobId);
      scheduledCompletionJobIds.delete(job.jobId);
      forgetCompletionDelivery(job.jobId);
      acknowledgeObservedJobCompletion(job);
    } catch (cause) {
      recordMetadataPersistenceFailure(job, cause, "Grace finalization failed");
    } finally {
      job.startResultPending = false;
    }
  }
  notifyAsyncShellActivity();
}

function releaseStartResultBarriers(api: ExtensionAPI, jobsList: JobRuntime[]): void {
  for (const job of jobsList) {
    job.startResultPending = false;
    if (isTerminal(job.status)) scheduleCompletionNotification(api, job);
  }
}

function acknowledgeObservedJobCompletion(job: JobMeta): boolean {
  const runtime = jobs.get(job.jobId);
  const target = runtime ?? job;
  if (!isTerminal(target.status)) return true;
  if (runtime) releaseRoutedCompletion(runtime);

  const priorNotified = target.completionNotified;
  const priorQueued = runtime?.completionFollowUpQueued;
  target.completionNotified = true;
  if (runtime) runtime.completionFollowUpQueued = false;
  try {
    writeMeta(target);
  } catch (cause) {
    target.completionNotified = priorNotified;
    if (runtime && priorQueued !== undefined) runtime.completionFollowUpQueued = priorQueued;
    recordMetadataPersistenceFailure(target, cause, "Completion acknowledgement persistence failed");
    try { writeMeta(target); } catch {}
    return false;
  }
  if (runtime) {
    forgetCompletionDelivery(runtime.jobId);
    pendingCompletionNotifications.delete(runtime.jobId);
  }
  notifyAsyncShellActivity();
  return true;
}

function persistJobMetadataBestEffort(job: JobMeta, label: string): boolean {
  try {
    writeMeta(job);
    return true;
  } catch (cause) {
    recordMetadataPersistenceFailure(job, cause, label);
    try { writeMeta(job); } catch {}
    return false;
  }
}

function recordMetadataPersistenceFailure(job: JobMeta, cause: unknown, label: string): void {
  const failure = `${label}: ${cause instanceof Error ? cause.message : String(cause)}`;
  if (!job.error?.includes(failure)) job.error = job.error ? `${job.error}; ${failure}` : failure;
  if (isTerminal(job.status)) job.status = "failed";

}

function completeRoutedShellCompletion(job: JobRuntime): void {
  const claim = job.routedCompletionClaim;
  job.routedCompletionClaim = undefined;
  if (!claim) return;
  const required = {
    event: "shell_settled",
    jobId: job.jobId,
    ...(job.job_name ? { jobName: job.job_name.slice(0, 256) } : {}),
    status: job.status,
    ...(job.exitCode === undefined ? {} : { exitCode: job.exitCode }),
    ...(job.signal === undefined ? {} : { signal: job.signal }),
    ...(job.durationMs === undefined ? {} : { durationMs: job.durationMs }),
    ...(job.error ? { error: job.error.slice(0, 1_000) } : {})
  };
  try {
    const stdout = sanitizeCompletionTail(readLogTail(job.stdoutLog, 40, 4_000));
    const stderr = sanitizeCompletionTail(readLogTail(job.stderrLog, 40, 4_000));
    claim.complete({
      ...required,
      stdoutLog: job.stdoutLog,
      stderrLog: job.stderrLog,
      outputBytes: asyncJobOutputBytes(job.stdoutLog, job.stderrLog),
      output: {
        ...(stdout ? { stdoutTail: stdout } : {}),
        ...(stderr ? { stderrTail: stderr } : {})
      }
    });
  } catch {
    claim.complete({ ...required, outputUnavailable: true });
  }
}

function sanitizeCompletionTail(value: string): string {
  return stripVTControlCharacters(value).replace(/\0/g, "").slice(-4_000);
}

function releaseRoutedCompletion(job: JobRuntime): void {
  const claim = job.routedCompletionClaim;
  job.routedCompletionClaim = undefined;
  claim?.release();
}

function forgetCompletionDelivery(jobId: string): void {
  for (const [deliveryId, batch] of completionDeliveryBatches) {
    batch.jobIds.delete(jobId);
    if (batch.jobIds.size === 0) completionDeliveryBatches.delete(deliveryId);
  }
}

function readLogTail(logFile: string, lines: number, maxChars: number): string {
  if (!existsSync(logFile)) {
    return "";
  }

  const size = statSync(logFile).size;
  const bytesToRead = Math.min(size, maxChars);
  const start = size - bytesToRead;
  const buffer = Buffer.alloc(bytesToRead);
  const fd = openSync(logFile, "r");
  try {
    readSync(fd, buffer, 0, bytesToRead, start);
  } finally {
    closeSync(fd);
  }

  return buffer.toString("utf8").trimEnd().split(/\r?\n/).slice(-lines).join("\n");
}

function readLogTailResult(job: JobMeta, stream: OutputStreamName, lines: number, maxChars: number): LogReadStreamResult {
  const logPath = logPathForStream(job, stream);
  const content = readLogTail(logPath, lines, maxChars);
  return {
    stream,
    logPath,
    mode: "tail",
    requestedLines: lines,
    requestedMaxChars: maxChars,
    previewLines: previewLogLines(content, 2),
    content
  };
}

function readLogRange(job: JobMeta, stream: OutputStreamName, offset: number, limit: number | undefined): LogReadStreamResult {
  const logPath = logPathForStream(job, stream);
  const content = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
  const lines = content.length === 0 ? [] : content.split("\n");
  const totalLines = lines.length;
  const normalizedOffset = clampInteger(offset, 1, Number.MAX_SAFE_INTEGER);
  if (totalLines === 0 && normalizedOffset > 1) {
    throw new Error(`Offset ${normalizedOffset} is beyond end of ${stream} log for ${job.jobId} (0 lines total).`);
  }
  if (totalLines > 0 && normalizedOffset > totalLines) {
    throw new Error(`Offset ${normalizedOffset} is beyond end of ${stream} log for ${job.jobId} (${totalLines} lines total).`);
  }

  const start = normalizedOffset - 1;
  const selected = limit === undefined ? lines.slice(start) : lines.slice(start, start + clampInteger(limit, 1, Number.MAX_SAFE_INTEGER));
  const outputContent = selected.join("\n");
  return {
    stream,
    logPath,
    mode: "range",
    offset: normalizedOffset,
    requestedLimit: limit,
    truncation: buildLogReadTruncation(selected, outputContent, totalLines, Buffer.byteLength(content, "utf8"), start),
    previewLines: previewLogLines(outputContent, 2),
    content: outputContent
  };
}

function buildLogReadTruncation(selected: string[], outputContent: string, totalLines: number, totalBytes: number, startIndex: number): LogReadTruncation {
  const outputLines = selected.length;
  const hasMoreLogLines = startIndex + outputLines < totalLines;
  return {
    truncated: hasMoreLogLines,
    truncatedBy: hasMoreLogLines ? "lines" : null,
    totalLines,
    outputLines,
    totalBytes,
    outputBytes: Buffer.byteLength(outputContent, "utf8"),
    nextOffset: hasMoreLogLines ? startIndex + outputLines + 1 : undefined
  };
}

function formatLogTail(result: LogReadStreamResult): string {
  const lines = result.requestedLines ?? SHELL_TAIL_DEFAULT_LINES;
  const maxChars = result.requestedMaxChars ?? SHELL_TAIL_DEFAULT_MAX_CHARS;
  const header = `--- ${result.stream} tail (${result.logPath}; last up to ${lines} line${lines === 1 ? "" : "s"}, ${formatBytes(maxChars)} max) ---`;
  const output = result.content.length === 0 ? "(no output)" : result.content;
  return `${header}\n${output}`;
}

function formatLogRange(result: LogReadStreamResult): string {
  if (result.offset === undefined || result.truncation === undefined) {
    throw new Error("Range log result is missing offset/truncation metadata.");
  }

  const startLine = result.offset;
  const endLine = result.offset + result.truncation.outputLines - 1;
  const header = `--- ${result.stream} range (${result.logPath}; lines ${startLine}-${Math.max(startLine, endLine)} of ${result.truncation.totalLines}) ---`;
  const output = result.content.length === 0 ? "(no output)" : result.content;
  const continuation = result.truncation.nextOffset === undefined
    ? ""
    : `\n[truncated by ${result.truncation.truncatedBy}; continue with mode=range offset=${result.truncation.nextOffset}]`;
  return `${header}\n${output}${continuation}`;
}

function previewLogLines(content: string, limit: number): string[] {
  if (content.length === 0) {
    return [];
  }
  return content.split(/\r?\n/).slice(0, limit);
}

function logPathForStream(job: JobMeta, stream: OutputStreamName): string {
  return stream === "stdout" ? job.stdoutLog : job.stderrLog;
}

function resolveCwd(context: ExtensionContext, requestedCwd: string | undefined): string {
  const base = path.resolve(context.cwd ?? process.cwd());
  if (requestedCwd === undefined || requestedCwd.trim() === "") {
    return base;
  }

  return path.resolve(base, expandHome(requestedCwd));
}

export function parseAsyncShellPruneArgs(rawArgs: string): AsyncShellPruneArgs {
  const tokens = rawArgs.trim() === "" ? [] : rawArgs.trim().split(/\s+/);
  const targets: string[] = [];
  let help = false;
  let confirm = false;
  let recover = false;
  let inventory: AsyncShellPruneInventory | undefined;
  let after: string | undefined;
  let limit = 100;
  let pagingRequested = false;
  const selectInventory = (value: AsyncShellPruneInventory): void => {
    if (inventory !== undefined && inventory !== value) throw new Error("Select exactly one inventory class: --eligible, --ineligible, or --leftovers.");
    inventory = value;
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--help" || token === "-h") { help = true; continue; }
    if (token === "--confirm") { confirm = true; continue; }
    if (token === "--recover") { recover = true; continue; }
    if (token === "--eligible") { selectInventory("eligible"); continue; }
    if (token === "--ineligible") { selectInventory("ineligible"); continue; }
    if (token === "--leftovers") { selectInventory("leftovers"); continue; }
    if (token === "--offset" || token.startsWith("--offset=")) throw new Error("--offset is not supported because deletion can skip entries; use the deletion-stable --after cursor.");
    if (token === "--after" || token.startsWith("--after=")) {
      pagingRequested = true;
      const value = token === "--after" ? tokens[++index] : token.slice("--after=".length);
      if (value === undefined || !isSafeAsyncShellRegistryName(value)) throw new Error("--after requires one exact safe registry directory name.");
      after = value;
      continue;
    }
    if (token === "--limit" || token.startsWith("--limit=")) {
      pagingRequested = true;
      const value = token === "--limit" ? tokens[++index] : token.slice("--limit=".length);
      if (value === undefined || !/^\d+$/.test(value)) throw new Error("--limit must be an integer from 1 to 100.");
      limit = Number.parseInt(value, 10);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("--limit must be an integer from 1 to 100.");
      continue;
    }
    if (token.startsWith("-")) throw new Error(`${buildAsyncShellPruneUsage()}\n\nUnknown option: ${token}`);
    assertValidAsyncShellPruneTarget(token);
    if (!targets.includes(token)) targets.push(token);
  }
  if (targets.length > 250) throw new Error("Prune accepts at most 250 exact targets.");
  if (inventory !== undefined && (confirm || recover || targets.length > 0)) throw new Error("Inventory discovery is read-only and cannot be combined with exact targets, --recover, or --confirm.");
  if (inventory === undefined && pagingRequested) throw new Error("--after and --limit require --eligible, --ineligible, or --leftovers.");
  if (recover && targets.some((target) => parseAsyncShellLeftoverName(target)?.kind !== "prune")) throw new Error("--recover accepts only exact .prune-* leftover targets.");
  return { help, confirm, recover, inventory, after, limit, targets };
}

function isSafeAsyncShellRegistryName(name: string): boolean {
  return name.length > 0 && Buffer.byteLength(name, "utf8") <= 255 && name !== "." && name !== ".." && !/[\/\\\0]/.test(name);
}

function assertValidAsyncShellPruneTarget(target: string): void {
  if (isCanonicalAsyncShellJobId(target) || parseAsyncShellLeftoverName(target) !== undefined) return;
  throw new Error(`Invalid async-shell job or leftover target: ${target}`);
}

export function buildAsyncShellPruneUsage(): string {
  return [
    "Usage: /async:prune <exact-job-or-leftover> [...] [--confirm]",
    "       /async:prune <exact-.prune-leftover> [...] --recover [--confirm]",
    "       /async:prune --eligible|--ineligible|--leftovers [--after EXACT-NAME] [--limit 1..100]",
    "",
    "Without --confirm, up to 250 exact targets receive a read-only preview. Confirmation revalidates the complete exact set before deletion or recovery.",
    "Inventory discovery is bounded and read-only. Its --after cursor is deletion-stable; it never deletes.",
    "Eligible jobs are terminal ordinary jobs with completed delivery evidence. Active, unknown, worker-owned, managed-worker-host evidence, process-live, or undelivered jobs fail closed.",
    "Interrupted .pending-* and .prune-* entries are classified as leftovers and require exact preview/revalidation. Only exact .prune-* leftovers with intact metadata/stdout/stderr can be recovered; incomplete residue is purge-only.",
    "There is no wildcard, deletion selector, age selector, automatic pruning, or time-based deletion."
  ].join("\n");
}

function retentionState(context: Pick<ExtensionContext, "cwd">): { root: string; state: AsyncShellRetentionState } {
  const root = path.join(jobsRoot(context.cwd), "jobs");
  let state = retentionSnapshots.get(root);
  if (!state) {
    state = {};
    retentionSnapshots.set(root, state);
  }
  return { root, state };
}

export async function refreshAsyncShellRetentionSnapshot(
  context: Pick<ExtensionContext, "cwd">,
  onProgress?: (progress: AsyncShellRetentionProgress) => void,
  managedWorkerRuntimeRoot?: string
): Promise<AsyncShellRetentionSnapshot> {
  const { root, state } = retentionState(context);
  state.progressListeners ??= new Set();
  if (onProgress !== undefined) state.progressListeners.add(onProgress);
  if (state.scan === undefined) {
    state.progress = { scanned: 0, total: 0 };
    const scanRevision = state.mutationRevision ?? 0;
    state.scan = Promise.resolve().then(() => {
      const managedWorkerJobIds = managedWorkerRuntimeRoot === undefined
        ? readManagedWorkerHostJobIds()
        : readManagedWorkerHostJobIds(managedWorkerRuntimeRoot);
      return scanAsyncShellRetention(root, (progress) => {
        state.progress = progress;
        for (const listener of state.progressListeners ?? []) {
          try { listener(progress); } catch {}
        }
      }, managedWorkerJobIds);
    }).then((snapshot) => {
      const removed = state.removedNames;
      const current = removed && removed.size > 0 ? withoutRetentionEntries(snapshot, removed) : snapshot;
      state.removedNames?.clear();
      state.lastError = undefined;
      if ((state.mutationRevision ?? 0) === scanRevision) state.snapshot = current;
      return current;
    }).catch((cause) => {
      state.lastError = cause instanceof Error ? cause.message : String(cause);
      throw cause;
    }).finally(() => {
      state.scan = undefined;
      state.progress = undefined;
      state.progressListeners?.clear();
    });
  }
  try {
    return await state.scan;
  } finally {
    if (onProgress !== undefined) state.progressListeners?.delete(onProgress);
  }
}

export function latestAsyncShellRetentionSnapshot(context: Pick<ExtensionContext, "cwd">): AsyncShellRetentionSnapshot | undefined {
  return retentionState(context).state.snapshot;
}

export async function listEligibleAsyncShellPrune(
  context: Pick<ExtensionContext, "cwd">,
  after?: string,
  limit = 100,
  inventory: AsyncShellPruneInventory = "eligible"
): Promise<AsyncShellPrunePage> {
  if (after !== undefined && !isSafeAsyncShellRegistryName(after)) throw new Error("Prune inventory cursor must be one exact safe registry directory name.");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("Prune inventory limit must be from 1 to 100.");
  const snapshot = await refreshAsyncShellRetentionSnapshot(context);
  return asyncShellPrunePageFromSnapshot(snapshot, after, limit, inventory);
}

function asyncShellPrunePageFromSnapshot(
  snapshot: AsyncShellRetentionSnapshot,
  after: string | undefined,
  limit: number,
  inventory: AsyncShellPruneInventory
): AsyncShellPrunePage {
  const matching = snapshot.entries.filter((entry) => inventory === "leftovers"
    ? entry.kind === "pending" || entry.kind === "prune" || entry.kind === "unknown-leftover"
    : entry.kind === inventory);
  const afterIndex = after === undefined ? 0 : matching.findIndex((entry) => entry.name > after);
  const start = after === undefined ? 0 : afterIndex < 0 ? matching.length : afterIndex;
  const entries = matching.slice(start, start + limit);
  const nextAfter = start + entries.length < matching.length ? entries.at(-1)?.name : undefined;
  return { inventory, entries, snapshot, ...(after === undefined ? {} : { after }), ...(nextAfter === undefined ? {} : { nextAfter }) };
}

function beginAsyncShellRetentionRefresh(context: Pick<ExtensionContext, "cwd">): AsyncShellRetentionState {
  const { state } = retentionState(context);
  if (state.scan === undefined) void refreshAsyncShellRetentionSnapshot(context).catch(() => {});
  return state;
}

function previewAsyncShellPruneEntry(
  root: string,
  realRoot: string,
  target: string,
  managedWorkerJobIds: ReadonlySet<string>
): AsyncShellPruneEntry {
  assertValidAsyncShellPruneTarget(target);
  const logDir = path.join(root, target);
  if (!existsSync(logDir)) throw new Error(`Async-shell prune target does not exist: ${target}`);
  const entryStat = lstatSync(logDir);
  if (!entryStat.isDirectory() || entryStat.isSymbolicLink()) throw new Error(`Async-shell prune target is not an ordinary directory: ${target}`);
  const realLogDir = realpathSync(logDir);
  if (path.dirname(realLogDir) !== realRoot || path.basename(realLogDir) !== target) throw new Error(`Async-shell prune target escapes its registry: ${target}`);
  const leftover = parseAsyncShellLeftoverName(target);
  if (leftover !== undefined && managedWorkerJobIds.has(leftover.jobId)) throw new Error(`${leftover.jobId}: ${managedWorkerEvidenceReason({ jobId: leftover.jobId }, managedWorkerJobIds)}`);
  if (leftover?.kind === "pending") {
    const maybeJob = readMetaFile(path.join(logDir, "meta.json"), root, leftover.jobId);
    if (maybeJob !== undefined) {
      assertNotManagedWorkerEvidence(maybeJob, managedWorkerJobIds);
      assertPrunablePendingArtifact(maybeJob, leftover.jobId);
    }
    return { target, kind: "pending", jobId: leftover.jobId, bytes: directoryTreeBytes(logDir), logDir, recoveryEligible: false };
  }
  const jobId = leftover?.jobId ?? target;
  const job = readMetaFile(path.join(logDir, "meta.json"), root, jobId);
  if (!job && leftover?.kind === "prune") {
    return { target, kind: "prune", jobId, bytes: directoryTreeBytes(logDir), logDir, recoveryEligible: false };
  }
  if (!job) throw new Error(`Async-shell job metadata is missing or invalid: ${target}`);
  assertNotManagedWorkerEvidence(job, managedWorkerJobIds);
  if (leftover?.kind === "prune" && !isTerminal(job.status)) {
    assertPrunablePendingArtifact(job, jobId);
    return { target, kind: "prune", jobId, status: job.status, bytes: directoryTreeBytes(logDir), logDir, recoveryEligible: false };
  }
  assertPrunableAsyncShellJob(job, jobId);
  if (leftover === undefined) {
    if (realpathSync(job.logDir) !== realLogDir) throw new Error(`Async-shell job metadata path escapes its registry: ${jobId}`);
  }
  return {
    target,
    kind: leftover?.kind ?? "job",
    jobId,
    status: job.status,
    bytes: directoryTreeBytes(logDir),
    logDir,
    recoveryEligible: leftover?.kind === "prune" && !existsSync(path.join(root, jobId)) && hasRecoverableAsyncShellPruneEvidence(logDir)
  };
}

function hasRecoverableAsyncShellPruneEvidence(logDir: string): boolean {
  for (const name of ["meta.json", "stdout.log", "stderr.log"]) {
    const candidate = path.join(logDir, name);
    try {
      const info = lstatSync(candidate);
      if (!info.isFile() || info.isSymbolicLink()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function assertNotManagedWorkerEvidence(job: JobMeta, managedWorkerJobIds: ReadonlySet<string>): void {
  const reason = managedWorkerEvidenceReason(job as unknown as Record<string, unknown>, managedWorkerJobIds);
  if (reason !== undefined) throw new Error(`${job.jobId}: ${reason}`);
}

function assertPrunablePendingArtifact(job: JobMeta, jobId: string): void {
  const live = jobs.get(jobId);
  if (job.owner !== undefined) throw new Error(`Worker-owned async artifact must be removed through worker cleanup: ${jobId}`);
  if (live !== undefined && (!isTerminal(live.status) || live.activeWaiters > 0)) throw new Error(`Async-shell job is still active: ${jobId}`);
  if (live?.completionFollowUpQueued) throw new Error(`Async-shell job still has a queued completion follow-up: ${jobId}`);
  if (isAsyncJobExecutionAlive(job.pid, job.processToken)) throw new Error(`Async-shell job process identity is still alive: ${jobId}`);
}

function assertPrunableAsyncShellJob(job: JobMeta, jobId: string): void {
  const live = jobs.get(jobId);
  if (job.owner !== undefined) throw new Error(`Worker-owned async job must be removed through worker cleanup: ${jobId}`);
  if (!isTerminal(job.status) || job.status === "unknown") throw new Error(`Async-shell job is not terminal: ${jobId} (${job.status})`);
  if (live !== undefined && (!isTerminal(live.status) || live.activeWaiters > 0)) throw new Error(`Async-shell job is still active: ${jobId}`);
  if (job.notifyOnExit && !job.completionNotified) throw new Error(`Async-shell job still has undelivered completion evidence: ${jobId}`);
  if (live?.completionFollowUpQueued) throw new Error(`Async-shell job still has a queued completion follow-up: ${jobId}`);
  if (isAsyncJobExecutionAlive(job.pid, job.processToken)) throw new Error(`Async-shell job process identity is still alive: ${jobId}`);
}

function directoryTreeBytes(target: string): number {
  const info = lstatSync(target);
  if (info.isSymbolicLink()) return 0;
  if (!info.isDirectory()) return info.isFile() ? info.size : 0;
  return readdirSync(target, { withFileTypes: true }).reduce((total, entry) => total + directoryTreeBytes(path.join(target, entry.name)), 0);
}

export function previewAsyncShellPrune(
  context: Pick<ExtensionContext, "cwd">,
  targets: string[],
  managedWorkerJobIds: ReadonlySet<string> = readManagedWorkerHostJobIds()
): AsyncShellPruneEntry[] {
  if (targets.length === 0) throw new Error(buildAsyncShellPruneUsage());
  if (targets.length > 250) throw new Error("Prune accepts at most 250 exact targets.");
  const root = path.join(jobsRoot(context.cwd), "jobs");
  const realRoot = realpathSync(root);
  return targets.map((target) => previewAsyncShellPruneEntry(root, realRoot, target, managedWorkerJobIds));
}

export function pruneAsyncShellJobs(context: Pick<ExtensionContext, "cwd">, targets: string[]): AsyncShellPruneEntry[] {
  const entries = previewAsyncShellPrune(context, targets);
  const renamed: Array<{ entry: AsyncShellPruneEntry; trash: string }> = [];
  try {
    for (const entry of entries) {
      const trash = path.join(path.dirname(entry.logDir), `.prune-${entry.jobId}-${randomUUID()}`);
      renameSync(entry.logDir, trash);
      renamed.push({ entry, trash });
    }
  } catch (error) {
    for (const item of renamed.reverse()) {
      try { renameSync(item.trash, item.entry.logDir); } catch {}
    }
    invalidateAsyncShellRetentionSnapshot(context);
    throw error;
  }
  let removed = 0;
  try {
    for (const item of renamed) {
      rmSync(item.trash, { recursive: true, force: false });
      removed += 1;
    }
  } catch (error) {
    for (const item of renamed.slice(0, removed)) if (item.entry.kind === "job") forgetAsyncShellJob(item.entry.jobId);
    // Do not rename a partially removed directory back to a canonical job ID.
    // Complete entries remain under their classified .prune-* names and can be
    // recovered through the exact preview/confirm path.
    invalidateAsyncShellRetentionSnapshot(context);
    const retained = renamed.slice(removed).filter((item) => existsSync(item.trash)).map((item) => path.basename(item.trash));
    throw new Error(`${error instanceof Error ? error.message : String(error)}${retained.length > 0 ? `; retained classified purge/recovery residue: ${retained.join(", ")}` : ""}`);
  }
  for (const item of renamed) if (item.entry.kind === "job") forgetAsyncShellJob(item.entry.jobId);
  subtractAsyncShellRetentionEntries(context, entries);
  return entries;
}

export function recoverAsyncShellPruneLeftovers(context: Pick<ExtensionContext, "cwd">, targets: string[]): AsyncShellPruneEntry[] {
  const entries = previewAsyncShellPrune(context, targets);
  for (const entry of entries) {
    if (entry.kind !== "prune" || !entry.recoveryEligible) throw new Error(`Async-shell leftover is not recoverable: ${entry.target}`);
  }
  const root = path.join(jobsRoot(context.cwd), "jobs");
  const recovered: AsyncShellPruneEntry[] = [];
  try {
    for (const entry of entries) {
      const destination = path.join(root, entry.jobId);
      if (existsSync(destination)) throw new Error(`Cannot recover ${entry.target}; ${entry.jobId} already exists.`);
      renameSync(entry.logDir, destination);
      recovered.push(entry);
    }
  } catch (error) {
    for (const entry of recovered.reverse()) {
      try { renameSync(path.join(root, entry.jobId), entry.logDir); } catch {}
    }
    invalidateAsyncShellRetentionSnapshot(context);
    throw error;
  }
  invalidateAsyncShellRetentionSnapshot(context);
  return entries;
}

function withoutRetentionEntries(snapshot: AsyncShellRetentionSnapshot, removedNames: ReadonlySet<string>): AsyncShellRetentionSnapshot {
  const entries = snapshot.entries.filter((entry) => !removedNames.has(entry.name));
  const recentJobs = snapshot.recentJobs.filter((job) => typeof job.jobId !== "string" || !removedNames.has(job.jobId));
  return { ...snapshot, entries, recentJobs, totals: summarizeAsyncShellRetentionEntries(entries) };
}

function subtractAsyncShellRetentionEntries(context: Pick<ExtensionContext, "cwd">, entries: AsyncShellPruneEntry[]): void {
  const { state } = retentionState(context);
  state.removedNames ??= new Set<string>();
  for (const entry of entries) state.removedNames.add(entry.target);
  if (state.snapshot !== undefined) state.snapshot = withoutRetentionEntries(state.snapshot, state.removedNames);
}

function invalidateAsyncShellRetentionSnapshot(context: Pick<ExtensionContext, "cwd">): void {
  const { state } = retentionState(context);
  state.snapshot = undefined;
  state.mutationRevision = (state.mutationRevision ?? 0) + 1;
  // Preserve an in-flight scan so another command joins it rather than starting
  // a second full scan. A stale completion is discarded; the next request starts
  // one fresh scan.
}

function forgetAsyncShellJob(jobId: string): void {
  jobs.delete(jobId);
  pendingCompletionNotifications.delete(jobId);
  scheduledCompletionJobIds.delete(jobId);
  for (const [deliveryId, batch] of completionDeliveryBatches) {
    batch.jobIds.delete(jobId);
    if (batch.jobIds.size === 0) completionDeliveryBatches.delete(deliveryId);
  }
  notifyAsyncShellActivity();
}

export async function handleAsyncShellPruneCommand(context: ExtensionCommandContext, rawArgs: string): Promise<void> {
  let args: AsyncShellPruneArgs;
  try {
    args = parseAsyncShellPruneArgs(rawArgs);
  } catch (error) {
    context.ui.notify(error instanceof Error ? error.message : String(error), "error");
    return;
  }
  if (args.help) {
    context.ui.notify(buildAsyncShellPruneUsage(), "info");
    return;
  }
  try {
    if (args.inventory !== undefined) {
      const state = beginAsyncShellRetentionRefresh(context);
      if (state.snapshot === undefined) {
        if (state.lastError !== undefined) {
          context.ui.notify(`Async-shell inventory protection failed closed: ${state.lastError}${state.scan !== undefined ? " A background retry is in progress." : ""}`, "error");
          return;
        }
        const progress = state.progress;
        context.ui.notify(progress && progress.total > 0
          ? `Async-shell inventory scan in progress: ${progress.scanned}/${progress.total} entries. Run the same command again for the latest completed snapshot.`
          : "Async-shell inventory scan started asynchronously. Run the same command again for progress or the latest completed snapshot.", "info");
        return;
      }
      const page = asyncShellPrunePageFromSnapshot(state.snapshot, args.after, args.limit, args.inventory);
      const total = args.inventory === "eligible" ? page.snapshot.totals.eligible
        : args.inventory === "ineligible" ? page.snapshot.totals.ineligible
          : page.snapshot.totals.leftovers;
      const pageBytes = page.entries.reduce((sum, entry) => sum + entry.bytes, 0);
      const exactTargets = page.entries.map((entry) => entry.name);
      const actionableTargets = page.entries
        .filter((entry) => entry.kind === "eligible" || entry.kind === "pending" || entry.kind === "prune")
        .map((entry) => entry.name);
      context.ui.notify([
        `${capitalize(args.inventory)} inventory: ${total.count} total (${formatBytes(total.bytes)}); page ${page.entries.length} (${formatBytes(pageBytes)}). Registry: ${page.snapshot.totals.directories} stored entries, ${formatBytes(page.snapshot.totals.bytes)}.`,
        `Snapshot ${page.snapshot.scannedAt}; ${state.progress && state.progress.total > 0 ? `refresh ${state.progress.scanned}/${state.progress.total}` : "refresh started"}.`,
        state.lastError === undefined ? undefined : `Protection warning: latest refresh failed closed: ${state.lastError}`,
        `Eligible ${page.snapshot.totals.eligible.count} (${formatBytes(page.snapshot.totals.eligible.bytes)}); ineligible ${page.snapshot.totals.ineligible.count} (${formatBytes(page.snapshot.totals.ineligible.bytes)}); leftovers ${page.snapshot.totals.leftovers.count} (${formatBytes(page.snapshot.totals.leftovers.bytes)}: ${page.snapshot.totals.pending.count} pending, ${page.snapshot.totals.prune.count} prune, ${page.snapshot.totals.unknownLeftovers.count} unknown).`,
        ...page.entries.map((entry) => `${entry.name} · ${entry.kind}${entry.status ? `/${entry.status}` : ""} · ${formatBytes(entry.bytes)} · ${entry.reason}`),
        exactTargets.length > 0 ? `Exact IDs: ${exactTargets.join(" ")}` : "No exact IDs in this page.",
        actionableTargets.length > 0 ? `Preview actionable exact targets: /async:prune ${actionableTargets.join(" ")}` : undefined,
        page.nextAfter === undefined ? "End of inventory." : `Next page: /async:prune --${args.inventory} --after ${page.nextAfter} --limit ${args.limit}`
      ].filter((line): line is string => line !== undefined).join("\n"), "info");
      return;
    }
    const entries = args.confirm
      ? args.recover ? recoverAsyncShellPruneLeftovers(context, args.targets) : pruneAsyncShellJobs(context, args.targets)
      : previewAsyncShellPrune(context, args.targets);
    const bytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    const action = args.recover ? args.confirm ? "Recovered" : "Recovery preview" : args.confirm ? "Pruned" : "Prune preview";
    context.ui.notify(
      `${action}: ${entries.length} target${entries.length === 1 ? "" : "s"}, ${formatBytes(bytes)}\n${entries.map((entry) => `${entry.target} · ${entry.kind}${entry.status ? `/${entry.status}` : ""}${entry.kind === "prune" ? entry.recoveryEligible ? " · recoverable" : " · purge-only" : ""} · ${formatBytes(entry.bytes)}`).join("\n")}${args.confirm ? "" : `\nRun the same exact command with --confirm to ${args.recover ? "recover" : "delete"}.`}`,
      args.confirm ? "info" : "warning"
    );
  } catch (error) {
    context.ui.notify(error instanceof Error ? error.message : String(error), "error");
  }
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function parseAsyncShellViewerArgs(rawArgs: string): AsyncShellViewerArgs {
  const tokens = rawArgs.trim() === "" ? [] : rawArgs.trim().split(/\s+/);
  const result: AsyncShellViewerArgs = {
    help: false,
    stream: "both",
    tailLines: ASYNC_SHELL_VIEWER_DEFAULT_TAIL_LINES,
    follow: false
  };

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === "--help" || token === "-h") {
      result.help = true;
      continue;
    }
    if (token === "--follow" || token === "-f") {
      result.follow = true;
      continue;
    }
    if (token === "--stream") {
      const stream = tokens[index + 1];
      if (stream !== "both" && stream !== "stdout" && stream !== "stderr") {
        throw new Error(`${buildAsyncShellViewerUsage()}\n\n--stream requires one of: both, stdout, stderr.`);
      }
      result.stream = stream;
      index += 1;
      continue;
    }
    if (token === "--tail") {
      const rawLines = tokens[index + 1];
      const lines = rawLines === undefined ? Number.NaN : Number(rawLines);
      if (!Number.isInteger(lines) || lines < 1 || lines > SHELL_TAIL_MAX_LINES) {
        throw new Error(`${buildAsyncShellViewerUsage()}\n\n--tail requires an integer from 1 to ${SHELL_TAIL_MAX_LINES}.`);
      }
      result.tailLines = lines;
      index += 1;
      continue;
    }
    if (token.startsWith("-")) {
      throw new Error(`${buildAsyncShellViewerUsage()}\n\nUnknown option: ${token}`);
    }
    if (result.jobId !== undefined) {
      throw new Error(`${buildAsyncShellViewerUsage()}\n\nProvide at most one job id.`);
    }
    result.jobId = token;
  }

  return result;
}

export function buildAsyncShellViewerUsage(): string {
  return [
    "Usage: /async:view [job-id] [--stream both|stdout|stderr] [--tail 1..500] [--follow]",
    "",
    "Without a job id, choose from up to 100 recent jobs in the current async-shell project registry.",
    "The viewer reads bounded tails from canonical logs. ↑/↓ and PgUp/PgDn scroll; Home/End jump; s/Tab changes stream; r refreshes; f toggles live follow; Esc/q closes without stopping the job."
  ].join("\n");
}

export async function handleAsyncShellViewerCommand(context: ExtensionCommandContext, rawArgs: string, jobRoot?: string): Promise<void> {
  let args: AsyncShellViewerArgs;
  try {
    args = parseAsyncShellViewerArgs(rawArgs);
  } catch (error) {
    context.ui.notify(error instanceof Error ? error.message : String(error), "error");
    return;
  }

  if (args.help) {
    context.ui.notify(buildAsyncShellViewerUsage(), "info");
    return;
  }
  if (!context.hasUI || context.mode !== "tui") {
    context.ui.notify("/async:view requires interactive Pi TUI mode.", "warning");
    return;
  }

  let jobId = args.jobId;
  if (jobRoot !== undefined && jobId === undefined) {
    context.ui.notify("An exact managed-worker job id is required.", "error");
    return;
  }
  if (jobId === undefined) {
    try {
      jobId = await pickAsyncShellViewerJob(context);
    } catch (error) {
      context.ui.notify(`Could not list async-shell jobs: ${error instanceof Error ? error.message : String(error)}`, "error");
      return;
    }
  }
  if (jobId === undefined) {
    return;
  }

  let initialSnapshot: AsyncShellViewerSnapshot;
  try {
    initialSnapshot = loadAsyncShellViewerSnapshot(context, jobId, args.stream, args.tailLines, jobRoot);
  } catch (error) {
    context.ui.notify(error instanceof Error ? error.message : String(error), "error");
    return;
  }

  try {
    await context.ui.custom<void>((tui, _theme, _keybindings, done) => createAsyncShellViewerComponent({
      tui,
      getTheme: () => context.ui.theme,
      initialSnapshot,
      initialStream: args.stream,
      tailLines: args.tailLines,
      follow: args.follow,
      loadSnapshot: (stream, tailLines) => loadAsyncShellViewerSnapshot(context, jobId, stream, tailLines, jobRoot),
      done
    }));
  } catch (error) {
    context.ui.notify(error instanceof Error ? error.message : String(error), "error");
  }
}

async function pickAsyncShellViewerJob(context: ExtensionCommandContext): Promise<string | undefined> {
  const hadSnapshot = latestAsyncShellRetentionSnapshot(context) !== undefined;
  const recentJobs = await listJobs(context, ASYNC_SHELL_VIEWER_MAX_JOBS);
  if (recentJobs.length === 0) {
    const retentionError = retentionState(context).state.lastError;
    context.ui.notify(retentionError !== undefined
      ? `Async-shell history protection failed closed: ${retentionError}`
      : hadSnapshot
        ? `No async-shell jobs found under ${jobsRoot(context.cwd)}.`
        : "Async-shell history scan started in the background. Run /async:view again for the latest completed snapshot.", retentionError !== undefined || hadSnapshot ? "warning" : "info");
    return undefined;
  }

  const selected = await context.ui.custom<string | undefined>((tui, theme, _keybindings, done) => {
    return createAsyncShellViewerPicker(recentJobs, theme, tui, done);
  });
  return selected;
}

function createAsyncShellViewerPicker(jobsList: JobMeta[], theme: Theme, tui: TUI, done: (jobId: string | undefined) => void): Component {
  const items: SelectItem[] = jobsList.map((job) => ({
    value: job.jobId,
    label: sanitizeAsyncShellViewerText(`${viewerStatusGlyph(job.status)} ${job.job_name ?? shortDisplayId(job.jobId)} · ${truncateOneLine(job.command, 72)}`),
    description: sanitizeAsyncShellViewerText(`${job.status} · ${job.startedAt} · ${job.cwd}`)
  }));
  const selectList = new SelectList(items, Math.min(items.length, 14), {
    selectedPrefix: (text: string) => theme.fg("accent", text),
    selectedText: (text: string) => theme.fg("accent", text),
    description: (text: string) => theme.fg("muted", text),
    scrollInfo: (text: string) => theme.fg("dim", text),
    noMatch: (text: string) => theme.fg("warning", text)
  });
  selectList.onSelect = (item) => done(item.value);
  selectList.onCancel = () => done(undefined);

  const container = new Container();
  container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));
  container.addChild(new Text(theme.fg("accent", theme.bold("View async-shell output")), 1, 0));
  container.addChild(selectList);
  container.addChild(new Text(theme.fg("dim", "↑↓ navigate • Enter view • Esc cancel"), 1, 0));
  container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));

  return {
    render(width: number): string[] {
      return container.render(width);
    },
    invalidate(): void {
      container.invalidate();
    },
    handleInput(data: string): void {
      if (matchesKey(data, Key.ctrl("c"))) {
        done(undefined);
        return;
      }
      selectList.handleInput(data);
      tui.requestRender();
    }
  };
}

export function loadAsyncShellViewerSnapshot(
  context: Pick<ExtensionContext, "cwd">,
  jobId: string,
  stream: AsyncShellViewerStream,
  tailLines: number,
  jobRoot?: string
): AsyncShellViewerSnapshot {
  const job = requireJob(context as ExtensionContext, jobId, jobRoot);
  const boundedTailLines = clampInteger(tailLines, 1, SHELL_TAIL_MAX_LINES);
  const selected = stream === "both" ? selectedStreams() : selectedStreams(stream);
  const streams = selected.map((selectedStream): AsyncShellViewerStreamSnapshot => {
    const logPath = logPathForStream(job, selectedStream);
    const logExists = existsSync(logPath);
    return {
      stream: selectedStream,
      logPath,
      exists: logExists,
      content: sanitizeAsyncShellViewerText(readLogTail(logPath, boundedTailLines, SHELL_TAIL_MAX_CHARS))
    };
  });

  return {
    job: publicJob(job),
    projectRoot: jobRoot === undefined ? jobsRoot(context.cwd) : path.resolve(jobRoot),
    streams,
    outputLines: buildAsyncShellViewerOutputLines(streams),
    refreshedAt: new Date().toISOString()
  };
}

export function sanitizeAsyncShellViewerText(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/\t/g, "    ")
    .replace(/\r/g, "�")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "�");
}

function buildAsyncShellViewerOutputLines(streams: AsyncShellViewerStreamSnapshot[]): string[] {
  const lines: string[] = [];
  for (const stream of streams) {
    if (lines.length > 0) {
      lines.push("");
    }
    lines.push(sanitizeAsyncShellViewerText(`--- ${stream.stream} · ${stream.logPath} ---`));
    if (!stream.exists) {
      lines.push("(log file has not been created)");
      continue;
    }
    if (stream.content.length === 0) {
      lines.push("(no output)");
      continue;
    }
    lines.push(...stream.content.split(/\r?\n/));
  }
  return lines;
}

export function buildAsyncShellViewerFrame(
  theme: Theme,
  state: AsyncShellViewerRenderState,
  width: number,
  height: number
): AsyncShellViewerFrame {
  const safeWidth = Math.max(1, width);
  const safeHeight = Math.max(12, height);
  const job = state.snapshot.job;
  const border = theme.fg("borderAccent", "─".repeat(safeWidth));
  const status = formatAsyncShellViewerStatus(job);
  const header = [
    border,
    theme.fg("accent", theme.bold("Async shell output")),
    `${theme.fg(statusColor(job.status), sanitizeAsyncShellViewerText(status))} ${theme.fg("muted", sanitizeAsyncShellViewerText(`· ${job.job_name ?? shortDisplayId(job.jobId)} · ${job.jobId}`))}`,
    theme.fg("dim", `cwd: ${sanitizeAsyncShellViewerText(job.cwd)}`),
    theme.fg("dim", `command: ${sanitizeAsyncShellViewerText(truncateOneLine(job.command, Math.max(20, safeWidth - 9)))}`),
    ...(job.error === undefined ? [] : [theme.fg("error", `job note: ${sanitizeAsyncShellViewerText(job.error)}`)]),
    theme.fg("dim", `registry: ${sanitizeAsyncShellViewerText(state.snapshot.projectRoot)}`),
    theme.fg("muted", `stream=${state.stream} · tail≤${state.tailLines} lines/stream · follow=${state.following ? "on" : "off"} · refreshed=${state.snapshot.refreshedAt}`),
    theme.fg("dim", "↑↓ or j/k scroll • PgUp/PgDn page • Home/End or g/G jump"),
    theme.fg("dim", "s/Tab stream • r refresh • f follow • Esc/Ctrl+C/q close"),
    ...(state.error === undefined ? [] : [theme.fg("error", state.error)]),
    border
  ];
  const footerRows = 2;
  const pageSize = Math.max(1, safeHeight - header.length - footerRows);
  const maxTopLine = Math.max(0, state.snapshot.outputLines.length - pageSize);
  const topLine = state.pinnedToEnd ? maxTopLine : Math.max(0, Math.min(state.topLine, maxTopLine));
  const visible = state.snapshot.outputLines.slice(topLine, topLine + pageSize).map((line) => {
    const rendered = line.startsWith("--- ")
      ? theme.fg("toolTitle", line)
      : line.startsWith("(") && line.endsWith(")")
        ? theme.fg("dim", line)
        : line;
    return truncateToWidth(rendered, safeWidth, "", false);
  });
  const total = state.snapshot.outputLines.length;
  const first = total === 0 ? 0 : topLine + 1;
  const last = Math.min(total, topLine + visible.length);
  const footer = [
    border,
    theme.fg("muted", `lines ${first}-${last} of ${total} bounded viewer lines${state.stream === "both" ? " · stdout/stderr are grouped, not chronologically merged" : ""}`)
  ];

  return {
    lines: [...header, ...visible, ...footer].map((line) => truncateToWidth(line, safeWidth, "", false)),
    topLine,
    pageSize
  };
}

type AsyncShellViewerComponentOptions = {
  tui: TUI;
  getTheme: () => Theme;
  initialSnapshot: AsyncShellViewerSnapshot;
  initialStream: AsyncShellViewerStream;
  tailLines: number;
  follow: boolean;
  loadSnapshot: (stream: AsyncShellViewerStream, tailLines: number) => AsyncShellViewerSnapshot;
  done: (result: void) => void;
  followIntervalMs?: number;
};

export function createAsyncShellViewerComponent(options: AsyncShellViewerComponentOptions): Component & { dispose(): void } {
  let followTimer: NodeJS.Timeout | undefined;
  let lastPageSize = 1;
  const state: AsyncShellViewerRenderState = {
    snapshot: options.initialSnapshot,
    stream: options.initialStream,
    tailLines: options.tailLines,
    following: false,
    topLine: 0,
    pinnedToEnd: true
  };

  const stopFollowing = () => {
    if (followTimer !== undefined) {
      clearInterval(followTimer);
      followTimer = undefined;
    }
    state.following = false;
  };

  const refresh = (pinToEnd: boolean) => {
    try {
      state.snapshot = options.loadSnapshot(state.stream, state.tailLines);
      state.error = undefined;
      state.pinnedToEnd = pinToEnd;
      if (state.following && state.snapshot.job.status !== "running") {
        stopFollowing();
      }
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error);
      stopFollowing();
    }
    options.tui.requestRender();
  };

  const startFollowing = () => {
    if (state.snapshot.job.status !== "running") {
      state.error = "Live follow is available only while the job is running.";
      options.tui.requestRender();
      return;
    }
    if (followTimer !== undefined) {
      return;
    }
    state.following = true;
    state.pinnedToEnd = true;
    state.error = undefined;
    followTimer = setInterval(() => refresh(true), options.followIntervalMs ?? ASYNC_SHELL_VIEWER_FOLLOW_INTERVAL_MS);
    followTimer.unref?.();
    options.tui.requestRender();
  };

  const close = () => {
    stopFollowing();
    options.done();
  };

  const move = (delta: number) => {
    state.pinnedToEnd = false;
    state.topLine = Math.max(0, state.topLine + delta);
    options.tui.requestRender();
  };

  const cycleStream = () => {
    const order: AsyncShellViewerStream[] = ["both", "stdout", "stderr"];
    state.stream = order[(order.indexOf(state.stream) + 1) % order.length];
    state.topLine = 0;
    state.pinnedToEnd = true;
    refresh(true);
  };

  const component: Component & { dispose(): void } = {
    render(width: number): string[] {
      const frame = buildAsyncShellViewerFrame(options.getTheme(), state, width, options.tui.terminal.rows);
      state.topLine = frame.topLine;
      lastPageSize = frame.pageSize;
      return frame.lines;
    },
    invalidate(): void {},
    handleInput(data: string): void {
      if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c")) || data === "q" || data === "Q") {
        close();
        return;
      }
      if (matchesKey(data, Key.up) || data === "k" || data === "K") {
        move(-1);
        return;
      }
      if (matchesKey(data, Key.down) || data === "j" || data === "J") {
        move(1);
        return;
      }
      if (matchesKey(data, Key.pageUp)) {
        move(-lastPageSize);
        return;
      }
      if (matchesKey(data, Key.pageDown)) {
        move(lastPageSize);
        return;
      }
      if (matchesKey(data, Key.home) || data === "g") {
        state.pinnedToEnd = false;
        state.topLine = 0;
        options.tui.requestRender();
        return;
      }
      if (matchesKey(data, Key.end) || data === "G") {
        state.pinnedToEnd = true;
        options.tui.requestRender();
        return;
      }
      if (matchesKey(data, Key.tab) || data === "s" || data === "S") {
        cycleStream();
        return;
      }
      if (data === "r" || data === "R") {
        refresh(state.pinnedToEnd);
        return;
      }
      if (data === "f" || data === "F") {
        if (state.following) {
          stopFollowing();
          options.tui.requestRender();
        } else {
          startFollowing();
        }
      }
    },
    dispose(): void {
      stopFollowing();
    }
  };

  if (options.follow) {
    startFollowing();
  }
  return component;
}

function formatAsyncShellViewerStatus(job: JobMeta): string {
  const duration = job.durationMs === undefined ? "" : ` · ${formatDuration(job.durationMs)}`;
  const exit = job.exitCode === undefined || job.exitCode === null ? "" : ` · exit ${job.exitCode}`;
  const signal = job.signal === undefined || job.signal === null ? "" : ` · ${job.signal}`;
  return `${job.status}${duration}${exit}${signal}`;
}

function viewerStatusGlyph(status: JobStatus): string {
  if (status === "exited") return "✓";
  if (status === "failed") return "✗";
  if (status === "cancelled") return "■";
  if (status === "running") return "●";
  return "?";
}

function statusColor(status: JobStatus): "success" | "error" | "warning" | "muted" {
  if (status === "exited") return "success";
  if (status === "failed") return "error";
  if (status === "running") return "warning";
  return "muted";
}

function formatAsyncShellDeliveryBacklog(
  context: Pick<ExtensionContext, "cwd"> & Partial<Pick<ExtensionContext, "sessionManager">>
): string {
  let sessionId: string | undefined;
  try { sessionId = context.sessionManager?.getSessionId(); } catch {}
  if (!sessionId) return "Completion delivery backlog: unavailable without an exact session ID.";
  const claimedIds = new Set<string>();
  let batches = 0;
  for (const batch of completionDeliveryBatches.values()) {
    if (batch.originSessionId !== sessionId) continue;
    const matching = Array.from(batch.jobIds).filter((jobId) => jobs.get(jobId)?.originProjectCwd === context.cwd);
    if (matching.length === 0) continue;
    batches += 1;
    matching.forEach((jobId) => claimedIds.add(jobId));
  }
  const unsentIds = Array.from(pendingCompletionNotifications.values())
    .filter((job) => job.originSessionId === sessionId && job.originProjectCwd === context.cwd && !job.reportedInBand && job.notifyOnExit && !job.completionFollowUpQueued)
    .map((job) => job.jobId);
  const exact = [...claimedIds, ...unsentIds].slice(0, 20);
  return `Completion delivery backlog: ${claimedIds.size} claimed in ${batches} unreceipted batch${batches === 1 ? "" : "es"}; ${unsentIds.length} unsent.${exact.length > 0 ? ` Exact job IDs (up to 20): ${exact.join(" ")}` : ""}`;
}

function buildLatestAsyncShellStatusText(context: Pick<ExtensionContext, "cwd"> & Partial<Pick<ExtensionContext, "sessionManager">>): string {
  const root = jobsRoot(context.cwd);
  const state = beginAsyncShellRetentionRefresh(context);
  if (state.snapshot === undefined) {
    const progress = state.progress;
    return [
      "Async shell status",
      "",
      `Job root: ${root}`,
      `Job root state: ${describePathAccess(root)}`,
      formatAsyncShellDeliveryBacklog(context),
      state.lastError !== undefined
        ? `Storage protection failed closed: ${state.lastError}${state.scan !== undefined ? " A background retry is in progress." : ""}`
        : progress && progress.total > 0
          ? `Storage scan in progress: ${progress.scanned}/${progress.total} entries. Run /async:status again for the latest completed snapshot.`
          : "Storage scan started asynchronously. Run /async:status again for progress or the latest completed snapshot."
    ].join("\n");
  }
  const totals = state.snapshot.totals;
  const progress = state.progress;
  return [
    "Async shell status",
    "",
    `Job root: ${root}`,
    `Job root state: ${describePathAccess(root)}`,
    `Latest storage snapshot: ${state.snapshot.scannedAt} (${formatDuration(state.snapshot.durationMs)} scan)`,
    `Stored entries: ${totals.directories}, ${formatBytes(totals.bytes)}`,
    `Eligible: ${totals.eligible.count}, ${formatBytes(totals.eligible.bytes)}; ineligible: ${totals.ineligible.count}, ${formatBytes(totals.ineligible.bytes)}; leftovers: ${totals.leftovers.count}, ${formatBytes(totals.leftovers.bytes)}`,
    `Leftovers: ${totals.pending.count} pending (${formatBytes(totals.pending.bytes)}), ${totals.prune.count} prune (${formatBytes(totals.prune.bytes)}), ${totals.unknownLeftovers.count} unknown (${formatBytes(totals.unknownLeftovers.bytes)})`,
    formatAsyncShellDeliveryBacklog(context),
    state.lastError !== undefined
      ? `Storage protection warning: latest refresh failed closed: ${state.lastError}${state.scan !== undefined ? " A background retry is in progress." : ""}`
      : progress && progress.total > 0 ? `Refresh in progress: ${progress.scanned}/${progress.total} entries.` : "Refresh started asynchronously."
  ].join("\n");
}

export async function buildAsyncShellStatusText(context: Pick<ExtensionContext, "cwd"> & Partial<Pick<ExtensionContext, "sessionManager">>): Promise<string> {
  const root = jobsRoot(context.cwd);
  const snapshot = await refreshAsyncShellRetentionSnapshot(context);
  const recentJobs = jobsFromRetentionSnapshot(context as ExtensionContext, snapshot, 20);
  const running = recentJobs.filter((job) => job.status === "running").length;
  const terminal = recentJobs.length - running;
  const totals = snapshot.totals;
  return [
    "Async shell status",
    "",
    `Job root: ${root}`,
    `Job root state: ${describePathAccess(root)}`,
    `Storage snapshot: ${snapshot.scannedAt} (${formatDuration(snapshot.durationMs)} scan)`,
    `Stored entries: ${totals.directories}, ${formatBytes(totals.bytes)}`,
    `Eligible: ${totals.eligible.count}, ${formatBytes(totals.eligible.bytes)}; ineligible: ${totals.ineligible.count}, ${formatBytes(totals.ineligible.bytes)}; leftovers: ${totals.leftovers.count}, ${formatBytes(totals.leftovers.bytes)}`,
    `Leftovers: ${totals.pending.count} pending (${formatBytes(totals.pending.bytes)}), ${totals.prune.count} prune (${formatBytes(totals.prune.bytes)}), ${totals.unknownLeftovers.count} unknown (${formatBytes(totals.unknownLeftovers.bytes)})`,
    formatAsyncShellDeliveryBacklog(context),
    `Recent jobs: ${recentJobs.length} (${running} running, ${terminal} terminal or detached)`,
    running > 0 ? "Use /async:view for provider-free human viewing, shell_status without a jobId to list jobs, shell_read for model inspection, or shell_cancel to stop a running job. Do not poll; completion notices will be batched into history and resume the agent." : "No running jobs in the recent async-shell registry. Use /async:view to inspect historical output.",
    totals.leftovers.count > 0 ? "Inspect bounded exact leftover IDs with /async:prune --leftovers. Recovery or deletion requires exact preview and confirmation." : undefined,
    recentJobs.some((job) => job.status === "unknown") ? "Some jobs were started by a previous Pi process and are no longer attached." : undefined
  ].filter((line): line is string => line !== undefined).join("\n");
}

export function describePathAccess(targetPath: string): string {
  if (!existsSync(targetPath)) {
    const parent = path.dirname(targetPath);
    return existsSync(parent) ? `absent; parent ${describeExistingPathAccess(parent)}` : "absent; parent directory is missing";
  }
  return describeExistingPathAccess(targetPath);
}

function describeExistingPathAccess(targetPath: string): string {
  try {
    const stat = statSync(targetPath);
    const kind = stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other";
    const readable = hasAccess(targetPath, constants.R_OK) ? "readable" : "not readable";
    const writable = hasAccess(targetPath, constants.W_OK) ? "writable" : "not writable";
    return `${kind}, ${readable}, ${writable}`;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `unavailable: ${message}`;
  }
}

function hasAccess(targetPath: string, mode: number): boolean {
  try {
    accessSync(targetPath, mode);
    return true;
  } catch {
    return false;
  }
}

function assertWorkerRunAcceptsSideEffects(): void {
  if (!workerOwnerFromEnvironment()) return;
  const inProcessState = Reflect.get(globalThis, Symbol.for("pi.worker.admission-state"));
  if (inProcessState !== undefined && inProcessState !== "open") throw new Error("Managed worker shell_start is sealed during or after worker_result_submit admission.");
  if (process.env.PI_WORKER_HOST_RPC === "1") {
    if (inProcessState === undefined) throw new Error("Managed Sandbox worker runtime admission state is unavailable.");
    return;
  }
  const resultFile = process.env.PI_WORKER_RESULT_FILE?.trim();
  if (!resultFile) throw new Error("Managed worker shell_start requires PI_WORKER_RESULT_FILE.");
  const resolvedResultFile = path.resolve(resultFile);
  if (existsSync(resolvedResultFile) || existsSync(workerResultAdmissionPath(resolvedResultFile))) throw new Error("Managed worker shell_start is sealed during or after worker_result_submit admission.");
}

function prepareManagedWorkerProcess(input: {
  jobId: string;
  cwd: string;
  executable: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  workspaceRoot: string;
}): { executable: string; args: string[]; env: NodeJS.ProcessEnv; hostCwd?: string; cancellationEffect?: (signal: NodeJS.Signals) => void } {
  if (process.env.PI_WORKER_HOST_RPC === "1") return { executable: input.executable, args: input.args, env: input.env };
  if (process.env.PI_WORKER_NATIVE_TEST_SHELL === "1") {
    if (process.platform === "darwin") return prepareWorkspaceSandboxProcess({ executable: input.executable, args: input.args, env: input.env, workspaceRoot: input.workspaceRoot });
    // Explicit test-only backend: preserve ownership metadata and process-group
    // behavior on non-macOS CI without claiming production confinement.
    return { executable: input.executable, args: input.args, env: buildWorkspaceSandboxEnvironment(input.env, input.workspaceRoot) };
  }
  throw new Error("Managed worker shell execution requires the in-Sandbox runtime.");
}

function managedWorkerShellArgs(executable: string, command: string): string[] {
  const name = path.basename(executable);
  if (name === "zsh") return ["-f", "-c", command];
  if (name === "bash") return ["--noprofile", "--norc", "-c", command];
  return ["-c", command];
}

function workerOwnerFromEnvironment(): AsyncShellJobOwner | undefined {
  const workerId = process.env.PI_WORKER_ID?.trim();
  const runId = process.env.PI_WORKER_RUN_ID?.trim();
  return workerId && runId ? { kind: "worker-run", workerId, runId } : undefined;
}

function workerWorkspaceRoot(context: Pick<ExtensionContext, "cwd">): string {
  const configured = process.env.PI_WORKER_WORKSPACE_ROOT?.trim();
  if (!configured) throw new Error("Managed worker shell confinement requires PI_WORKER_WORKSPACE_ROOT.");
  const configuredRoot = realpathSync(configured);
  const contextRoot = realpathSync(context.cwd);
  if (configuredRoot !== contextRoot) {
    throw new Error(`Managed worker workspace mismatch: expected ${configuredRoot}, found ${contextRoot}.`);
  }
  return configuredRoot;
}

function sameJobOwner(left: AsyncShellJobOwner | undefined, right: AsyncShellJobOwner): boolean {
  return left?.kind === right.kind && left.workerId === right.workerId && left.runId === right.runId;
}

function jobsRoot(cwd: string): string {
  const workerRoot = process.env.PI_WORKER_ASYNC_JOB_ROOT?.trim();
  if (workerOwnerFromEnvironment()) {
    if (!workerRoot) throw new Error("Managed worker async-shell requires PI_WORKER_ASYNC_JOB_ROOT.");
    return path.resolve(workerRoot);
  }
  return path.join(path.resolve(cwd), ".pi", "async-shell");
}

function isTerminal(status: JobStatus): boolean {
  return status === "exited" || status === "failed" || status === "cancelled" || status === "unknown";
}

function expandHome(rawPath: string): string {
  if (rawPath === "~") {
    return process.env.HOME ?? rawPath;
  }

  if (rawPath.startsWith("~/")) {
    return path.join(process.env.HOME ?? "", rawPath.slice(2));
  }

  return rawPath;
}

function secondsToMilliseconds(seconds: number): number {
  return clampInteger(seconds, 1, 600) * 1000;
}

function clampInteger(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.floor(value)));
}

type RenderTheme = {
  fg(color: string, text: string): string;
  bold(text: string): string;
};

type RenderOptions = {
  expanded: boolean;
  isPartial?: boolean;
};

type RenderContext = {
  isError?: boolean;
};

function renderShellToolError(result: AgentToolResult<unknown>, theme: RenderTheme, context: RenderContext | undefined): Text | undefined {
  if (context?.isError !== true) {
    return undefined;
  }
  const text = result.content
    .map((item) => item.type === "text" ? item.text : "")
    .join("\n")
    .trim();
  const summary = text.length === 0 ? "Tool failed." : truncateOneLine(text, 160);
  return new Text(claudeToolResult(`error: ${summary}`, "error", theme), 0, 0);
}

function renderShellStartCall(args: StartInput, theme: RenderTheme): Text {
  const commands = args.commands.map(formatCommandRequest);
  const summary = commands.length === 1
    ? commands[0]
    : `${commands.length} shell commands: ${summarizeShellItems(commands, 2)}`;
  return new Text(claudeToolCall("Call", summary, theme), 0, 0);
}

function renderShellStartResult(result: AgentToolResult<StartDetails>, options: RenderOptions, theme: RenderTheme, context?: RenderContext): Text {
  const errorRow = renderShellToolError(result, theme, context);
  if (errorRow !== undefined) {
    return errorRow;
  }

  const jobsList = result.details?.jobs ?? [];
  if (jobsList.length === 0) {
    return new Text(claudeToolResult(options.isPartial ? "starting" : "done", "muted", theme), 0, 0);
  }

  return new Text(jobsList.map((job) => claudeToolResult(formatShellJobStatus(job), shellStatusColor(job), theme)).join("\n"), 0, 0);
}

function renderShellReadCall(args: ReadInput, theme: RenderTheme): Text {
  const stream = args.stream ?? "stdout/stderr";
  const mode = inferShellReadMode(args);
  if (mode === "tail") {
    const lines = args.lines ?? SHELL_TAIL_DEFAULT_LINES;
    return new Text(claudeToolCall("Read", `${shortDisplayId(args.jobId)} ${stream} tail ${lines} lines`, theme), 0, 0);
  }

  const offset = args.offset ?? 1;
  const limit = args.limit === undefined ? "end" : String(args.limit);
  return new Text(claudeToolCall("Read", `${shortDisplayId(args.jobId)} ${stream} range offset ${offset} limit ${limit}`, theme), 0, 0);
}

function renderJobCall(name: string, jobId: string, theme: RenderTheme): Text {
  return new Text(claudeToolCall(name, shortDisplayId(jobId), theme), 0, 0);
}

function renderShellStatusResult(result: AgentToolResult<JobSummaryDetails | JobListDetails>, options: RenderOptions, theme: RenderTheme, context?: RenderContext): Text {
  const errorRow = renderShellToolError(result, theme, context);
  if (errorRow !== undefined) {
    return errorRow;
  }

  if (isJobSummaryDetails(result.details)) {
    return renderJobSummaryResult(result as AgentToolResult<JobSummaryDetails>, options, theme, context);
  }

  return renderJobListResult(result as AgentToolResult<JobListDetails>, options, theme);
}

function isJobSummaryDetails(details: unknown): details is JobSummaryDetails {
  return isRecord(details) && isJobMeta(details.job);
}

function renderJobSummaryResult(result: AgentToolResult<JobSummaryDetails>, options: RenderOptions, theme: RenderTheme, context?: RenderContext, prefix?: string): Text {
  const errorRow = renderShellToolError(result, theme, context);
  if (errorRow !== undefined) {
    return errorRow;
  }

  if (options.isPartial) {
    return new Text(claudeToolResult(prefix ?? "working", "warning", theme), 0, 0);
  }

  const job = result.details?.job;
  if (job === undefined) {
    return new Text(claudeToolResult(prefix ?? "done", "muted", theme), 0, 0);
  }

  const summary = prefix === undefined
    ? formatShellJobStatus(job)
    : `${prefix} · ${formatShellJobStatus(job)}`;
  return new Text(claudeToolResult(summary, shellStatusColor(job), theme), 0, 0);
}

function renderShellReadResult(result: AgentToolResult<ShellReadDetails>, options: RenderOptions, theme: RenderTheme, context?: RenderContext): Text {
  const errorRow = renderShellToolError(result, theme, context);
  if (errorRow !== undefined) {
    return errorRow;
  }

  if (options.isPartial) {
    return new Text(claudeToolResult("reading shell output", "warning", theme), 0, 0);
  }

  const details = result.details;
  if (details === undefined) {
    return new Text(claudeToolResult("read shell output", "muted", theme), 0, 0);
  }

  const spans = details.streams.map(formatLogReadSpan).join(", ");
  const summary = spans.length === 0 ? `read · ${formatShellJobStatus(details.job)}` : `read ${spans} · ${formatShellJobStatus(details.job)}`;
  return new Text(claudeToolResult(summary, shellStatusColor(details.job), theme), 0, 0);
}

function formatLogReadSpan(stream: LogReadStreamDetails): string {
  if (stream.mode === "tail") {
    const lines = stream.requestedLines ?? SHELL_TAIL_DEFAULT_LINES;
    return stream.previewLines.length === 0 ? `${stream.stream}:tail empty` : `${stream.stream}:tail${lines}`;
  }

  if (stream.offset === undefined || stream.truncation === undefined || stream.truncation.outputLines === 0) {
    return `${stream.stream}:range empty`;
  }

  const end = stream.offset + stream.truncation.outputLines - 1;
  return `${stream.stream}:${stream.offset}:${end}`;
}

function renderJobListResult(result: AgentToolResult<JobListDetails>, options: RenderOptions, theme: RenderTheme): Text {
  if (options.isPartial) {
    return new Text(claudeToolResult("listing jobs", "warning", theme), 0, 0);
  }

  const jobsList = result.details?.jobs ?? [];
  return new Text(claudeToolResult(formatJobListStatus(jobsList), jobListStatusColor(jobsList), theme), 0, 0);
}

function renderAsyncShellMessage(details: unknown, _options: RenderOptions, theme: RenderTheme): Text {
  try {
    const jobsList = jobsFromAsyncShellMessage(details);
    if (jobsList.length === 0) {
      return new Text(claudeToolResult("async shell completed", "muted", theme), 0, 0);
    }

    if (jobsList.length === 1) {
      const job = jobsList[0];
      return new Text(claudeToolResult(formatShellJobStatus(job), shellStatusColor(job), theme), 0, 0);
    }

    return new Text(claudeToolResult(formatJobListStatus(jobsList), jobListStatusColor(jobsList), theme), 0, 0);
  } catch {
    return new Text(claudeToolResult("async shell completed", "muted", theme), 0, 0);
  }
}

function claudeToolCall(name: string, summary: string, theme: RenderTheme): string {
  return theme.fg("toolTitle", `⏺ ${theme.bold(name)}(`) + theme.fg("accent", summary) + theme.fg("toolTitle", ")…");
}

function claudeToolResult(summary: string, color: string, theme: RenderTheme): string {
  return theme.fg("muted", "⎿ ") + theme.fg(color, summary);
}

function summarizeShellItems(items: string[], limit: number): string {
  const visible = items.slice(0, limit).join(", ");
  const hidden = items.length - Math.min(items.length, limit);
  return hidden > 0 ? `${visible}, +${hidden}` : visible;
}

function formatJobListStatus(jobsList: JobMeta[]): string {
  if (jobsList.length === 0) {
    return "no jobs";
  }

  const counts = new Map<string, number>();
  for (const job of jobsList) {
    const status = shellStatusText(job);
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }

  const summary = Array.from(counts.entries())
    .map(([status, count]) => `${count} ${status}`)
    .join(", ");
  return `${jobsList.length} job${jobsList.length === 1 ? "" : "s"} · ${summary}`;
}

function jobListStatusColor(jobsList: JobMeta[]): string {
  if (jobsList.some((job) => shellStatusColor(job) === "error")) {
    return "error";
  }
  if (jobsList.some((job) => shellStatusColor(job) === "warning")) {
    return "warning";
  }
  if (jobsList.some((job) => shellStatusColor(job) === "muted")) {
    return "muted";
  }
  return "success";
}

function jobsFromAsyncShellMessage(details: unknown): JobMeta[] {
  if (isJobMeta(details)) {
    return [details];
  }

  if (isJobSummaryDetails(details)) {
    return [details.job];
  }

  if (isRecord(details) && Array.isArray(details.jobs)) {
    return details.jobs.map((entry) => {
      if (isJobMeta(entry)) return entry;
      if (isRecord(entry) && isJobMeta(entry.job)) return entry.job;
      return undefined;
    }).filter((job): job is JobMeta => job !== undefined);
  }

  return [];
}

function isJobMeta(value: unknown): value is JobMeta {
  return isRecord(value)
    && typeof value.jobId === "string"
    && typeof value.command === "string"
    && typeof value.status === "string";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function formatCommandRequest(item: StartInput["commands"][number]): string {
  const jobName = item.job_name === undefined ? "" : `${item.job_name}: `;
  return `${jobName}${truncateOneLine(item.command, 80)} (cwd ${compactDisplayPath(item.cwd)})`;
}

type ShellJobDisplay = Pick<JobMeta, "job_name" | "command" | "status" | "durationMs" | "exitCode">;

type ShellJobStatusFields = Pick<JobMeta, "status" | "exitCode">;

function formatShellJobStatus(job: ShellJobDisplay): string {
  const jobName = job.job_name === undefined ? "" : `${job.job_name}: `;
  const status = shellStatusText(job);
  const duration = job.durationMs === undefined ? "" : ` · ${formatDuration(job.durationMs)}`;
  return `${status}${duration} · ${jobName}${truncateOneLine(job.command, 80)}`;
}

function shellStatusText(job: ShellJobStatusFields): string {
  if (job.status === "running") {
    return "running";
  }
  if (job.status === "exited" && (job.exitCode === 0 || job.exitCode === undefined)) {
    return "ok";
  }
  if (job.status === "failed" && job.exitCode === 0) return "failed (process exit 0)";
  if (job.status === "failed" && job.exitCode !== undefined && job.exitCode !== null) return `exit ${job.exitCode}`;
  if (job.status === "cancelled") {
    return "cancelled";
  }
  if (job.status === "unknown") {
    return "unknown";
  }
  return job.status;
}

function shellStatusColor(job: ShellJobStatusFields): string {
  if (job.status === "running") {
    return "warning";
  }
  if (job.status === "exited" && (job.exitCode === 0 || job.exitCode === undefined)) {
    return "success";
  }
  if (job.status === "cancelled" || job.status === "unknown") {
    return "muted";
  }
  return "error";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDuration(durationMs: number): string {
  if (durationMs < 1000) {
    return `${durationMs}ms`;
  }
  return `${(durationMs / 1000).toFixed(1)}s`;
}

function shortDisplayId(jobId: string): string {
  const parts = jobId.split("_");
  return parts.length === 0 ? truncateOneLine(jobId, 18) : parts[parts.length - 1];
}

function compactDisplayPath(rawPath: string): string {
  return truncateMiddle(rawPath.replace(/\\/g, "/"), 56);
}

function truncateMiddle(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }

  const keep = maxLength - 3;
  const start = Math.ceil(keep * 0.55);
  const end = keep - start;
  return `${text.slice(0, start)}...${text.slice(text.length - end)}`;
}

function truncateOneLine(text: string, maxLength: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= maxLength ? oneLine : `${oneLine.slice(0, Math.max(0, maxLength - 3))}...`;
}

function fenced(text: string): string {
  return ["```", text, "```"].join("\n");
}

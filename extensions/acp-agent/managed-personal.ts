import { isEnrolledAgyIntent } from "../_shared/agy-personal-contract.js";
import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createAcpDelegateTool, type AcpAgentProcessConfig } from "./index.js";
import { registerLocalAgyPrimary } from "./primary-local.js";
import { geminiCombination, isAgyPrimaryModel } from "./primary-model.js";
import { MANAGED_AGY_PRIMARY_ROUTE_ENV, WORKER_AGY_SESSION_ENV, assertManagedAgyPrimaryRoute, type WorkerAgySession } from "../_shared/agy-primary-route.js";
import {
  MANAGED_PERSONAL_AGY_ADAPTER_PATH,
  MANAGED_PERSONAL_AGY_CAPABILITY_FILES,
  MANAGED_PERSONAL_AGY_CATALOG,
  MANAGED_PERSONAL_AGY_ENV,
  MANAGED_PERSONAL_AGY_EXECUTABLE,
  MANAGED_PERSONAL_AGY_GUEST_ROOT,
  MANAGED_PERSONAL_AGY_GUEST_READ,
  MANAGED_PERSONAL_AGY_LIVE_MODE,
  MANAGED_PERSONAL_AGY_MODEL,
  agyCapabilityManifestText,
  hasAttestedManagedPersonalAgyAdapter,
  parseManagedPersonalAgyGuestSelection,
  parseWorkerGuestCapabilities,
  type AgyReleaseCapability,
  type ManagedPersonalAgyGuestSelection
} from "../_shared/agy-personal-contract.js";

const BWRAP = "/usr/bin/bwrap";
const KEYRING_PROGRAMS = ["/usr/bin/dbus-run-session", "/usr/bin/dbus-daemon", "/usr/bin/gnome-keyring-daemon", "/usr/bin/dbus-send"];
const MERGED_USR_LINKS = ["/bin", "/lib", "/lib64", "/sbin"];
const STARTUP_TIMEOUT_MS = 120_000;

/** Guest filesystem layout. Production uses the fixed contract; tests may relocate it without touching the checks. */
export type ManagedPersonalAgyLayout = {
  agyPath: string;
  agySha256?: string;
  guestRoot: string;
  bwrapPath: string;
  programs: readonly string[];
  /** Immutable runtime (agy, guest root) must be owned by root. Disabled only for unprivileged offline tests. */
  requireRootOwned: boolean;
  /** The image's packaging-attested capability files. */
  capabilityFiles: typeof MANAGED_PERSONAL_AGY_CAPABILITY_FILES;
};

export const MANAGED_PERSONAL_AGY_LAYOUT: ManagedPersonalAgyLayout = Object.freeze({
  agyPath: MANAGED_PERSONAL_AGY_EXECUTABLE,
  guestRoot: MANAGED_PERSONAL_AGY_GUEST_ROOT,
  bwrapPath: BWRAP,
  programs: KEYRING_PROGRAMS,
  requireRootOwned: true,
  capabilityFiles: MANAGED_PERSONAL_AGY_CAPABILITY_FILES
});

export type ManagedPersonalAgyActivation = {
  selection: ManagedPersonalAgyGuestSelection;
  capability: AgyReleaseCapability;
  readFiles: ReadonlySet<string>;
  processConfig(): AcpAgentProcessConfig;
};

/**
 * Return undefined (inert) unless the hash-bound host selection is present. When it is present, every check must
 * pass or activation throws: exact run identity and role, attested release paths, the adapter's own immutable
 * location, the pinned agy bytes, and the provisioned guest-local inputs.
 */
export function resolveManagedPersonalAgyActivation(options: {
  env?: NodeJS.ProcessEnv;
  modulePath?: string;
  layout?: ManagedPersonalAgyLayout;
  uid?: number;
} = {}): ManagedPersonalAgyActivation | undefined {
  const env = options.env ?? process.env;
  const raw = env[MANAGED_PERSONAL_AGY_ENV];
  if (raw === undefined) return undefined;
  const layout = options.layout ?? MANAGED_PERSONAL_AGY_LAYOUT;
  const uid = options.uid ?? process.getuid?.();
  if (process.platform !== "linux" || uid === undefined) throw new Error("Personal agy mode requires the Linux managed worker guest.");
  const selection = parseManagedPersonalAgyGuestSelection(raw);
  if (env.PI_WORKER_HOST_RPC !== "1" || env.PI_WORKER_ID !== selection.workerId || env.PI_WORKER_RUN_ID !== selection.runId) throw new Error("Personal agy selection does not match this exact managed worker run.");
  if ("liveTrial" in selection && isEnrolledAgyIntent(selection.liveTrial)) {
    if (env.PI_WORKER_ROLE !== selection.liveTrial.role) throw new Error("Enrolled agy role mismatch.");
    const route = env[MANAGED_AGY_PRIMARY_ROUTE_ENV] ?? "";
    assertManagedAgyPrimaryRoute(route, env.PI_WORKER_ROLE);
    if (!route.startsWith(`agy/${selection.model}:`)) throw new Error("Enrolled agy model mismatch.");
  } else if (env.PI_WORKER_ROLE !== "work") throw new Error("Personal agy mode is only available to work workers.");
  let provenance: unknown;
  try { provenance = JSON.parse(env.PI_WORKER_RUNTIME_PROVENANCE ?? ""); }
  catch { throw new Error("Personal agy mode requires valid managed-worker runtime provenance."); }
  const extensionPaths = isRecord(provenance) && Array.isArray(provenance.extensionPaths) ? provenance.extensionPaths : [];
  if (!hasAttestedManagedPersonalAgyAdapter(extensionPaths)) throw new Error("Personal agy adapter is not attested by this release's immutable extension paths.");
  if ((options.modulePath ?? fileURLToPath(import.meta.url)) !== MANAGED_PERSONAL_AGY_ADAPTER_PATH) throw new Error("Personal agy adapter was not loaded from its attested immutable path.");
  // The host-validated release capability travels in provenance; adapter attestation alone is never enough.
  const capability = parseWorkerGuestCapabilities(isRecord(provenance) ? provenance.capabilities : undefined, extensionPaths, "Managed-worker runtime provenance")?.agy;
  if (!capability) throw new Error("Personal agy requires the release's exact agy capability in runtime provenance.");
  if (capability.adapter !== selection.adapterPath || capability.path !== selection.agy.path || capability.sha256 !== selection.agy.sha256 || capability.agyVersion !== selection.agy.version) {
    throw new Error("Personal agy selection does not match the release's agy capability.");
  }
  verifyCapabilityEvidence(layout.capabilityFiles, capability);

  const agy = verifyAgy(layout, selection);
  for (const program of [layout.bwrapPath, ...layout.programs]) requireExecutable(program);
  const symlinks = mergedUsrSymlinks();
  const root = requireDirectory(layout.guestRoot, "guest root");
  if ((root.mode & 0o022) !== 0 || (layout.requireRootOwned && root.uid !== 0)) throw new Error("Personal agy guest root is not immutable.");
  const keyringDir = path.join(layout.guestRoot, "keyring");
  const cliStateDir = path.join(layout.guestRoot, "antigravity-cli");
  const readDir = path.join(layout.guestRoot, "read");
  requireExactEntries(keyringDir, ["login.keyring", "unlock"], uid);
  const cli = requireDirectory(cliStateDir, "CLI state");
  if (cli.uid !== uid || (cli.mode & 0o077) !== 0) throw new Error("Personal agy CLI state is not private to the worker user.");
  const readNames = selection.readFiles.map((file) => file.slice(MANAGED_PERSONAL_AGY_GUEST_READ.length + 1));
  requireExactEntries(readDir, readNames, uid);
  // A live trial's private copies count only if this exact run's provisioning generation completed.
  if (selection.mode === MANAGED_PERSONAL_AGY_LIVE_MODE) verifyGenerationMarker(path.join(layout.guestRoot, ".generation"), `${selection.runId}\n${selection.provisionGeneration}\n`, layout.requireRootOwned);
  const readFiles = new Set(readNames.map((name) => path.join(readDir, name)));

  const config: AcpAgentProcessConfig = {
    command: layout.agyPath,
    args: ["acp"],
    permissionPolicy: "agy-pi-tools",
    exposedTools: [...MANAGED_PERSONAL_AGY_CATALOG],
    isolatedAgy: {
      bwrapPath: layout.bwrapPath,
      runtimeReadOnlyPaths: ["/usr"],
      symlinks,
      dedicatedKeyringDir: keyringDir,
      dedicatedCliStateDir: cliStateDir,
      networkMode: "personal-sandbox-trial",
      model: selection.model,
      startupTimeoutMs: STARTUP_TIMEOUT_MS
    }
  };
  return {
    selection,
    capability,
    readFiles,
    processConfig() {
      // Each launch re-checks that the verified executable was not replaced since activation.
      const current = lstatSync(layout.agyPath);
      if (current.isSymbolicLink() || current.dev !== agy.dev || current.ino !== agy.ino || current.size !== agy.size || current.mtimeMs !== agy.mtimeMs || current.mode !== agy.mode || current.uid !== agy.uid) {
        throw new Error("Pinned agy executable changed after activation; refusing to launch.");
      }
      if (selection.mode === MANAGED_PERSONAL_AGY_LIVE_MODE) verifyGenerationMarker(path.join(layout.guestRoot, ".generation"), `${selection.runId}\n${selection.provisionGeneration}\n`, layout.requireRootOwned);
      return structuredClone(config);
    }
  };
}

/** Register `acp_delegate` and its nested-call guard only for a verified selection; otherwise do nothing. */
export function registerManagedPersonalAgy(api: ExtensionAPI, activation: ManagedPersonalAgyActivation | undefined): void {
  if (!activation) return;
  const delegateCalls = new Set<string>();
  const tool = createAcpDelegateTool(api, () => activation.processConfig()) as unknown as ToolDefinition<any, any>;
  const execute = tool.execute;
  api.registerTool({
    ...tool,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      delegateCalls.add(toolCallId);
      try { return await execute.call(tool, toolCallId, params, signal, onUpdate, ctx); }
      finally { delegateCalls.delete(toolCallId); }
    }
  } as ToolDefinition<any, any>);
  api.on("tool_call", (event: any, ctx: any) => guardNestedCall(event, ctx, delegateCalls, activation.readFiles));
}

/** Nested calls from this delegate may only read the admitted synthetic files, after the bridge's own catalog guard. */
export function guardNestedCall(
  event: { toolName?: unknown; input?: unknown; parentToolCallId?: unknown },
  ctx: { cwd?: unknown },
  delegateCalls: ReadonlySet<string>,
  readFiles: ReadonlySet<string>
): { block: true; reason: string } | undefined {
  if (typeof event.parentToolCallId !== "string" || !delegateCalls.has(event.parentToolCallId)) return undefined;
  if (event.toolName !== "read_many") return { block: true, reason: "Personal agy delegation may only use read_many." };
  const files = isRecord(event.input) && Array.isArray(event.input.files) ? event.input.files : undefined;
  if (!files || files.length < 1) return { block: true, reason: "Personal agy read_many requires an explicit file list." };
  for (const item of files) {
    const requested = isRecord(item) && typeof item.path === "string" ? item.path : undefined;
    if (!requested) return { block: true, reason: "Personal agy read_many items require a path." };
    const resolved = path.resolve(typeof ctx.cwd === "string" ? ctx.cwd : "/", requested);
    let canonical: string | undefined;
    try { canonical = realpathSync(resolved); } catch { canonical = undefined; }
    if (!readFiles.has(resolved) || canonical !== resolved) return { block: true, reason: "Personal agy delegation may only read the admitted synthetic files." };
  }
  return undefined;
}

export function registerManagedAgyPrimary(api: ExtensionAPI, route: string, activation: ManagedPersonalAgyActivation | undefined): void {
  assertManagedAgyPrimaryRoute(route, process.env.PI_WORKER_ROLE ?? "");
  if (!activation) throw new Error("agy primary requires its attested and provisioned managed login selection.");
  const enrolled = "liveTrial" in activation.selection && isEnrolledAgyIntent(activation.selection.liveTrial);
  const [id, level] = route.slice("agy/".length).split(":");
  const { selection } = activation;
  const enrollment = enrolled ? workerEnrollment(selection, route) : undefined;
  if (!enrolled && (id !== MANAGED_PERSONAL_AGY_MODEL || !["low", "medium", "high", "xhigh"].includes(level!))) throw new Error("Trial requires exact Hydrogen.");
  if (enrolled) {
    // The normal role extension owns its tool catalog and approval policy.
    api.on("tool_call", (_event, ctx) => {
      if (!isAgyPrimaryModel(ctx.model)) return { block: true, reason: "This Sandbox was admitted for agy primary only." };
    });
  } else {
    // Trial admission intentionally exposes only the admitted scratch files and the ordinary typed result tool.
    const allowed = new Set(["read_many", "worker_result_submit"]);
    api.on("session_start", () => api.setActiveTools(api.getActiveTools().filter(name => allowed.has(name))));
    api.on("tool_call", (event, ctx) => {
      if (!isAgyPrimaryModel(ctx.model)) return { block: true, reason: "This Sandbox was admitted for agy primary only." };
      if (event.toolName === "worker_result_submit" && event.parentToolCallId === undefined) return;
      if (event.toolName !== "read_many" || event.parentToolCallId !== undefined) return { block: true, reason: "The agy trial permits only direct fixture reads and typed result submission." };
      const callId = event.toolCallId;
      return guardNestedCall({ ...event, parentToolCallId: callId }, ctx, new Set([callId]), activation.readFiles);
    });
  }
  registerLocalAgyPrimary(api, () => {
    const processConfig = activation.processConfig();
    const isolated = processConfig.isolatedAgy;
    if (!isolated?.dedicatedKeyringDir || !isolated.dedicatedCliStateDir) throw new Error("Provisioned primary agy input is missing.");
    return { agy: processConfig.command, bwrap: isolated.bwrapPath, node: "/usr/local/bin/node", symlinks: isolated.symlinks ?? {},
      ...(activation.selection.mode === MANAGED_PERSONAL_AGY_LIVE_MODE ? {
        hostEnrollment: enrollment,
        login: { keyring: isolated.dedicatedKeyringDir, cliSeed: isolated.dedicatedCliStateDir }
      } : {}) };
  }, [geminiCombination(id!, level === "off" ? [] : [level!])]);
}

/** Bound by the supervisor's launch manifest, never by user/model-supplied paths. */
export function workerEnrollment(selection: ManagedPersonalAgyGuestSelection, route: string, env = process.env) {
  const invalid = () => new Error("Invalid or missing worker agy session binding; no prompt sent.");
  let worker: WorkerAgySession;
  try { worker = JSON.parse(env[WORKER_AGY_SESSION_ENV] ?? ""); } catch { throw invalid(); }
  const agentDir = env.PI_WORKER_STATE_ROOT;
  if (!worker || Object.keys(worker).sort().join() !== "identity,initial,role,route,runId,sessionFile,sessionId,workerId" ||
      !("liveTrial" in selection) || !isEnrolledAgyIntent(selection.liveTrial) ||
      worker.role !== selection.liveTrial.role || worker.workerId !== selection.workerId || worker.runId !== selection.runId ||
      worker.route !== route || typeof worker.initial !== "boolean" || typeof worker.identity !== "string" ||
      !/^[a-f0-9]{64}$/.test(worker.identity) || !agentDir || !path.isAbsolute(agentDir) ||
      env.PI_WORKER_WORKSPACE_ROOT !== path.join(agentDir, "workspace")) throw invalid();
  return { agentDir, identity: worker.identity, worker, account: "pi-login", seal: MANAGED_PERSONAL_AGY_GUEST_ROOT };
}

export default function managedPersonalAgyExtension(api: ExtensionAPI): void {
  const activation = resolveManagedPersonalAgyActivation();
  const route = process.env[MANAGED_AGY_PRIMARY_ROUTE_ENV];
  if (route !== undefined) registerManagedAgyPrimary(api, route, activation);
  else registerManagedPersonalAgy(api, activation);
}

function verifyAgy(layout: ManagedPersonalAgyLayout, selection: ManagedPersonalAgyGuestSelection) {
  const stats = lstatSync(layout.agyPath, { throwIfNoEntry: false });
  if (!stats || stats.isSymbolicLink() || !stats.isFile() || (stats.mode & 0o111) === 0) throw new Error("Pinned agy is not an executable regular file.");
  if ((stats.mode & 0o022) !== 0 || (layout.requireRootOwned && stats.uid !== 0)) throw new Error("Pinned agy is not immutable.");
  const descriptor = openSync(layout.agyPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  let digest: string;
  try {
    const current = fstatSync(descriptor);
    if (current.dev !== stats.dev || current.ino !== stats.ino) throw new Error("Pinned agy changed during verification.");
    digest = createHash("sha256").update(readFileSync(descriptor)).digest("hex");
  } finally { closeSync(descriptor); }
  if (digest !== (layout.agySha256 ?? selection.agy.sha256)) throw new Error("Pinned agy digest does not match the attested release.");
  return stats;
}

function verifyGenerationMarker(file: string, expected: string, requireRootOwned: boolean): void {
  const stats = lstatSync(file, { throwIfNoEntry: false });
  if (!stats || stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1 || (stats.mode & 0o222) !== 0 || (requireRootOwned && stats.uid !== 0)) {
    throw new Error("Personal agy live-trial provisioning did not complete for this run; refusing a missing or mutable generation.");
  }
  if (readNoFollow(file).toString("utf8") !== expected) throw new Error("Personal agy live-trial provisioning generation does not match this run's selection.");
}

/** The image's capability manifest bytes and both package locks must match the release's evidence digests. */
function verifyCapabilityEvidence(files: ManagedPersonalAgyLayout["capabilityFiles"], capability: AgyReleaseCapability): void {
  for (const [file, digest] of [[files.manifest, capability.capabilityManifestSha256], [files.nativePackageLock, capability.nativePackageLockSha256], [files.installedPackageLock, capability.installedPackageLockSha256]] as const) {
    const bytes = readNoFollow(file);
    if (createHash("sha256").update(bytes).digest("hex") !== digest) throw new Error(`Personal agy image capability evidence does not match the release: ${path.basename(file)}.`);
    if (file === files.manifest && bytes.toString("utf8") !== agyCapabilityManifestText(capability)) throw new Error("Personal agy image capability record does not match the release.");
  }
}

function readNoFollow(file: string): Buffer {
  const stats = lstatSync(file, { throwIfNoEntry: false });
  if (!stats || stats.isSymbolicLink() || !stats.isFile() || (stats.mode & 0o022) !== 0) throw new Error(`Personal agy image capability file ${file} is missing or not immutable.`);
  const descriptor = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const current = fstatSync(descriptor);
    if (current.dev !== stats.dev || current.ino !== stats.ino) throw new Error(`Personal agy image capability file ${file} changed during verification.`);
    return readFileSync(descriptor);
  } finally { closeSync(descriptor); }
}

function mergedUsrSymlinks(): Record<string, string> {
  const links: Record<string, string> = {};
  for (const link of MERGED_USR_LINKS) {
    const stats = lstatSync(link, { throwIfNoEntry: false });
    if (!stats) continue;
    const target = stats.isSymbolicLink() ? readlinkSync(link) : undefined;
    if (target !== `usr${link}` && target !== `/usr${link}`) throw new Error(`Personal agy requires a merged-/usr guest; ${link} is not a symlink to usr${link}.`);
    links[link] = `usr${link}`;
  }
  return links;
}

function requireExecutable(file: string): void {
  const stats = lstatSync(file, { throwIfNoEntry: false });
  if (!stats || !stats.isFile() || (stats.mode & 0o111) === 0) throw new Error(`Personal agy requires ${file} in the verified guest runtime.`);
}

function requireDirectory(directory: string, label: string) {
  const stats = lstatSync(directory, { throwIfNoEntry: false });
  if (!stats || stats.isSymbolicLink() || !stats.isDirectory() || realpathSync(directory) !== directory) throw new Error(`Personal agy ${label} was not provisioned by the host.`);
  return stats;
}

function requireExactEntries(directory: string, names: readonly string[], uid: number): void {
  const stats = requireDirectory(directory, path.basename(directory));
  if (stats.uid !== uid || (stats.mode & 0o222 & ~0o200) !== 0) throw new Error(`Personal agy ${path.basename(directory)} input is not the provisioned private copy.`);
  if (JSON.stringify(readdirSync(directory).sort()) !== JSON.stringify([...names].sort())) throw new Error(`Personal agy ${path.basename(directory)} input does not contain exactly the admitted files.`);
  for (const name of names) {
    const file = lstatSync(path.join(directory, name));
    if (!file.isFile() || file.nlink !== 1 || file.uid !== uid || (file.mode & 0o222) !== 0) throw new Error(`Personal agy input ${name} is not a provisioned read-only file.`);
  }
}

function isRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

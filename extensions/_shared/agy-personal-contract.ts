import { isGeminiId } from "./agy-primary-route.js";
import { createHash } from "node:crypto";

/**
 * Shared contract for the private, host-selected Personal Free `agy` mode of a managed work worker.
 * The host admits only exact synthetic fixtures, provisions them into fixed guest-local paths, and passes a
 * hash-bound selection to the guest. The guest adapter is inert unless that exact selection is present.
 */
export const MANAGED_PERSONAL_AGY_ADAPTER_PATH = "/opt/pi-agent-config/node_modules/@akoumjian/pi-tools/extensions/acp-agent/managed-personal.ts";
export const MANAGED_PERSONAL_AGY_EXECUTABLE = "/usr/local/bin/agy";
export const MANAGED_PERSONAL_AGY_VERSION = "1.5.25";
export const MANAGED_PERSONAL_AGY_SHA256 = "f3eb9b40b736feb411c086e41f2bb314af91470c60d4fe1973125482f983e449";
export const MANAGED_PERSONAL_AGY_MODEL = "gemini-4-hydrogen";
export const MANAGED_PERSONAL_AGY_CATALOG = ["read_many"] as const;
export const MANAGED_PERSONAL_AGY_ENV = "PI_WORKER_AGY_PERSONAL";
export const MANAGED_PERSONAL_AGY_MODE = "personal-free-synthetic";
export const MANAGED_PERSONAL_AGY_GUEST_UID = 1000;
export const MANAGED_PERSONAL_AGY_GUEST_ROOT = "/var/lib/pi-agy-personal";
export const MANAGED_PERSONAL_AGY_GUEST_KEYRING = `${MANAGED_PERSONAL_AGY_GUEST_ROOT}/keyring`;
export const MANAGED_PERSONAL_AGY_GUEST_CLI_STATE = `${MANAGED_PERSONAL_AGY_GUEST_ROOT}/antigravity-cli`;
export const MANAGED_PERSONAL_AGY_GUEST_READ = `${MANAGED_PERSONAL_AGY_GUEST_ROOT}/read`;
/** Required marker file and exact contents. It labels intent; digests and the synthetic-only policy carry the trust. */
export const MANAGED_PERSONAL_AGY_SYNTHETIC_MARKER = "SYNTHETIC_ONLY";
export const MANAGED_PERSONAL_AGY_SYNTHETIC_MARKER_TEXT = "pi-agy-personal synthetic fixture v1\n";

/** Packaging-attested guest capability files (normal worker image, `agy-native` stage). */
export const MANAGED_PERSONAL_AGY_PLATFORM = "linux/amd64";
export const MANAGED_PERSONAL_AGY_NATIVE_PACKAGES = ["bubblewrap", "dbus-bin", "dbus-daemon", "gnome-keyring"] as const;
export const MANAGED_PERSONAL_AGY_REQUIRED_TOOLS = ["agy", "bwrap", "dbus-daemon", "dbus-run-session", "dbus-send", "gnome-keyring-daemon"] as const;
export type AgyCapabilityFiles = { manifest: string; nativePackageLock: string; installedPackageLock: string };
export const MANAGED_PERSONAL_AGY_CAPABILITY_FILES: Readonly<AgyCapabilityFiles> = Object.freeze({
  manifest: "/opt/pi-worker/capabilities/agy.json",
  nativePackageLock: "/opt/pi-worker/capabilities/agy-native-packages.lock",
  installedPackageLock: "/opt/pi-worker/capabilities/agy-native-installed.lock"
});

const GENERIC_ACP_EXTENSION_PATH = /^\/opt\/(?:[^/]+\/)*extensions\/acp-agent\/index\.(?:ts|js)$/;
const SHA256 = /^[a-f0-9]{64}$/;
const READ_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.txt$/;
const CLI_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const MANAGED_PERSONAL_AGY_LIMITS = Object.freeze({
  keyringBytes: 1024 * 1024,
  unlockBytes: 4096,
  readFiles: 4,
  readBytes: 64 * 1024,
  cliFiles: 64,
  cliBytes: 1024 * 1024,
  cliDepth: 4
});

/** The release carries the adapter at its exact immutable path, and never also the generic ACP registration. */
export function hasAttestedManagedPersonalAgyAdapter(extensionPaths: readonly unknown[]): boolean {
  return extensionPaths.filter((value) => value === MANAGED_PERSONAL_AGY_ADAPTER_PATH).length === 1 &&
    !extensionPaths.some((value) => typeof value === "string" && GENERIC_ACP_EXTENSION_PATH.test(value));
}

/**
 * Base capability record: the exact object the packaging writes to `/opt/pi-worker/capabilities/agy.json` and embeds
 * as `capabilities.agy` in the image's runtime provenance. Key order is part of the embedded-provenance contract.
 */
export type AgyBaseCapability = {
  version: 1; name: "agy"; agyVersion: string; platform: string; path: string; sha256: string; adapter: string; nativePackages: string[]; requiredTools: string[];
};
/** Release-manifest capability (`guest.capabilities.agy`): the base record plus the three packaging-evidence digests. */
export type AgyReleaseCapability = AgyBaseCapability & { capabilityManifestSha256: string; nativePackageLockSha256: string; installedPackageLockSha256: string };
export type WorkerGuestCapabilities = { agy: AgyReleaseCapability };

const BASE_CAPABILITY_KEYS = ["version", "name", "agyVersion", "platform", "path", "sha256", "adapter", "nativePackages", "requiredTools"] as const;
const EVIDENCE_KEYS = ["capabilityManifestSha256", "nativePackageLockSha256", "installedPackageLockSha256"] as const;

export function expectedAgyBaseCapability(): AgyBaseCapability {
  return {
    version: 1, name: "agy", agyVersion: MANAGED_PERSONAL_AGY_VERSION, platform: MANAGED_PERSONAL_AGY_PLATFORM, path: MANAGED_PERSONAL_AGY_EXECUTABLE,
    sha256: MANAGED_PERSONAL_AGY_SHA256, adapter: MANAGED_PERSONAL_AGY_ADAPTER_PATH, nativePackages: [...MANAGED_PERSONAL_AGY_NATIVE_PACKAGES], requiredTools: [...MANAGED_PERSONAL_AGY_REQUIRED_TOOLS]
  };
}

/** Exact bytes of the image's capability manifest file (`JSON.stringify(record)` plus a newline). */
export function agyCapabilityManifestText(base: AgyBaseCapability = expectedAgyBaseCapability()): string {
  return `${JSON.stringify(agyBaseCapabilityOf(base))}\n`;
}

/** Project any validated capability onto the exact base object, in the packaging's key order. */
export function agyBaseCapabilityOf(value: AgyBaseCapability): AgyBaseCapability {
  return {
    version: value.version, name: value.name, agyVersion: value.agyVersion, platform: value.platform, path: value.path, sha256: value.sha256,
    adapter: value.adapter, nativePackages: [...value.nativePackages], requiredTools: [...value.requiredTools]
  };
}

/** Strictly parse the embedded base record: exactly its nine fields, each equal to the pinned capability. */
export function parseAgyBaseCapability(value: unknown, label: string): AgyBaseCapability {
  if (!isRecord(value) || JSON.stringify(Object.keys(value).sort()) !== JSON.stringify([...BASE_CAPABILITY_KEYS].sort())) throw new Error(`${label} agy capability must contain exactly the base fields.`);
  assertExactBase(value, label);
  return agyBaseCapabilityOf(value as unknown as AgyBaseCapability);
}

/**
 * Strictly parse the release record: the exact base plus three evidence digests. The capability-manifest digest is
 * fully determined by the base record and must match; the package-lock digests are verified in the guest.
 */
export function parseAgyReleaseCapability(value: unknown, label: string): AgyReleaseCapability {
  if (!isRecord(value) || JSON.stringify(Object.keys(value).sort()) !== JSON.stringify([...BASE_CAPABILITY_KEYS, ...EVIDENCE_KEYS].sort())) throw new Error(`${label} agy capability must contain exactly the base fields and three evidence digests.`);
  assertExactBase(value, label);
  for (const key of EVIDENCE_KEYS) if (typeof value[key] !== "string" || !SHA256.test(value[key] as string)) throw new Error(`${label} agy capability ${key} must be a SHA-256 digest.`);
  const base = agyBaseCapabilityOf(value as unknown as AgyBaseCapability);
  if (value.capabilityManifestSha256 !== sha256Hex(agyCapabilityManifestText(base))) throw new Error(`${label} agy capability manifest digest does not match the exact base record.`);
  return { ...base, capabilityManifestSha256: value.capabilityManifestSha256 as string, nativePackageLockSha256: value.nativePackageLockSha256 as string, installedPackageLockSha256: value.installedPackageLockSha256 as string };
}

/**
 * Parse `guest.capabilities` against the attested extension paths. Absent capabilities stay the unchanged default
 * (and then the adapter must not be attested); present capabilities must be exactly `{ agy }` with the adapter
 * attested exactly once, last, and equal to the record.
 */
export function parseWorkerGuestCapabilities(value: unknown, extensionPaths: readonly unknown[], label: string): WorkerGuestCapabilities | undefined {
  const adapterAttested = extensionPaths.includes(MANAGED_PERSONAL_AGY_ADAPTER_PATH);
  if (value === undefined) {
    if (adapterAttested) throw new Error(`${label} attests the agy adapter without an exact agy capability record.`);
    return undefined;
  }
  if (!isRecord(value) || JSON.stringify(Object.keys(value)) !== JSON.stringify(["agy"])) throw new Error(`${label} guest capabilities must contain exactly agy.`);
  const agy = parseAgyReleaseCapability(value.agy, label);
  if (!hasAttestedManagedPersonalAgyAdapter(extensionPaths) || extensionPaths.at(-1) !== agy.adapter) throw new Error(`${label} agy capability requires its adapter attested exactly once and last, without the generic ACP extension.`);
  return { agy };
}

function assertExactBase(value: Record<string, unknown>, label: string): void {
  const expected = expectedAgyBaseCapability() as unknown as Record<string, unknown>;
  for (const key of BASE_CAPABILITY_KEYS) {
    if (JSON.stringify(value[key]) !== JSON.stringify(expected[key])) throw new Error(`${label} agy capability ${key} does not match the pinned packaging record.`);
  }
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export type ManagedPersonalAgyFixtureFiles = Record<string, string>;

/**
 * Admitted fixture layout, relative to the fixture root. Exactly these files, each pinned by SHA-256:
 * `SYNTHETIC_ONLY`, `keyring/login.keyring`, `keyring/unlock`, 1-4 `read/<name>.txt`, and optional
 * `cli-state/**` seed files for the private writable `antigravity-cli` subtree.
 */
export function classifyManagedPersonalAgyFixturePath(relative: string): "marker" | "keyring" | "unlock" | "read" | "cli" | undefined {
  if (relative === MANAGED_PERSONAL_AGY_SYNTHETIC_MARKER) return "marker";
  if (relative === "keyring/login.keyring") return "keyring";
  if (relative === "keyring/unlock") return "unlock";
  const parts = relative.split("/");
  if (parts.length === 2 && parts[0] === "read" && READ_NAME.test(parts[1]!)) return "read";
  if (parts.length >= 2 && parts.length <= MANAGED_PERSONAL_AGY_LIMITS.cliDepth + 1 && parts[0] === "cli-state" && parts.slice(1).every((part) => CLI_SEGMENT.test(part) && part !== "..")) return "cli";
  return undefined;
}

export function validateManagedPersonalAgyFixtureFiles(files: unknown): ManagedPersonalAgyFixtureFiles {
  if (!files || typeof files !== "object" || Array.isArray(files)) throw new Error("Personal agy fixture manifest must map relative paths to SHA-256 digests.");
  const entries = Object.entries(files as Record<string, unknown>);
  const kinds = entries.map(([relative, digest]) => {
    const kind = classifyManagedPersonalAgyFixturePath(relative);
    if (!kind || typeof digest !== "string" || !SHA256.test(digest)) throw new Error(`Personal agy fixture manifest entry is not admissible: ${JSON.stringify(relative).slice(0, 120)}.`);
    return kind;
  });
  const count = (kind: string) => kinds.filter((value) => value === kind).length;
  if (count("marker") !== 1 || count("keyring") !== 1 || count("unlock") !== 1) throw new Error("Personal agy fixture requires exactly the synthetic marker, login.keyring, and unlock.");
  if (count("read") < 1 || count("read") > MANAGED_PERSONAL_AGY_LIMITS.readFiles) throw new Error(`Personal agy fixture requires 1-${MANAGED_PERSONAL_AGY_LIMITS.readFiles} synthetic read files.`);
  if (count("cli") > MANAGED_PERSONAL_AGY_LIMITS.cliFiles) throw new Error(`Personal agy fixture CLI seed exceeds ${MANAGED_PERSONAL_AGY_LIMITS.cliFiles} files.`);
  const sorted = entries.map(([relative]) => relative).sort();
  for (let index = 1; index < sorted.length; index += 1) {
    if (sorted[index]!.startsWith(`${sorted[index - 1]}/`)) throw new Error("Personal agy fixture manifest entries cannot nest under a file.");
  }
  return Object.fromEntries(entries.map(([relative, digest]) => [relative, digest as string]).sort(([a], [b]) => a!.localeCompare(b!)));
}

export function managedPersonalAgyReadTargets(files: ManagedPersonalAgyFixtureFiles): string[] {
  return Object.keys(files).filter((relative) => classifyManagedPersonalAgyFixturePath(relative) === "read")
    .map((relative) => `${MANAGED_PERSONAL_AGY_GUEST_READ}/${relative.slice("read/".length)}`).sort();
}

/**
 * Live-trial mode: a dedicated operator-supplied credential source for a dedicated test account, mounted read-only
 * and copied only inside the disposable guest. Its typed intent is explicit and exact; there is no default.
 */
export const MANAGED_PERSONAL_AGY_LIVE_MODE = "personal-free-live-trial";
/** An enrolled primary uses the ordinary worker catalog; trials stay fixture-only. */
export type EnrolledAgyIntent = { account: "pi-login"; egress: "sandbox-guest-network"; role: "work" | "review" | "integration" };
export function isEnrolledAgyIntent(value: unknown): value is EnrolledAgyIntent {
  return isRecord(value) && Object.keys(value).length === 3 && value.account === "pi-login" &&
    value.egress === "sandbox-guest-network" && typeof value.role === "string" && ["work", "review", "integration"].includes(value.role);
}

export const MANAGED_PERSONAL_AGY_LIVE_INTENT = Object.freeze({ account: "dedicated-test-account", egress: "sandbox-guest-network" } as const);
export const MANAGED_PERSONAL_AGY_GUEST_GENERATION = `${MANAGED_PERSONAL_AGY_GUEST_ROOT}/.generation`;
/**
 * Bounds for the source's `antigravity-cli/` tree, enforced on host metadata and again while copying in the guest.
 * `manifestBytes` keeps the serialized metadata manifest well below Linux's 128 KiB single-argument limit for the
 * guest provisioning command.
 */
export const MANAGED_PERSONAL_AGY_LIVE_LIMITS = Object.freeze({ cliEntries: 2048, cliDepth: 12, cliFileBytes: 32 * 1024 * 1024, cliTotalBytes: 128 * 1024 * 1024, nameBytes: 255, manifestBytes: 96 * 1024 });

/** Guest-comparable source metadata: relative path, type, and size only (never contents, digests of contents, or tokens). */
export type ManagedPersonalAgyLiveSourceEntry = [relativePath: string, type: "d" | "f", size: number];

export function managedPersonalAgyLiveSourceDigest(entries: readonly ManagedPersonalAgyLiveSourceEntry[]): string {
  return sha256Hex(JSON.stringify(entries));
}

/** A live trial's synthetic read target: exactly the synthetic marker plus 1-4 `read/*.txt`, never credential paths. */
export function validateManagedPersonalAgyReadFixtureFiles(files: unknown): ManagedPersonalAgyFixtureFiles {
  if (!files || typeof files !== "object" || Array.isArray(files)) throw new Error("Personal agy read fixture manifest must map relative paths to SHA-256 digests.");
  const kinds = Object.keys(files).map((relative) => classifyManagedPersonalAgyFixturePath(relative));
  if (kinds.some((kind) => kind !== "marker" && kind !== "read")) throw new Error("Personal agy live-trial read fixture may contain only the synthetic marker and read/*.txt files.");
  if (kinds.filter((kind) => kind === "marker").length !== 1) throw new Error("Personal agy live-trial read fixture requires exactly the synthetic marker.");
  const count = kinds.filter((kind) => kind === "read").length;
  if (count < 1 || count > MANAGED_PERSONAL_AGY_LIMITS.readFiles) throw new Error(`Personal agy live-trial read fixture requires 1-${MANAGED_PERSONAL_AGY_LIMITS.readFiles} synthetic read files.`);
  for (const [relative, digest] of Object.entries(files as Record<string, unknown>)) {
    if (typeof digest !== "string" || !SHA256.test(digest)) throw new Error(`Personal agy read fixture digest is invalid: ${JSON.stringify(relative).slice(0, 120)}.`);
  }
  return Object.fromEntries(Object.entries(files as Record<string, string>).sort(([a], [b]) => a.localeCompare(b)));
}

/** Exact host-to-guest selection, delivered only through the hash-bound Sandbox launch manifest. */
export type ManagedPersonalAgyGuestSelection = ManagedPersonalAgySyntheticGuestSelection | ManagedPersonalAgyLiveGuestSelection;

type ManagedPersonalAgyCommonGuestSelection = {
  version: 1;
  workerId: string;
  runId: string;
  adapterPath: typeof MANAGED_PERSONAL_AGY_ADAPTER_PATH;
  agy: { path: typeof MANAGED_PERSONAL_AGY_EXECUTABLE; version: typeof MANAGED_PERSONAL_AGY_VERSION; sha256: typeof MANAGED_PERSONAL_AGY_SHA256 };
  model: string;
  catalog: ["read_many"];
  keyringDir: typeof MANAGED_PERSONAL_AGY_GUEST_KEYRING;
  cliStateDir: typeof MANAGED_PERSONAL_AGY_GUEST_CLI_STATE;
  readFiles: string[];
  provisionEvidenceSha256: string;
};

export type ManagedPersonalAgyLiveGuestSelection = ManagedPersonalAgyCommonGuestSelection & {
  mode: typeof MANAGED_PERSONAL_AGY_LIVE_MODE;
  liveTrial: typeof MANAGED_PERSONAL_AGY_LIVE_INTENT | EnrolledAgyIntent;
  readFixtureSha256: string;
  sourceManifestSha256: string;
  provisionGeneration: string;
};

export type ManagedPersonalAgySyntheticGuestSelection = {
  version: 1;
  mode: typeof MANAGED_PERSONAL_AGY_MODE;
  workerId: string;
  runId: string;
  adapterPath: typeof MANAGED_PERSONAL_AGY_ADAPTER_PATH;
  agy: { path: typeof MANAGED_PERSONAL_AGY_EXECUTABLE; version: typeof MANAGED_PERSONAL_AGY_VERSION; sha256: typeof MANAGED_PERSONAL_AGY_SHA256 };
  model: typeof MANAGED_PERSONAL_AGY_MODEL;
  catalog: ["read_many"];
  keyringDir: typeof MANAGED_PERSONAL_AGY_GUEST_KEYRING;
  cliStateDir: typeof MANAGED_PERSONAL_AGY_GUEST_CLI_STATE;
  readFiles: string[];
  fixtureSha256: string;
  provisionEvidenceSha256: string;
};

export function managedPersonalAgyFixtureDigest(files: ManagedPersonalAgyFixtureFiles): string {
  return JSON.stringify(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)));
}

export function parseManagedPersonalAgyGuestSelection(raw: string): ManagedPersonalAgyGuestSelection {
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch { throw new Error("Personal agy selection is not valid JSON."); }
  if (isRecord(value) && value.mode === MANAGED_PERSONAL_AGY_LIVE_MODE) return parseLiveGuestSelection(value);
  const keys = ["version", "mode", "workerId", "runId", "adapterPath", "agy", "model", "catalog", "keyringDir", "cliStateDir", "readFiles", "fixtureSha256", "provisionEvidenceSha256"];
  if (!isRecord(value) || JSON.stringify(Object.keys(value).sort()) !== JSON.stringify([...keys].sort())) throw new Error("Personal agy selection fields are invalid.");
  const agy = value.agy;
  const readFiles = value.readFiles;
  if (
    value.version !== 1 || value.mode !== MANAGED_PERSONAL_AGY_MODE ||
    typeof value.workerId !== "string" || !/^worker_[A-Za-z0-9_-]{1,128}$/.test(value.workerId) ||
    typeof value.runId !== "string" || !/^run_[A-Za-z0-9_-]{1,128}$/.test(value.runId) ||
    value.adapterPath !== MANAGED_PERSONAL_AGY_ADAPTER_PATH ||
    !isRecord(agy) || JSON.stringify(Object.keys(agy).sort()) !== JSON.stringify(["path", "sha256", "version"]) ||
    agy.path !== MANAGED_PERSONAL_AGY_EXECUTABLE || agy.version !== MANAGED_PERSONAL_AGY_VERSION || agy.sha256 !== MANAGED_PERSONAL_AGY_SHA256 ||
    value.model !== MANAGED_PERSONAL_AGY_MODEL ||
    JSON.stringify(value.catalog) !== JSON.stringify(MANAGED_PERSONAL_AGY_CATALOG) ||
    value.keyringDir !== MANAGED_PERSONAL_AGY_GUEST_KEYRING || value.cliStateDir !== MANAGED_PERSONAL_AGY_GUEST_CLI_STATE ||
    !Array.isArray(readFiles) || readFiles.length < 1 || readFiles.length > MANAGED_PERSONAL_AGY_LIMITS.readFiles ||
    readFiles.some((entry) => typeof entry !== "string" || !entry.startsWith(`${MANAGED_PERSONAL_AGY_GUEST_READ}/`) || !READ_NAME.test(entry.slice(MANAGED_PERSONAL_AGY_GUEST_READ.length + 1))) ||
    new Set(readFiles).size !== readFiles.length || JSON.stringify([...readFiles].sort()) !== JSON.stringify(readFiles) ||
    typeof value.fixtureSha256 !== "string" || !SHA256.test(value.fixtureSha256) ||
    typeof value.provisionEvidenceSha256 !== "string" || !SHA256.test(value.provisionEvidenceSha256)
  ) throw new Error("Personal agy selection is not the exact admitted synthetic mode.");
  return value as unknown as ManagedPersonalAgySyntheticGuestSelection;
}

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function parseLiveGuestSelection(value: Record<string, unknown>): ManagedPersonalAgyLiveGuestSelection {
  const keys = ["version", "mode", "workerId", "runId", "adapterPath", "agy", "model", "catalog", "keyringDir", "cliStateDir", "readFiles", "liveTrial", "readFixtureSha256", "sourceManifestSha256", "provisionGeneration", "provisionEvidenceSha256"];
  if (JSON.stringify(Object.keys(value).sort()) !== JSON.stringify([...keys].sort())) throw new Error("Personal agy live-trial selection fields are invalid.");
  const agy = value.agy;
  const readFiles = value.readFiles;
  const enrolled = isEnrolledAgyIntent(value.liveTrial);
  if (
    value.version !== 1 ||
    typeof value.workerId !== "string" || !/^worker_[A-Za-z0-9_-]{1,128}$/.test(value.workerId) ||
    typeof value.runId !== "string" || !/^run_[A-Za-z0-9_-]{1,128}$/.test(value.runId) ||
    value.adapterPath !== MANAGED_PERSONAL_AGY_ADAPTER_PATH ||
    !isRecord(agy) || JSON.stringify(Object.keys(agy).sort()) !== JSON.stringify(["path", "sha256", "version"]) ||
    agy.path !== MANAGED_PERSONAL_AGY_EXECUTABLE || agy.version !== MANAGED_PERSONAL_AGY_VERSION || agy.sha256 !== MANAGED_PERSONAL_AGY_SHA256 ||
    (enrolled ? !isGeminiId(value.model) : value.model !== MANAGED_PERSONAL_AGY_MODEL) ||
    JSON.stringify(value.catalog) !== JSON.stringify(MANAGED_PERSONAL_AGY_CATALOG) ||
    value.keyringDir !== MANAGED_PERSONAL_AGY_GUEST_KEYRING || value.cliStateDir !== MANAGED_PERSONAL_AGY_GUEST_CLI_STATE ||
    !Array.isArray(readFiles) || (enrolled ? readFiles.length !== 0 : readFiles.length < 1) || readFiles.length > MANAGED_PERSONAL_AGY_LIMITS.readFiles ||
    readFiles.some((entry) => typeof entry !== "string" || !entry.startsWith(`${MANAGED_PERSONAL_AGY_GUEST_READ}/`) || !READ_NAME.test(entry.slice(MANAGED_PERSONAL_AGY_GUEST_READ.length + 1))) ||
    new Set(readFiles).size !== readFiles.length || JSON.stringify([...readFiles].sort()) !== JSON.stringify(readFiles) ||
    !isRecord(value.liveTrial) || (!enrolled && JSON.stringify(value.liveTrial) !== JSON.stringify(MANAGED_PERSONAL_AGY_LIVE_INTENT)) ||
    typeof value.readFixtureSha256 !== "string" || !SHA256.test(value.readFixtureSha256) ||
    typeof value.sourceManifestSha256 !== "string" || !SHA256.test(value.sourceManifestSha256) ||
    typeof value.provisionGeneration !== "string" || !UUID.test(value.provisionGeneration) ||
    typeof value.provisionEvidenceSha256 !== "string" || !SHA256.test(value.provisionEvidenceSha256)
  ) throw new Error("Personal agy selection is not the exact admitted live-trial mode.");
  return value as unknown as ManagedPersonalAgyLiveGuestSelection;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

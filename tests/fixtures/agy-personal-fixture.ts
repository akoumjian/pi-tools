import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { MANAGED_PERSONAL_AGY_ADAPTER_PATH, MANAGED_PERSONAL_AGY_SYNTHETIC_MARKER_TEXT } from "../../extensions/_shared/agy-personal-contract.js";
import type { ManagedPersonalAgyLiveTrialSelection } from "../../extensions/worker/agy-personal.js";

export const SYNTHETIC_READ_TEXT = "Synthetic Personal Free read fixture. No account or work data.\n";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** Write a fully synthetic fixture (no real keyring or account state) and return its exact pinned manifest. */
export function writeSyntheticAgyFixture(directory: string, options: { cli?: boolean; extra?: Record<string, string> } = {}): { path: string; files: Record<string, string> } {
  const entries: Record<string, string> = {
    SYNTHETIC_ONLY: MANAGED_PERSONAL_AGY_SYNTHETIC_MARKER_TEXT,
    "keyring/login.keyring": "synthetic keyring placeholder bytes v1\n",
    "keyring/unlock": "synthetic-unlock-v1",
    "read/synthetic.txt": SYNTHETIC_READ_TEXT,
    ...(options.cli ? { "cli-state/settings.json": "{\"synthetic\":true}\n", "cli-state/nested/state.txt": "synthetic seed\n" } : {}),
    ...(options.extra ?? {})
  };
  const files: Record<string, string> = {};
  for (const [relative, contents] of Object.entries(entries)) {
    const target = path.join(directory, ...relative.split("/"));
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, contents, { mode: 0o600 });
    files[relative] = sha256(contents);
  }
  for (const relative of Object.keys(options.extra ?? {})) delete files[relative];
  return { path: directory, files };
}

/**
 * Packaging-shaped records, written literally (not derived from the runtime contract) to mirror profile commit
 * 66b99f7: `expectedAgyCapabilityRecord()` for the base record embedded in the image, and the release manifest's
 * `guest.capabilities.agy` = base plus three evidence digests. The capability-manifest digest is over the exact
 * `JSON.stringify(base) + "\n"` bytes the image build writes to /opt/pi-worker/capabilities/agy.json.
 */
export function packagingBaseCapability() {
  return {
    version: 1, name: "agy", agyVersion: "1.5.25", platform: "linux/amd64", path: "/usr/local/bin/agy",
    sha256: "f3eb9b40b736feb411c086e41f2bb314af91470c60d4fe1973125482f983e449",
    adapter: "/opt/pi-agent-config/node_modules/@akoumjian/pi-tools/extensions/acp-agent/managed-personal.ts",
    nativePackages: ["bubblewrap", "dbus-bin", "dbus-daemon", "gnome-keyring"],
    requiredTools: ["agy", "bwrap", "dbus-daemon", "dbus-run-session", "dbus-send", "gnome-keyring-daemon"]
  };
}
export const PACKAGING_NATIVE_LOCK = "bubblewrap=0.8.0-2+deb12u1\ndbus-bin=1.14.10-1~deb12u1\ndbus-daemon=1.14.10-1~deb12u1\ngnome-keyring=42.1-1+b2\n";
export const PACKAGING_INSTALLED_LOCK = "bubblewrap=0.8.0-2+deb12u1\ndbus-bin=1.14.10-1~deb12u1\ndbus-daemon=1.14.10-1~deb12u1\ngnome-keyring=42.1-1+b2\nlibsecret-1-0=0.20.5-3\n";
export function packagingCapabilityManifestText(): string { return `${JSON.stringify(packagingBaseCapability())}\n`; }
export function packagingReleaseCapability() {
  return {
    ...packagingBaseCapability(),
    capabilityManifestSha256: sha256(packagingCapabilityManifestText()),
    nativePackageLockSha256: sha256(PACKAGING_NATIVE_LOCK),
    installedPackageLockSha256: sha256(PACKAGING_INSTALLED_LOCK)
  };
}

/** The packaging build's embedded runtime provenance text, including base capabilities only for capable images. */
export function packagingEmbeddedRuntime(fields: Record<string, unknown>, capable: boolean): string {
  const value: Record<string, unknown> = { ...fields };
  if (capable) value.capabilities = { agy: JSON.parse(packagingCapabilityManifestText()) };
  return JSON.stringify(value);
}

/** Write the image's three capability files as the agy-native stage would, for guest-side evidence checks. */
export function writePackagingCapabilityFiles(directory: string): { manifest: string; nativePackageLock: string; installedPackageLock: string } {
  mkdirSync(directory, { recursive: true, mode: 0o755 });
  const files = { manifest: path.join(directory, "agy.json"), nativePackageLock: path.join(directory, "agy-native-packages.lock"), installedPackageLock: path.join(directory, "agy-native-installed.lock") };
  writeFileSync(files.manifest, packagingCapabilityManifestText(), { mode: 0o444 });
  writeFileSync(files.nativePackageLock, PACKAGING_NATIVE_LOCK, { mode: 0o444 });
  writeFileSync(files.installedPackageLock, PACKAGING_INSTALLED_LOCK, { mode: 0o444 });
  return files;
}

/**
 * Generated fake "sealed" live-trial source: private dirs/files with the exact layout, synthetic bytes, and a unique
 * canary so tests can prove credential bytes never reach host run inputs, metadata, logs, or receipts.
 */
export function writeFakeSealedSource(root: string, canary: string, options: { cli?: Record<string, string> } = {}): { root: string; files: string[] } {
  const entries: Record<string, string> = {
    "keyring/login.keyring": `GnomeKeyring fake sealed store ${canary}\n`,
    "keyring/unlock": `fake-unlock-${canary}`,
    ...(options.cli ?? { "antigravity-cli/settings.json": `{"fake":"${canary}"}\n`, "antigravity-cli/state/session.json": `{"token":"${canary}"}\n`, "antigravity-cli/mcp/cache.json": "{}\n" })
  };
  mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const dir of ["keyring", "antigravity-cli"]) mkdirSync(path.join(root, dir), { mode: 0o700 });
  for (const [relative, contents] of Object.entries(entries)) {
    const target = path.join(root, ...relative.split("/"));
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, contents, { mode: 0o600 });
  }
  return { root, files: Object.keys(entries).sort() };
}

/** A live trial's separate synthetic read fixture: the marker plus one read file, and nothing credential-shaped. */
export function writeLiveReadFixture(directory: string): { path: string; files: Record<string, string> } {
  const entries: Record<string, string> = { SYNTHETIC_ONLY: MANAGED_PERSONAL_AGY_SYNTHETIC_MARKER_TEXT, "read/synthetic.txt": SYNTHETIC_READ_TEXT };
  const files: Record<string, string> = {};
  for (const [relative, contents] of Object.entries(entries)) {
    const target = path.join(directory, ...relative.split("/"));
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, contents, { mode: 0o600 });
    files[relative] = sha256(contents);
  }
  return { path: directory, files };
}

/** The exact typed live-trial host selection, as a trusted host integrator would return it from the selector. */
export function liveTrialSelection(run: { workerId: string; runId: string }, source: string, readFixture: { path: string; files: Record<string, string> }): ManagedPersonalAgyLiveTrialSelection {
  return { version: 1, mode: "personal-free-live-trial", workerId: run.workerId, runId: run.runId, liveTrial: { account: "dedicated-test-account", egress: "sandbox-guest-network" }, credentialSource: { path: source }, readFixture };
}

/** Encode a path exactly as the kernel writes it in mountinfo (octal escapes for space, tab, newline, backslash). */
export function encodeMountinfoPath(value: string): string {
  return value.replace(/[ \t\n\\]/g, (char) => `\\${char.charCodeAt(0).toString(8).padStart(3, "0")}`);
}

/** One invented mountinfo line (same device by default, like a same-filesystem bind mount). */
export function mountinfoLine(id: number, encodedPoint: string, options = "rw,relatime", device = "0:27"): string {
  return `${id} 1 ${device} / ${encodedPoint} ${options} shared:${id} - tmpfs tmpfs rw`;
}

export const DEFAULT_RELEASE_EXTENSION_PATHS = ["/opt/pi-tools/extensions/worker/runtime.ts"];

/**
 * Release shapes: legacy default (no adapter, no capabilities) or the packaging's capable release (adapter appended
 * last plus `guest.capabilities.agy`). Overrides produce deliberately malformed variants.
 */
export function personalAgyRelease(options: { capable?: boolean; extensionPaths?: string[]; capabilities?: unknown } = {}) {
  const capable = options.capable ?? true;
  const extensionPaths = options.extensionPaths ?? (capable ? [...DEFAULT_RELEASE_EXTENSION_PATHS, MANAGED_PERSONAL_AGY_ADAPTER_PATH] : [...DEFAULT_RELEASE_EXTENSION_PATHS]);
  const capabilities = "capabilities" in options ? options.capabilities : capable ? { agy: packagingReleaseCapability() } : undefined;
  return {
    schemaVersion: 2, protocolVersion: 1, releaseOrdinal: 1, status: "approved",
    kit: { reference: "/test/pi-worker-kit", sha256: "a".repeat(64) },
    image: { reference: `pi-managed-worker:sha256-${"b".repeat(64)}`, digest: "b".repeat(64), archive: { reference: "/test/worker-image.tar", sha256: "f".repeat(64) } },
    sandbox: { version: "v0.49.1", buildCommit: "c5b19951af121b439800029695f88bf1139a0b0b" },
    revisions: { pi: "1".repeat(40), profile: "2".repeat(40), piTools: "3".repeat(40), piDocparser: "4".repeat(40) },
    guest: { stagedLockSha256: "e".repeat(64), piCli: "/usr/local/bin/pi", rpcLauncher: "/opt/pi-worker/launch.mjs", codingAgentDir: "/run/pi-worker/agent", resourceManifestSha256: "c".repeat(64), runtimeProvenanceSha256: "d".repeat(64), extensionPaths, searxngUrl: "http://host.docker.internal:18888", ...(capabilities === undefined ? {} : { capabilities }) }
  };
}

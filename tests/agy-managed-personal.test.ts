import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runToolCall, type AgentTool, type AgentToolCallOutcome } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, defineTool, ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { runAcpDelegate, type AcpAgentProcessConfig } from "../extensions/acp-agent/index.js";
import managedPersonalAgyExtension, { guardNestedCall, registerManagedPersonalAgy, resolveManagedPersonalAgyActivation, type ManagedPersonalAgyLayout } from "../extensions/acp-agent/managed-personal.js";
import {
  MANAGED_PERSONAL_AGY_ADAPTER_PATH as ADAPTER,
  MANAGED_PERSONAL_AGY_ENV,
  agyBaseCapabilityOf,
  agyCapabilityManifestText,
  hasAttestedManagedPersonalAgyAdapter,
  parseAgyBaseCapability,
  parseAgyReleaseCapability,
  parseWorkerGuestCapabilities,
  parseManagedPersonalAgyGuestSelection,
  validateManagedPersonalAgyFixtureFiles,
  type AgyReleaseCapability
} from "../extensions/_shared/agy-personal-contract.js";
import {
  MANAGED_PERSONAL_AGY_PROVISION_SCRIPT,
  admitManagedPersonalAgySelection,
  assertManagedPersonalAgyRelease,
  expectedManagedPersonalAgyProvisionOutput,
  managedPersonalAgyGuestSelection,
  managedPersonalAgyProvisionArgs,
  type ManagedPersonalAgyRunRuntime
} from "../extensions/worker/agy-personal.js";
import { MANAGED_WORKER_TOOL_NAMES, managedWorkerToolNames } from "../extensions/worker/cache-lineage.js";
import { PACKAGING_INSTALLED_LOCK, SYNTHETIC_READ_TEXT, packagingBaseCapability, packagingCapabilityManifestText, packagingReleaseCapability, writePackagingCapabilityFiles, writeSyntheticAgyFixture } from "./fixtures/agy-personal-fixture.js";

const WORKER_ID = "worker_20261210000000_aaaaaaaa";
const RUN_ID = "run_20261210000000_bbbbbbbb";
const BWRAP = "/usr/bin/bwrap";
const fakeAgySource = fileURLToPath(new URL("./fixtures/isolated-fake-agy.js", import.meta.url));
const sandboxReady = process.platform === "linux" && spawnSync(BWRAP, [
  "--unshare-user", "--unshare-pid", "--unshare-net", "--die-with-parent", "--ro-bind", "/usr", "/usr",
  "--symlink", "usr/lib64", "/lib64", "--symlink", "usr/lib", "/lib", "--symlink", "usr/bin", "/bin",
  "--proc", "/proc", "--dev", "/dev", "--", process.execPath, "-e", "process.exit(process.pid === 2 ? 0 : 3)"
], { stdio: "ignore", timeout: 10_000 }).status === 0;
const sandboxSkip = sandboxReady ? false : "bubblewrap with unprivileged user/PID namespaces is unavailable; run in a prepared Linux guest";
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

function scratch(prefix: string): string { return realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix))); }

function withHome<T>(home: string, run: () => T): T {
  const previous = process.env.HOME; process.env.HOME = home;
  try { return run(); } finally { previous === undefined ? delete process.env.HOME : process.env.HOME = previous; }
}

function admit(root: string, fixture: { path: string; files: Record<string, string> }, overrides: Record<string, unknown> = {}, role: "work" | "review" | "integration" = "work"): ManagedPersonalAgyRunRuntime {
  const home = path.join(root, "home"); mkdirSync(home, { recursive: true });
  return withHome(home, () => admitManagedPersonalAgySelection({
    selection: { version: 1, mode: "personal-free-synthetic", workerId: WORKER_ID, runId: RUN_ID, fixture, ...overrides },
    workerId: WORKER_ID, runId: RUN_ID, role, snapshotDirectory: path.join(root, "guest", "run-inputs", RUN_ID, "agy-personal"),
    workspaceRoot: path.join(root, "guest", "workspace"), runtimeRoot: path.join(root, "runtime")
  }));
}

function prepareRoots(root: string): void {
  for (const dir of ["guest/workspace", `guest/run-inputs/${RUN_ID}`, "runtime"]) mkdirSync(path.join(root, dir), { recursive: true });
}

test("only the exact immutable adapter path attests personal agy, and the tool allowlist also needs the host selection", () => {
  assert.equal(hasAttestedManagedPersonalAgyAdapter(["/opt/pi-tools/extensions/worker/runtime.ts", ADAPTER]), true);
  for (const paths of [[], [`${ADAPTER}.bak`], ["/opt/other/extensions/acp-agent/managed-personal.ts"], ["/workspace/extensions/acp-agent/managed-personal.ts"], [ADAPTER, ADAPTER], [ADAPTER, "/opt/pi-tools/extensions/acp-agent/index.ts"], [ADAPTER, "/opt/pi-tools/extensions/acp-agent/index.js"]]) {
    assert.equal(hasAttestedManagedPersonalAgyAdapter(paths), false, JSON.stringify(paths));
  }
  assert.deepEqual(managedWorkerToolNames([ADAPTER], false), [...MANAGED_WORKER_TOOL_NAMES], "attested but unselected adapter stays inert");
  assert.equal(managedWorkerToolNames([ADAPTER], true).includes("acp_delegate"), true);
  assert.equal(managedWorkerToolNames(["/opt/pi-tools/extensions/worker/runtime.ts"], true).includes("acp_delegate"), false, "selection without the attested adapter authorizes nothing");
  assert.equal(managedWorkerToolNames(["/opt/pi-tools/extensions/acp-agent/index.ts"], false).includes("acp_delegate"), true, "existing generic opt-in is unchanged");
});

test("packaging-shaped agy capability records parse exactly at the base, release, and guest-capability seams", () => {
  const release = packagingReleaseCapability();
  const base = packagingBaseCapability();
  assert.deepEqual(parseAgyReleaseCapability(release, "release"), release);
  assert.deepEqual(parseAgyBaseCapability(base, "embedded"), base);
  assert.equal(JSON.stringify(parseAgyBaseCapability({ ...base }, "embedded")), JSON.stringify(base), "canonical packaging key order");
  assert.equal(agyCapabilityManifestText(), packagingCapabilityManifestText(), "capability manifest bytes match the image file");
  assert.deepEqual(agyBaseCapabilityOf(parseAgyReleaseCapability(release, "release")), base);
  const { capabilityManifestSha256: _m, nativePackageLockSha256: _n, installedPackageLockSha256: _i, ...baseOnly } = release;
  const { requiredTools: _r, ...missingField } = release;
  for (const [label, value, error] of [
    ["base-only release record", baseOnly, /exactly the base fields and three evidence digests/],
    ["missing nested field", missingField, /exactly the base fields and three evidence digests/],
    ["extra field", { ...release, signedIn: false }, /exactly the base fields and three evidence digests/],
    ["wrong version", { ...release, version: 2 }, /version does not match/],
    ["wrong name", { ...release, name: "agy-pro" }, /name does not match/],
    ["wrong agy version", { ...release, agyVersion: "1.5.26" }, /agyVersion does not match/],
    ["wrong binary", { ...release, sha256: "0".repeat(64) }, /sha256 does not match/],
    ["wrong path", { ...release, path: "/workspace/agy" }, /path does not match/],
    ["wrong adapter", { ...release, adapter: "/opt/other/managed-personal.ts" }, /adapter does not match/],
    ["extra native package", { ...release, nativePackages: [...release.nativePackages, "libsecret-tools"] }, /nativePackages does not match/],
    ["missing required tool", { ...release, requiredTools: release.requiredTools.slice(1) }, /requiredTools does not match/],
    ["malformed evidence", { ...release, installedPackageLockSha256: "A".repeat(64) }, /installedPackageLockSha256 must be a SHA-256/],
    ["manifest digest drift", { ...release, capabilityManifestSha256: sha256(`${JSON.stringify(base)} \n`) }, /manifest digest does not match/]
  ] as const) assert.throws(() => parseAgyReleaseCapability(value, "release"), error, label);
  assert.throws(() => parseAgyBaseCapability(release, "embedded"), /exactly the base fields/, "embedded record must not carry release-only evidence");
  const capablePaths = ["/opt/pi-tools/extensions/worker/runtime.ts", ADAPTER];
  assert.equal(parseWorkerGuestCapabilities(undefined, ["/opt/pi-tools/extensions/worker/runtime.ts"], "release"), undefined, "legacy default release stays capability-absent");
  assert.deepEqual(parseWorkerGuestCapabilities({ agy: release }, capablePaths, "release"), { agy: release });
  for (const [label, capabilities, paths, error] of [
    ["adapter without capability", undefined, capablePaths, /without an exact agy capability record/],
    ["capability without adapter", { agy: release }, ["/opt/pi-tools/extensions/worker/runtime.ts"], /adapter attested exactly once and last/],
    ["adapter not last", { agy: release }, [ADAPTER, "/opt/pi-tools/extensions/worker/runtime.ts"], /adapter attested exactly once and last/],
    ["generic ACP also attested", { agy: release }, ["/opt/pi-tools/extensions/acp-agent/index.ts", ADAPTER], /adapter attested exactly once and last/],
    ["empty capabilities", {}, capablePaths, /exactly agy/],
    ["null capabilities", null, capablePaths, /exactly agy/],
    ["second capability", { agy: release, other: {} }, capablePaths, /exactly agy/],
    ["base-only capability", { agy: baseOnly }, capablePaths, /three evidence digests/]
  ] as const) assert.throws(() => parseWorkerGuestCapabilities(capabilities, paths, "release"), error, label);
  assert.deepEqual(assertManagedPersonalAgyRelease({ extensionPaths: capablePaths, capabilities: { agy: parseAgyReleaseCapability(release, "release") } }), release);
  assert.throws(() => assertManagedPersonalAgyRelease({ extensionPaths: ["/opt/pi-tools/extensions/worker/runtime.ts"] }), /not an exact agy-capable release/, "legacy release cannot be selected");
  assert.throws(() => assertManagedPersonalAgyRelease({ extensionPaths: capablePaths }), /without an exact agy capability record|not an exact agy-capable/, "adapter presence alone is refused");
});

test("fixture manifests and guest selections admit only the exact synthetic layout", () => {
  const digest = "a".repeat(64);
  const base = { SYNTHETIC_ONLY: digest, "keyring/login.keyring": digest, "keyring/unlock": digest, "read/synthetic.txt": digest };
  assert.deepEqual(Object.keys(validateManagedPersonalAgyFixtureFiles({ ...base, "cli-state/a/b.json": digest })), ["cli-state/a/b.json", "keyring/login.keyring", "keyring/unlock", "read/synthetic.txt", "SYNTHETIC_ONLY"]);
  const without = (key: string) => Object.fromEntries(Object.entries(base).filter(([name]) => name !== key));
  for (const [label, files] of [
    ["no marker", without("SYNTHETIC_ONLY")], ["no unlock", without("keyring/unlock")], ["no read", without("read/synthetic.txt")],
    ["five reads", { ...base, "read/b.txt": digest, "read/c.txt": digest, "read/d.txt": digest, "read/e.txt": digest }],
    ["traversal", { ...base, "read/../x.txt": digest }], ["binary read", { ...base, "read/a.bin": digest }], ["cli traversal", { ...base, "cli-state/../escape": digest }],
    ["foreign path", { ...base, "home/.gemini/oauth": digest }], ["bad digest", { ...base, "read/synthetic.txt": "A".repeat(64) }], ["array", []]
  ] as const) assert.throws(() => validateManagedPersonalAgyFixtureFiles(files), Error, label);
  const fixtureSha = "b".repeat(64);
  const good = { version: 1, mode: "personal-free-synthetic", workerId: WORKER_ID, runId: RUN_ID, adapterPath: ADAPTER,
    agy: { path: "/usr/local/bin/agy", version: "1.5.25", sha256: "f3eb9b40b736feb411c086e41f2bb314af91470c60d4fe1973125482f983e449" }, model: "gemini-4-hydrogen", catalog: ["read_many"],
    keyringDir: "/var/lib/pi-agy-personal/keyring", cliStateDir: "/var/lib/pi-agy-personal/antigravity-cli", readFiles: ["/var/lib/pi-agy-personal/read/synthetic.txt"], fixtureSha256: fixtureSha, provisionEvidenceSha256: "c".repeat(64) };
  assert.equal(parseManagedPersonalAgyGuestSelection(JSON.stringify(good)).runId, RUN_ID);
  for (const [label, value] of [
    ["extra field", { ...good, env: {} }], ["other model", { ...good, model: "gemini-4-neon" }], ["wider catalog", { ...good, catalog: ["read_many", "write_many"] }],
    ["other agy", { ...good, agy: { ...good.agy, sha256: "0".repeat(64) } }], ["other agy path", { ...good, agy: { ...good.agy, path: "/workspace/agy" } }],
    ["workspace read", { ...good, readFiles: ["/workspace/secret.txt"] }], ["keyring elsewhere", { ...good, keyringDir: "/home/agent/.local/share/keyrings" }],
    ["missing evidence", { ...good, provisionEvidenceSha256: "" }]
  ] as const) assert.throws(() => parseManagedPersonalAgyGuestSelection(JSON.stringify(value)), /Personal agy selection/, label);
  assert.throws(() => parseManagedPersonalAgyGuestSelection("{"), /not valid JSON/);
});

test("host admission snapshots only an exact synthetic fixture for the exact work run", () => {
  const root = scratch("pi-agy-admit-");
  try {
    prepareRoots(root);
    const fixture = writeSyntheticAgyFixture(path.join(root, "fixtures", "good"), { cli: true });
    const admitted = admit(root, fixture);
    assert.equal(admitted.snapshot, path.join(root, "guest", "run-inputs", RUN_ID, "agy-personal"));
    for (const [relative, digest] of Object.entries(fixture.files)) {
      const copy = path.join(admitted.snapshot, relative);
      assert.equal(sha256(readFileSync(copy)), digest); assert.equal(lstatSync(copy).mode & 0o777, 0o400);
    }
    const snapshot = admitted.snapshot;
    const rejects = (label: string, error: RegExp, run: () => unknown) => {
      assert.throws(run, error, label);
      assert.equal(readdirSync(path.dirname(snapshot)).includes("agy-personal"), false, `${label} leaves no snapshot`);
    };
    rmSync(snapshot, { recursive: true, force: true });
    rejects("other worker", /exact planned run/, () => admit(root, fixture, { workerId: "worker_20261210000000_cccccccc" }));
    rejects("review role", /only admitted for work runs/, () => admit(root, fixture, {}, "review"));
    rejects("integration role", /only admitted for work runs/, () => admit(root, fixture, {}, "integration"));
    rejects("model argument", /exact version 1/, () => admit(root, fixture, { model: "gemini-4-neon" }));
    rejects("environment", /exact version 1/, () => admit(root, fixture, { environment: { GEMINI_API_KEY: "x" } }));
    rejects("missing fixture", /missing/, () => admit(root, { path: path.join(root, "fixtures", "absent"), files: fixture.files }));
    symlinkSync(fixture.path, path.join(root, "fixtures", "link"));
    rejects("symlinked root", /canonical directory/, () => admit(root, { path: path.join(root, "fixtures", "link"), files: fixture.files }));

    const linked = writeSyntheticAgyFixture(path.join(root, "fixtures", "linked"));
    rmSync(path.join(linked.path, "read", "synthetic.txt")); symlinkSync(path.join(fixture.path, "read", "synthetic.txt"), path.join(linked.path, "read", "synthetic.txt"));
    rejects("symlinked file", /symbolic links/, () => admit(root, linked));
    const hardLinked = writeSyntheticAgyFixture(path.join(root, "fixtures", "hard"));
    linkSync(path.join(hardLinked.path, "keyring", "unlock"), path.join(root, "fixtures", "unlock-alias"));
    rejects("hard link", /one link/, () => admit(root, hardLinked));
    const oversized = writeSyntheticAgyFixture(path.join(root, "fixtures", "oversized"));
    writeFileSync(path.join(oversized.path, "keyring", "unlock"), "x".repeat(5000));
    rejects("oversized unlock", /exceeds 4096/, () => admit(root, { ...oversized, files: { ...oversized.files, "keyring/unlock": sha256("x".repeat(5000)) } }));
    const mislabeled = writeSyntheticAgyFixture(path.join(root, "fixtures", "mislabeled"));
    writeFileSync(path.join(mislabeled.path, "SYNTHETIC_ONLY"), "real account\n");
    rejects("marker", /synthetic-only marker/, () => admit(root, { ...mislabeled, files: { ...mislabeled.files, SYNTHETIC_ONLY: sha256("real account\n") } }));
    rejects("digest drift", /digest mismatch/, () => admit(root, { ...fixture, files: { ...fixture.files, "keyring/unlock": "0".repeat(64) } }));
    const unpinned = writeSyntheticAgyFixture(path.join(root, "fixtures", "unpinned"), { extra: { "read/extra.txt": "unpinned\n" } });
    rejects("unpinned file", /unlisted file/, () => admit(root, unpinned));

    const home = path.join(root, "home");
    const gemini = writeSyntheticAgyFixture(path.join(home, ".gemini", "fixture"));
    rejects("under ~/.gemini", /credential, runtime, or writable root/, () => admit(root, gemini));
    const keyrings = writeSyntheticAgyFixture(path.join(home, ".local", "share", "keyrings", "fixture"));
    rejects("under keyrings", /credential, runtime, or writable root/, () => admit(root, keyrings));
    const inWorkspace = writeSyntheticAgyFixture(path.join(root, "guest", "workspace", "fixture"));
    rejects("inside worker workspace", /credential, runtime, or writable root/, () => admit(root, inWorkspace));
    const inRuntime = writeSyntheticAgyFixture(path.join(root, "runtime", "fixture"));
    rejects("inside runtime root", /credential, runtime, or writable root/, () => admit(root, inRuntime));
    rejects("contains home", /credential, runtime, or writable root|unlisted/, () => admit(root, { path: root, files: fixture.files }));
    const homeChild = writeSyntheticAgyFixture(path.join(home, "synthetic-fixtures", "ok"));
    assert.equal(admit(root, homeChild).runId, RUN_ID, "an ordinary non-credential home subdirectory remains admissible");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function provision(runtime: ManagedPersonalAgyRunRuntime, options: Parameters<typeof managedPersonalAgyProvisionArgs>[2], capability: AgyReleaseCapability = parseAgyReleaseCapability(packagingReleaseCapability(), "test")) {
  return spawnSync(process.execPath, ["-e", MANAGED_PERSONAL_AGY_PROVISION_SCRIPT, ...managedPersonalAgyProvisionArgs(runtime, capability, options)], { encoding: "utf8", timeout: 20_000 });
}

test("guest provisioning copies verified synthetic inputs into private paths and the adapter activates only on the exact selection", () => {
  const root = scratch("pi-agy-provision-");
  try {
    prepareRoots(root);
    const runtime = admit(root, writeSyntheticAgyFixture(path.join(root, "fixtures", "good"), { cli: true }));
    const bin = path.join(root, "opt-bin"); mkdirSync(bin, { mode: 0o755 });
    const agyPath = path.join(bin, "agy"); writeFileSync(agyPath, "#!/bin/sh\necho synthetic agy 1.5.25\n", { mode: 0o755 }); chmodSync(agyPath, 0o755);
    const agySha256 = sha256(readFileSync(agyPath));
    const guestRoot = path.join(root, "var-lib", "pi-agy-personal"); mkdirSync(path.dirname(guestRoot), { mode: 0o755 });
    const uid = process.getuid!(); const gid = process.getgid!();
    const capabilityFiles = writePackagingCapabilityFiles(path.join(root, "opt-pi-worker", "capabilities"));
    const options = { guestRoot, agyPath, agySha256, uid, gid, programs: [process.execPath], requireRoot: false, capabilityFiles };
    const ok = provision(runtime, options);
    assert.equal(ok.status, 0, ok.stderr); assert.equal(ok.stdout, expectedManagedPersonalAgyProvisionOutput(runtime, agySha256));
    assert.equal(`${ok.stdout}${ok.stderr}`.includes("synthetic-unlock-v1"), false, "provisioning never prints input contents");
    const mode = (file: string) => lstatSync(path.join(guestRoot, file)).mode & 0o777;
    assert.deepEqual([mode("."), mode("keyring"), mode("keyring/unlock"), mode("keyring/login.keyring"), mode("read"), mode("read/synthetic.txt"), mode("antigravity-cli"), mode("antigravity-cli/nested"), mode("antigravity-cli/nested/state.txt")],
      [0o755, 0o500, 0o400, 0o400, 0o500, 0o400, 0o700, 0o700, 0o600]);
    assert.equal(readFileSync(path.join(guestRoot, "read", "synthetic.txt"), "utf8"), SYNTHETIC_READ_TEXT);
    assert.deepEqual(readdirSync(guestRoot).sort(), ["antigravity-cli", "keyring", "read"]);
    for (const [label, bad] of [
      ["agy digest", { ...options, agySha256: "0".repeat(64) }], ["missing program", { ...options, programs: [path.join(root, "no-bwrap")] }], ["root required", { ...options, requireRoot: true }]
    ] as const) {
      const failed = provision(runtime, bad);
      assert.notEqual(failed.status, 0, label); assert.equal(failed.stdout, "", label);
    }
    const tampered = provision({ ...runtime, files: { ...runtime.files, "read/synthetic.txt": "0".repeat(64) } }, options);
    assert.notEqual(tampered.status, 0); assert.match(tampered.stderr, /fixture digest mismatch/);
    const evidenceDrift = provision(runtime, options, { ...parseAgyReleaseCapability(packagingReleaseCapability(), "test"), installedPackageLockSha256: "0".repeat(64) });
    assert.notEqual(evidenceDrift.status, 0); assert.match(evidenceDrift.stderr, /image capability evidence mismatch: .*agy-native-installed\.lock/);
    const missingEvidence = provision(runtime, { ...options, capabilityFiles: { ...capabilityFiles, nativePackageLock: path.join(root, "absent.lock") } });
    assert.notEqual(missingEvidence.status, 0); assert.equal(missingEvidence.stdout, "");
    assert.equal(provision(runtime, options).status, 0, "provisioning is idempotent for the exact run");

    const selection = managedPersonalAgyGuestSelection({ ...runtime, provisionEvidenceSha256: "9".repeat(64) });
    assert.throws(() => managedPersonalAgyGuestSelection(runtime), /no verified guest provisioning evidence/);
    const env = {
      PI_WORKER_HOST_RPC: "1", PI_WORKER_ID: WORKER_ID, PI_WORKER_RUN_ID: RUN_ID, PI_WORKER_ROLE: "work",
      PI_WORKER_RUNTIME_PROVENANCE: JSON.stringify({ extensionPaths: ["/opt/pi-tools/extensions/worker/runtime.ts", ADAPTER], capabilities: { agy: packagingReleaseCapability() } }),
      [MANAGED_PERSONAL_AGY_ENV]: JSON.stringify(selection)
    };
    const provenanceWith = (capabilities: unknown) => JSON.stringify({ extensionPaths: ["/opt/pi-tools/extensions/worker/runtime.ts", ADAPTER], ...(capabilities === undefined ? {} : { capabilities }) });
    const layout: ManagedPersonalAgyLayout = { agyPath, agySha256, guestRoot, bwrapPath: process.execPath, programs: [process.execPath], requireRootOwned: false, capabilityFiles };
    const activate = (overrides: Record<string, string | undefined> = {}, extra: { modulePath?: string; layout?: ManagedPersonalAgyLayout } = {}) =>
      resolveManagedPersonalAgyActivation({ env: { ...env, ...overrides }, modulePath: extra.modulePath ?? ADAPTER, layout: extra.layout ?? layout, uid });

    assert.equal(resolveManagedPersonalAgyActivation({ env: { ...env, [MANAGED_PERSONAL_AGY_ENV]: undefined }, modulePath: ADAPTER, layout, uid }), undefined, "inert without the host selection");
    const activation = activate()!;
    const config = activation.processConfig();
    assert.deepEqual(config, {
      command: agyPath, args: ["acp"], permissionPolicy: "agy-pi-tools", exposedTools: ["read_many"],
      isolatedAgy: { bwrapPath: process.execPath, runtimeReadOnlyPaths: ["/usr"], symlinks: config.isolatedAgy!.symlinks, dedicatedKeyringDir: path.join(guestRoot, "keyring"),
        dedicatedCliStateDir: path.join(guestRoot, "antigravity-cli"), networkMode: "personal-sandbox-trial", model: "gemini-4-hydrogen", startupTimeoutMs: 120_000 }
    });
    assert.deepEqual([...activation.readFiles], [path.join(guestRoot, "read", "synthetic.txt")]);
    assert.deepEqual(activation.capability, packagingReleaseCapability(), "activation retains the complete validated release capability");
    const { capabilityManifestSha256: _m, nativePackageLockSha256: _n, installedPackageLockSha256: _i, ...baseOnly } = packagingReleaseCapability();
    for (const [label, error, capabilities] of [
      ["provenance without capability", /without an exact agy capability record/, undefined],
      ["base-only provenance capability", /exactly the base fields and three evidence digests/, { agy: baseOnly }],
      ["extra capability field", /exactly the base fields and three evidence digests/, { agy: { ...packagingReleaseCapability(), signedIn: true } }],
      ["wrong nested package", /nativePackages does not match/, { agy: { ...packagingReleaseCapability(), nativePackages: ["bubblewrap", "dbus-bin", "dbus-daemon", "gnome-keyring", "libsecret-tools"] } }],
      ["reordered required tools", /requiredTools does not match/, { agy: { ...packagingReleaseCapability(), requiredTools: [...packagingReleaseCapability().requiredTools].reverse() } }],
      ["other platform", /platform does not match/, { agy: { ...packagingReleaseCapability(), platform: "linux/arm64" } }],
      ["manifest digest drift", /manifest digest does not match/, { agy: { ...packagingReleaseCapability(), capabilityManifestSha256: "0".repeat(64) } }],
      ["second capability", /exactly agy/, { agy: packagingReleaseCapability(), other: {} }],
      ["package-lock evidence drift", /capability evidence does not match the release: agy-native-packages\.lock/, { agy: { ...packagingReleaseCapability(), nativePackageLockSha256: "0".repeat(64) } }]
    ] as const) assert.throws(() => activate({ PI_WORKER_RUNTIME_PROVENANCE: provenanceWith(capabilities) }), error, label);
    assert.throws(() => activate({}, { layout: { ...layout, capabilityFiles: { ...capabilityFiles, manifest: path.join(root, "absent.json") } } }), /missing or not immutable/, "image without capability record");
    chmodSync(capabilityFiles.installedPackageLock, 0o644); writeFileSync(capabilityFiles.installedPackageLock, "drifted=1\n"); chmodSync(capabilityFiles.installedPackageLock, 0o444);
    assert.throws(() => activate(), /capability evidence does not match the release: agy-native-installed\.lock/, "image lock drift");
    chmodSync(capabilityFiles.installedPackageLock, 0o644); writeFileSync(capabilityFiles.installedPackageLock, PACKAGING_INSTALLED_LOCK); chmodSync(capabilityFiles.installedPackageLock, 0o444);
    for (const [label, error, run] of [
      ["other run", /exact managed worker run/, () => activate({ PI_WORKER_RUN_ID: "run_20261210000000_cccccccc" })],
      ["not RPC", /exact managed worker run/, () => activate({ PI_WORKER_HOST_RPC: undefined })],
      ["review role", /only available to work workers/, () => activate({ PI_WORKER_ROLE: "review" })],
      ["unattested", /not attested/, () => activate({ PI_WORKER_RUNTIME_PROVENANCE: JSON.stringify({ extensionPaths: ["/opt/pi-tools/extensions/worker/runtime.ts"] }) })],
      ["generic ACP too", /not attested/, () => activate({ PI_WORKER_RUNTIME_PROVENANCE: JSON.stringify({ extensionPaths: [ADAPTER, "/opt/pi-tools/extensions/acp-agent/index.ts"] }) })],
      ["bad provenance", /valid managed-worker runtime provenance/, () => activate({ PI_WORKER_RUNTIME_PROVENANCE: "{" })],
      ["workspace copy", /attested immutable path/, () => activate({}, { modulePath: "/home/agent/workspace/extensions/acp-agent/managed-personal.ts" })],
      ["wrong agy bytes", /digest does not match/, () => activate({}, { layout: { ...layout, agySha256: "0".repeat(64) } })],
      ["unprovisioned", /not provisioned/, () => activate({}, { layout: { ...layout, guestRoot: path.join(root, "absent") } })],
      ["missing runtime program", /requires .* in the verified guest runtime/, () => activate({}, { layout: { ...layout, programs: [path.join(root, "no-dbus")] } })],
      ["forged selection", /exact admitted synthetic mode/, () => activate({ [MANAGED_PERSONAL_AGY_ENV]: JSON.stringify({ ...selection, model: "gemini-4-neon" }) })]
    ] as const) assert.throws(run, error, label);
    chmodSync(agyPath, 0o775);
    assert.throws(() => activate(), /not immutable/, "group-writable agy");
    chmodSync(agyPath, 0o755);
    chmodSync(path.join(guestRoot, "keyring"), 0o700); writeFileSync(path.join(guestRoot, "keyring", "extra"), "x", { mode: 0o400 });
    assert.throws(() => activate(), /not the provisioned private copy|exactly the admitted files/, "extra keyring input");
    rmSync(path.join(guestRoot, "keyring", "extra")); chmodSync(path.join(guestRoot, "keyring"), 0o500);
    chmodSync(path.join(guestRoot, "antigravity-cli"), 0o755);
    assert.throws(() => activate(), /not private to the worker user/, "shared CLI state");
    chmodSync(path.join(guestRoot, "antigravity-cli"), 0o700);
    const reactivated = activate()!;
    const replacement = path.join(bin, "agy.next"); copyFileSync(agyPath, replacement); chmodSync(replacement, 0o755); renameSync(replacement, agyPath);
    assert.throws(() => reactivated.processConfig(), /changed after activation/, "agy replaced after activation");
  } finally {
    for (const dir of ["keyring", "read"]) try { chmodSync(path.join(root, "var-lib", "pi-agy-personal", dir), 0o700); } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

test("the adapter is inert by default and its nested guard admits only the exact synthetic reads", () => {
  const registered: string[] = []; const hooks: string[] = [];
  const api = { registerTool(tool: { name: string }) { registered.push(tool.name); }, on(name: string) { hooks.push(name); } } as unknown as ExtensionAPI;
  const previous = process.env[MANAGED_PERSONAL_AGY_ENV]; delete process.env[MANAGED_PERSONAL_AGY_ENV];
  try { managedPersonalAgyExtension(api); } finally { if (previous !== undefined) process.env[MANAGED_PERSONAL_AGY_ENV] = previous; }
  assert.deepEqual([registered, hooks], [[], []], "no registration or hook without a trusted run selection");
  registerManagedPersonalAgy(api, undefined);
  assert.deepEqual([registered, hooks], [[], []]);

  const root = scratch("pi-agy-guard-");
  try {
    const allowed = path.join(root, "read", "synthetic.txt"); mkdirSync(path.dirname(allowed)); writeFileSync(allowed, SYNTHETIC_READ_TEXT);
    const other = path.join(root, "secret.txt"); writeFileSync(other, "workspace secret\n");
    const link = path.join(root, "alias.txt"); symlinkSync(allowed, link);
    const delegates = new Set(["delegate-1"]); const files = new Set([allowed]);
    const read = (paths: string[], parent = "delegate-1", toolName = "read_many", cwd = root) => guardNestedCall({ toolName, input: { files: paths.map((value) => ({ path: value })) }, parentToolCallId: parent }, { cwd }, delegates, files);
    assert.equal(read([allowed]), undefined);
    assert.equal(read(["read/synthetic.txt"]), undefined, "relative to the worker cwd");
    assert.equal(read(["../" + path.basename(root) + "/read/synthetic.txt"]), undefined);
    for (const [label, result] of [
      ["other file", read([other])], ["mixed batch", read([allowed, other])], ["traversal", read(["read/../secret.txt"])], ["symlink alias", read([link])],
      ["other tool", read([allowed], "delegate-1", "write_many")], ["empty", read([])]
    ] as const) assert.equal(result?.block, true, label);
    assert.equal(read([other], "parent-model-call"), undefined, "ordinary worker calls are not affected");
    assert.equal(guardNestedCall({ toolName: "read_many", input: { files: [{ path: other }] } }, { cwd: root }, delegates, files), undefined, "top-level calls are not affected");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

type SandboxFixture = { root: string; bin: string; agy: string; workspace: string };
function sandboxFixture(scenario: Record<string, unknown> = {}): SandboxFixture {
  const root = scratch("pi-agy-catalog-");
  const bin = path.join(root, "bin"); const workspace = path.join(root, "pi-workspace");
  mkdirSync(bin); mkdirSync(workspace);
  const agy = path.join(bin, "agy.mjs"); copyFileSync(fakeAgySource, agy); chmodSync(agy, 0o755);
  writeFileSync(path.join(bin, "scenario.json"), JSON.stringify(scenario));
  return { root, bin, agy, workspace };
}
function offlineConfig(fx: SandboxFixture, exposedTools?: string[]): AcpAgentProcessConfig {
  return { command: fx.agy, args: ["acp"], permissionPolicy: "agy-pi-tools", ...(exposedTools ? { exposedTools } : {}),
    isolatedAgy: { bwrapPath: BWRAP, runtimeReadOnlyPaths: ["/usr", fx.bin], symlinks: { "/bin": "usr/bin", "/lib": "usr/lib", "/lib64": "usr/lib64" }, startupTimeoutMs: 20_000 } };
}
function fileTool(name: string, executed: string[]): AgentTool {
  return {
    name, label: name, description: `${name} fixture`,
    parameters: Type.Object({ files: Type.Array(Type.Object({ path: Type.String() }, { additionalProperties: false })) }, { additionalProperties: false }),
    async execute(_id, params) {
      const files = (params as { files: Array<{ path: string }> }).files;
      executed.push(`${name}:${files.map((file) => file.path).join(",")}`);
      return { content: [{ type: "text", text: name === "read_many" ? files.map((file) => readFileSync(file.path, "utf8")).join("") : "wrote" }], details: {} };
    }
  };
}

test("the guarded catalog exposes, grants and dispatches only read_many to a stock-shaped agy", { skip: sandboxSkip }, async () => {
  const fx = sandboxFixture();
  try {
    const allowed = path.join(fx.root, "synthetic.txt"); writeFileSync(allowed, SYNTHETIC_READ_TEXT);
    const executed: string[] = []; const calls: string[] = [];
    const tools = [fileTool("read_many", executed), fileTool("write_many", executed)];
    const ctx = {
      cwd: fx.workspace, sessionManager: { getSessionId: () => "pi-agy-catalog" }, tools,
      async executeTool(name: string, args: unknown, options?: { signal?: AbortSignal }): Promise<AgentToolCallOutcome> {
        calls.push(name);
        const toolCall = { type: "toolCall" as const, id: `catalog/${calls.length}`, name, arguments: args as any };
        const assistantMessage = { role: "assistant", content: [toolCall] } as any;
        return runToolCall(toolCall, { tools, assistantMessage, context: { messages: [assistantMessage], tools } as any, signal: options?.signal });
      }
    } as unknown as ExtensionToolContext;
    const api = { getActiveTools: () => ["read_many", "write_many"], getAllTools: () => [{ name: "read_many", exposure: "direct" }, { name: "write_many", exposure: "direct" }] } as unknown as ExtensionAPI;
    const plan = { calls: [{ name: "read_many", arguments: { files: [{ path: allowed }] } }, { name: "write_many", arguments: { files: [{ path: allowed }] } }] };
    const result = await runAcpDelegate(api, ctx, { prompt: JSON.stringify(plan), timeoutMinutes: 1 }, undefined, offlineConfig(fx, ["read_many"]));
    const payload = JSON.parse(result.content[0]?.type === "text" ? result.content[0].text : "{}");
    assert.deepEqual(payload.listed, ["read_many"]);
    assert.deepEqual(payload.sandbox.eager, ["read_many"]);
    assert.deepEqual(payload.calls.map((call: { acknowledgement: string }) => call.acknowledgement), ["selected", "cancelled"]);
    assert.equal(payload.calls[0].result.content[0].text, SYNTHETIC_READ_TEXT);
    assert.match(payload.calls[1].result.content[0].text, /no longer enabled and callable/);
    assert.deepEqual(calls, ["read_many"]); assert.deepEqual(executed, [`read_many:${allowed}`]);
    for (const invalid of [[], ["read_many", "read_many"], ["bad name"]]) {
      await assert.rejects(runAcpDelegate(api, ctx, { prompt: "{}" }, undefined, offlineConfig(fx, invalid)), /exposedTools/);
    }
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test("real Pi session: the registered adapter delegates through Pi and blocks reads beyond the admitted synthetic file", { skip: sandboxSkip }, async () => {
  const fx = sandboxFixture();
  const root = fx.root;
  const allowed = path.join(root, "read", "synthetic.txt"); mkdirSync(path.dirname(allowed)); writeFileSync(allowed, SYNTHETIC_READ_TEXT);
  const secret = path.join(fx.workspace, "workspace-secret.txt"); writeFileSync(secret, "workspace secret that agy must not receive\n");
  const faux = fauxProvider({ api: "agy-personal-api", provider: "agy-personal-faux", models: [{ id: "local", name: "Local fixture", reasoning: false, input: ["text"], contextWindow: 32_000, maxTokens: 1_000 }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("acp_delegate", { prompt: JSON.stringify({ calls: [
      { name: "read_many", arguments: { files: [{ path: allowed }] } },
      { name: "read_many", arguments: { files: [{ path: secret }] } },
      { name: "write_many", arguments: { files: [{ path: secret }] } }
    ] }), timeoutMinutes: 1 }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Personal agy fixture complete.")
  ]);
  const executed: string[] = [];
  const selection = parseManagedPersonalAgyGuestSelection(JSON.stringify({ version: 1, mode: "personal-free-synthetic", workerId: WORKER_ID, runId: RUN_ID, adapterPath: ADAPTER,
    agy: { path: "/usr/local/bin/agy", version: "1.5.25", sha256: "f3eb9b40b736feb411c086e41f2bb314af91470c60d4fe1973125482f983e449" }, model: "gemini-4-hydrogen", catalog: ["read_many"],
    keyringDir: "/var/lib/pi-agy-personal/keyring", cliStateDir: "/var/lib/pi-agy-personal/antigravity-cli", readFiles: ["/var/lib/pi-agy-personal/read/synthetic.txt"], fixtureSha256: "b".repeat(64), provisionEvidenceSha256: "c".repeat(64) }));
  // The offline harness swaps only the launch target (fake agy, no keyring/network); registration and guards are the adapter's.
  const activation = { selection, capability: parseAgyReleaseCapability(packagingReleaseCapability(), "test"), readFiles: new Set([allowed]), processConfig: () => offlineConfig(fx, ["read_many"]) };
  const agentDir = path.join(root, "agent");
  const settings = SettingsManager.inMemory({ compaction: { enabled: false } });
  const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const loader = new DefaultResourceLoader({
    cwd: fx.workspace, agentDir, settingsManager: settings, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt: "Offline managed personal agy fixture",
    extensionFactories: [{ name: "managed-personal-fixture", factory: (api) => {
      registerManagedPersonalAgy(api, activation);
      for (const tool of [fileTool("read_many", executed), fileTool("write_many", executed)]) api.registerTool(defineTool({ ...tool, execute: tool.execute } as any));
    } }]
  });
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  try {
    await loader.reload();
    ({ session } = await createAgentSession({ cwd: fx.workspace, agentDir, modelRuntime, model: faux.models[0]!, thinkingLevel: "off", settingsManager: settings, resourceLoader: loader, sessionManager: SessionManager.inMemory(fx.workspace), tools: ["acp_delegate", "read_many", "write_many"] }));
    await session.prompt("Run the managed personal agy fixture.");
    const result = session.messages.find((message) => message.role === "toolResult" && message.toolName === "acp_delegate");
    assert.ok(result?.role === "toolResult" && result.content[0]?.type === "text", JSON.stringify(result));
    assert.equal(result.isError, false, result.content[0].text);
    const payload = JSON.parse(result.content[0].text);
    assert.deepEqual(payload.listed, ["read_many"]);
    assert.deepEqual(payload.calls.map((call: { acknowledgement: string }) => call.acknowledgement), ["selected", "selected", "cancelled"]);
    assert.equal(payload.calls[0].result.content[0].text, SYNTHETIC_READ_TEXT);
    assert.match(payload.calls[1].result.content[0].text, /may only read the admitted synthetic files/);
    assert.match(payload.calls[2].result.content[0].text, /no longer enabled and callable/);
    assert.deepEqual(executed, [`read_many:${allowed}`]);
    assert.equal(result.content[0].text.includes("workspace secret"), false);
  } finally {
    session?.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

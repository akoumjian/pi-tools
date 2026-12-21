import { workerAgyLogin } from "../extensions/worker/agy-primary-settings.js";
import { verifiedPersonalAgyEnvironment, workerAgySessionEnvironment, type WorkerLaunchRecord } from "../extensions/worker/runner.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveManagedPersonalAgyActivation, workerEnrollment, type ManagedPersonalAgyLayout } from "../extensions/acp-agent/managed-personal.js";
import { MANAGED_PERSONAL_AGY_ADAPTER_PATH as ADAPTER, MANAGED_PERSONAL_AGY_ENV, parseAgyReleaseCapability, parseManagedPersonalAgyGuestSelection } from "../extensions/_shared/agy-personal-contract.js";
import {
  MANAGED_PERSONAL_AGY_LIVE_PROVISION_SCRIPT,
  admitManagedPersonalAgyRun, admitEnrolledAgyRun,
  assertManagedPersonalAgyRunBinding,
  inspectManagedPersonalAgyLiveSource,
  isLiveRuntime,
  managedPersonalAgyMountpointsBelow,
  expectedManagedPersonalAgyLiveProvisionOutput,
  managedPersonalAgyCacheBoundary,
  managedPersonalAgyGuestSelection,
  managedPersonalAgyLiveProvisionConfig,
  managedPersonalAgyMounts,
  reverifyManagedPersonalAgyLiveSource,
  type ManagedPersonalAgyAnyRunRuntime,
  type ManagedPersonalAgyLiveRunRuntime,
  type ManagedPersonalAgySelector
} from "../extensions/worker/agy-personal.js";
import { SYNTHETIC_READ_TEXT, encodeMountinfoPath, liveTrialSelection, mountinfoLine, packagingReleaseCapability, writeFakeSealedSource, writeLiveReadFixture, writePackagingCapabilityFiles, writeSyntheticAgyFixture } from "./fixtures/agy-personal-fixture.js";

const WORKER_ID = "worker_20261211000000_aaaaaaaa";
const RUN_ID = "run_20261211000000_bbbbbbbb";
const BWRAP = "/usr/bin/bwrap";
const sandboxReady = process.platform === "linux" && spawnSync(BWRAP, ["--unshare-user", "--unshare-pid", "--dev-bind", "/", "/", "--proc", "/proc", "--", process.execPath, "-e", "process.exit(0)"], { stdio: "ignore", timeout: 10_000 }).status === 0;
const sandboxSkip = sandboxReady ? false : "bubblewrap with unprivileged user namespaces is unavailable; run in a prepared Linux guest";
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
// Not "pi-agy-": the isolated-launcher tests audit TMPDIR for leftover pi-agy-* roots while files run in parallel.
const scratch = (prefix: string) => realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));

/** Remove a scratch tree even when a provisioned guest root left read-only (0500) directories behind. */
function removeTree(root: string): void {
  const reopen = (directory: string): void => {
    const stats = lstatSync(directory, { throwIfNoEntry: false });
    if (!stats || stats.isSymbolicLink() || !stats.isDirectory()) return;
    chmodSync(directory, 0o700);
    for (const name of readdirSync(directory)) reopen(path.join(directory, name));
  };
  reopen(root);
  rmSync(root, { recursive: true, force: true });
}

type Layout = { root: string; home: string; workspace: string; runtime: string; code: string; snapshot: string; source: string; readFixture: { path: string; files: Record<string, string> }; canary: string };

function layout(): Layout {
  const root = scratch("pi-live-mount-");
  const home = path.join(root, "home"); const runtime = path.join(root, "runtime"); const workspace = path.join(runtime, "workers", WORKER_ID, "guest", "workspace"); const code = path.join(root, "Code");
  for (const dir of [home, workspace, code, path.join(runtime, "workers", WORKER_ID, "guest", "run-inputs", RUN_ID)]) mkdirSync(dir, { recursive: true });
  const canary = `CANARY-${randomUUID()}`;
  const source = path.join(root, "operator", "agy-test-account"); mkdirSync(path.dirname(source), { mode: 0o700 });
  writeFakeSealedSource(source, canary);
  return { root, home, workspace, runtime, code, snapshot: path.join(runtime, "workers", WORKER_ID, "guest", "run-inputs", RUN_ID, "agy-personal"), source, readFixture: writeLiveReadFixture(path.join(root, "read-fixture")), canary };
}

type AdmitOptions = { role?: "work" | "review"; expectedUid?: number; mountinfo?: string };

function admitAny(l: Layout, selection: unknown, options: AdmitOptions = {}): ManagedPersonalAgyAnyRunRuntime {
  const previous = process.env.HOME; process.env.HOME = l.home;
  try {
    return admitManagedPersonalAgyRun({ selection, workerId: WORKER_ID, runId: RUN_ID, role: options.role ?? "work", snapshotDirectory: l.snapshot, workspaceRoot: l.workspace, runtimeRoot: l.runtime, codeRoot: l.code, ...(options.expectedUid === undefined ? {} : { expectedUid: options.expectedUid }), ...(options.mountinfo === undefined ? {} : { mountinfo: options.mountinfo }) });
  } finally { previous === undefined ? delete process.env.HOME : process.env.HOME = previous; }
}

/** Admit through the routing entry point and narrow by the runtime type guard (no cast). */
function admit(l: Layout, selection: unknown = liveTrialSelection({ workerId: WORKER_ID, runId: RUN_ID }, l.source, l.readFixture), options: AdmitOptions = {}): ManagedPersonalAgyLiveRunRuntime {
  const runtime = admitAny(l, selection, options);
  assert.ok(isLiveRuntime(runtime), "the live-trial selection routes to live-trial admission");
  return runtime;
}

function filesUnder(root: string): string[] {
  if (!existsSync(root)) return [];
  const found: string[] = []; const stack = [root];
  while (stack.length) { const current = stack.pop()!; for (const name of readdirSync(current)) { const child = path.join(current, name); const info = lstatSync(child); if (info.isDirectory()) stack.push(child); else found.push(child); } }
  return found;
}

function capableReference(runtime: ManagedPersonalAgyLiveRunRuntime, mounts: Array<{ source: string; readOnly?: boolean }> = managedPersonalAgyMounts(runtime)): any {
  return { workerId: WORKER_ID, runId: RUN_ID, extensionPaths: ["/opt/pi-tools/extensions/worker/runtime.ts", ADAPTER], capabilities: { agy: parseAgyReleaseCapability(packagingReleaseCapability(), "test") }, mounts };
}

test("live-trial admission inspects the dedicated source by metadata only and snapshots only the synthetic read target", () => {
  const l = layout();
  try {
    // Unreadable credential files prove the host never opens them; only metadata is inspected.
    for (const file of ["keyring/login.keyring", "keyring/unlock", "antigravity-cli/state/session.json"]) chmodSync(path.join(l.source, file), 0o000);
    const runtime = admit(l);
    assert.equal(runtime.mode, "personal-free-live-trial");
    assert.deepEqual(runtime.liveTrial, { account: "dedicated-test-account", egress: "sandbox-guest-network" });
    assert.equal(runtime.source.root, l.source);
    assert.deepEqual(runtime.source.entries.map(([relative, type]) => `${relative}:${type}`), [
      "antigravity-cli:d", "antigravity-cli/mcp:d", "antigravity-cli/mcp/cache.json:f", "antigravity-cli/settings.json:f", "antigravity-cli/state:d", "antigravity-cli/state/session.json:f", "keyring:d", "keyring/login.keyring:f", "keyring/unlock:f"
    ]);
    assert.deepEqual(filesUnder(l.snapshot).map((file) => path.relative(l.snapshot, file)).sort(), ["SYNTHETIC_ONLY", "read/synthetic.txt"], "only the synthetic read fixture is copied to host run inputs");
    assert.equal(readFileSync(path.join(l.snapshot, "read", "synthetic.txt"), "utf8"), SYNTHETIC_READ_TEXT);
    assert.equal(JSON.stringify(runtime).includes(l.canary), false, "no credential bytes in the host admission");
    assert.deepEqual(managedPersonalAgyMounts(runtime), [{ source: l.snapshot, readOnly: true }, { source: l.source, readOnly: true }]);
    assert.match(managedPersonalAgyCacheBoundary(runtime), /^[a-f0-9]{64}$/);
    assert.notEqual(managedPersonalAgyCacheBoundary(runtime), runtime.readFixtureSha256);
    const synthetic = admitAny(l, { version: 1, mode: "personal-free-synthetic", workerId: WORKER_ID, runId: RUN_ID, fixture: writeSyntheticAgyFixture(path.join(l.root, "synthetic")) });
    assert.equal(synthetic.mode, "personal-free-synthetic", "the synthetic selection still routes to the unchanged synthetic admission");
  } finally { removeTree(l.root); }
});

test("live-trial selection and source admission refuse broad, overlapping, writable, unowned, linked, special, and unbounded inputs", () => {
  const l = layout();
  const run = { workerId: WORKER_ID, runId: RUN_ID };
  const select = (source: string, overrides: Record<string, unknown> = {}) => ({ ...liveTrialSelection(run, source, l.readFixture), ...overrides });
  const rejects = (label: string, error: RegExp, prepare: () => unknown, options: { role?: "work" | "review"; expectedUid?: number } = {}) => {
    assert.throws(() => admit(l, prepare(), options), error, label);
    assert.equal(existsSync(l.snapshot), false, `${label} leaves no host snapshot`);
  };
  const variant = (name: string, mutate: (root: string) => void) => { const root = path.join(l.root, "variants", name); writeFakeSealedSource(root, l.canary); mutate(root); return root; };
  try {
    rejects("missing intent", /exact version 1 host selection/, () => { const value: any = select(l.source); delete value.liveTrial; return value; });
    rejects("other account intent", /dedicated-test-account and sandbox-guest-network/, () => select(l.source, { liveTrial: { account: "real-user", egress: "sandbox-guest-network" } }));
    rejects("host egress intent", /dedicated-test-account and sandbox-guest-network/, () => select(l.source, { liveTrial: { account: "dedicated-test-account", egress: "host-network" } }));
    rejects("model argument", /exact version 1 host selection/, () => select(l.source, { model: "gemini-4-neon" }));
    rejects("environment", /exact version 1 host selection/, () => select(l.source, { environment: { GEMINI_API_KEY: "x" } }));
    rejects("other run", /exact planned run/, () => select(l.source, { runId: "run_20261211000000_cccccccc" }));
    rejects("review role", /only admitted for work runs/, () => select(l.source), { role: "review" });
    rejects("source extra field", /only an exact path/, () => select(l.source, { credentialSource: { path: l.source, copy: true } }));
    rejects("credential-shaped read fixture", /only the synthetic marker and read/, () => select(l.source, { readFixture: writeSyntheticAgyFixture(path.join(l.root, "credential-shaped")) }));
    rejects("relative path", /absolute normalized/, () => select("agy-test-account"));
    rejects("missing source", /missing/, () => select(path.join(l.root, "absent")));
    const link = path.join(l.root, "source-link"); symlinkSync(l.source, link);
    rejects("symlinked root", /canonical/, () => select(link));
    rejects("home itself", /overlaps a home, credential/, () => select(l.home));
    rejects("contains home", /overlaps a home, credential/, () => select(l.root));
    for (const [label, location] of [["inside ~/.gemini", [".gemini", "agy"]], ["inside keyrings", [".local", "share", "keyrings", "agy"]], ["inside agent state", [".local", "share", "agent", "agy"]], ["inside ~/.config", [".config", "agy"]]] as const) {
      const inside = path.join(l.home, ...location); writeFakeSealedSource(inside, l.canary);
      rejects(label, /overlaps a home, credential/, () => select(inside));
    }
    const inWorkspace = path.join(l.workspace, "agy"); writeFakeSealedSource(inWorkspace, l.canary);
    rejects("inside worker workspace", /overlaps a home, credential/, () => select(inWorkspace));
    const inCode = path.join(l.code, "agy"); writeFakeSealedSource(inCode, l.canary);
    rejects("inside mounted code root", /overlaps a home, credential/, () => select(inCode));
    rejects("overlaps read fixture", /overlaps a home, credential/, () => select(l.source, { readFixture: { path: l.source, files: l.readFixture.files } }));
    rejects("group-readable root", /root must be private/, () => select(variant("group-root", (root) => chmodSync(root, 0o750))));
    rejects("other-writable directory", /directory must be private/, () => select(variant("open-dir", (root) => chmodSync(path.join(root, "antigravity-cli", "state"), 0o707))));
    rejects("group-readable file", /file must be private/, () => select(variant("open-file", (root) => chmodSync(path.join(root, "keyring", "unlock"), 0o640))));
    rejects("unowned", /not owned by the operator/, () => select(l.source), { expectedUid: process.getuid!() + 1 });
    rejects("symlink inside", /link or special file/, () => select(variant("inner-link", (root) => symlinkSync("/etc/hostname", path.join(root, "antigravity-cli", "escape")))));
    rejects("hard link", /exactly one link/, () => select(variant("hard-link", (root) => linkSync(path.join(root, "antigravity-cli", "settings.json"), path.join(l.root, "variants", "outside-alias")))));
    rejects("fifo", /link or special file/, () => select(variant("fifo", (root) => { assert.equal(spawnSync("mkfifo", ["-m", "600", path.join(root, "antigravity-cli", "pipe")]).status, 0); })));
    rejects("missing unlock", /exactly login.keyring and unlock/, () => select(variant("no-unlock", (root) => rmSync(path.join(root, "keyring", "unlock")))));
    rejects("extra keyring entry", /exactly login.keyring and unlock/, () => select(variant("extra-keyring", (root) => writeFileSync(path.join(root, "keyring", "user.keyring"), "x", { mode: 0o600 }))));
    rejects("extra top-level entry", /exactly keyring\/ and antigravity-cli\//, () => select(variant("extra-top", (root) => writeFileSync(path.join(root, "oauth_creds.json"), "x", { mode: 0o600 }))));
    rejects("empty unlock", /keyring\/unlock must be 1-4096 bytes/, () => select(variant("empty-unlock", (root) => writeFileSync(path.join(root, "keyring", "unlock"), ""))));
    rejects("oversized unlock", /keyring\/unlock must be 1-4096 bytes/, () => select(variant("big-unlock", (root) => writeFileSync(path.join(root, "keyring", "unlock"), "x".repeat(5000)))));
    rejects("too many entries", /exceeds 2048 entries/, () => select(variant("many", (root) => { const dir = path.join(root, "antigravity-cli", "many"); mkdirSync(dir, { mode: 0o700 }); for (let index = 0; index < 2048; index += 1) writeFileSync(path.join(dir, `f${index}`), "", { mode: 0o600 }); })));
    rejects("too deep", /exceeds depth 12/, () => select(variant("deep", (root) => mkdirSync(path.join(root, "antigravity-cli", ...Array.from({ length: 13 }, (_, index) => `d${index}`)), { recursive: true, mode: 0o700 }))));
    rejects("oversized file", /CLI file exceeds/, () => select(variant("big-file", (root) => { const file = path.join(root, "antigravity-cli", "huge.bin"); writeFileSync(file, "", { mode: 0o600 }); truncateSync(file, 33 * 1024 * 1024); })));
    rejects("oversized total", /CLI state exceeds 134217728 bytes/, () => select(variant("big-total", (root) => { for (let index = 0; index < 5; index += 1) { const file = path.join(root, "antigravity-cli", `part${index}.bin`); writeFileSync(file, "", { mode: 0o600 }); truncateSync(file, 30 * 1024 * 1024); } })));
    rejects("oversized metadata manifest", /metadata manifest exceeds 98304 bytes/, () => select(variant("long-names", (root) => { const dir = path.join(root, "antigravity-cli", "names"); mkdirSync(dir, { mode: 0o700 }); for (let index = 0; index < 800; index += 1) writeFileSync(path.join(dir, `${"n".repeat(120)}${index}`), "", { mode: 0o600 }); })));
    rejects("control character name", /unsupported entry name/, () => select(variant("control-name", (root) => writeFileSync(path.join(root, "antigravity-cli", "bad\u0007name"), "x", { mode: 0o600 }))));
  } finally { removeTree(l.root); }
});

test("a live run binds both read-only mounts and refuses source drift or replacement before use", () => {
  const l = layout();
  try {
    const runtime = admit(l);
    assert.equal(assertManagedPersonalAgyRunBinding(capableReference(runtime), runtime).adapter, ADAPTER);
    assert.throws(() => assertManagedPersonalAgyRunBinding(capableReference(runtime, [{ source: l.snapshot, readOnly: true }]), runtime), /bound exactly once and read-only/, "missing source mount");
    assert.throws(() => assertManagedPersonalAgyRunBinding(capableReference(runtime, [{ source: l.snapshot, readOnly: true }, { source: l.source }]), runtime), /bound exactly once and read-only/, "writable source mount");
    assert.throws(() => assertManagedPersonalAgyRunBinding(capableReference(runtime, [...managedPersonalAgyMounts(runtime), { source: l.source, readOnly: true }]), runtime), /bound exactly once/, "duplicate source mount");
    assert.throws(() => assertManagedPersonalAgyRunBinding({ ...capableReference(runtime), extensionPaths: ["/opt/pi-tools/extensions/worker/runtime.ts"], capabilities: undefined }, runtime), /not an exact agy-capable release/, "legacy release");
    assert.throws(() => assertManagedPersonalAgyRunBinding({ ...capableReference(runtime), runId: "run_20261211000000_cccccccc" }, runtime), /exact Sandbox run/);
    // Each case re-admits the current source first, so it proves only its own change is caught.
    const drift = (label: string, mutate: () => void, restore: () => void = () => undefined) => {
      const fresh = admit(l);
      assert.doesNotThrow(() => reverifyManagedPersonalAgyLiveSource(fresh), `${label}: unchanged source re-verifies`);
      mutate();
      try {
        assert.throws(() => reverifyManagedPersonalAgyLiveSource(fresh), /changed after admission|no longer admissible/, label);
        assert.throws(() => assertManagedPersonalAgyRunBinding(capableReference(fresh), fresh), /changed after admission|no longer admissible/, label);
      } finally { restore(); }
    };
    const settings = path.join(l.source, "antigravity-cli", "settings.json");
    drift("added file", () => writeFileSync(path.join(l.source, "antigravity-cli", "new.json"), "{}", { mode: 0o600 }));
    drift("resized file", () => writeFileSync(settings, "{\"resized\":true}\n"));
    const replacement = path.join(l.source, "antigravity-cli", "settings.next");
    drift("same-size replacement", () => { writeFileSync(replacement, readFileSync(settings), { mode: 0o600 }); renameSync(replacement, settings); });
    drift("re-permissioned", () => chmodSync(path.join(l.source, "keyring"), 0o750), () => chmodSync(path.join(l.source, "keyring"), 0o700));
    drift("removed", () => rmSync(path.join(l.source, "antigravity-cli", "new.json")));
  } finally { removeTree(l.root); }
});

test("guest provisioning proves the read-only mount from inside, copies privately, marks the generation last, and erases failed generations", { skip: sandboxSkip }, () => {
  const l = layout();
  try {
    const runtime = admit(l);
    const bin = path.join(l.root, "opt-bin"); mkdirSync(bin, { mode: 0o755 });
    const agyPath = path.join(bin, "agy"); writeFileSync(agyPath, "#!/bin/sh\necho fake agy 1.5.25\n", { mode: 0o755 }); chmodSync(agyPath, 0o755);
    const agySha256 = sha256(readFileSync(agyPath));
    const guestRoot = path.join(l.root, "var-lib", "pi-agy-personal"); mkdirSync(path.dirname(guestRoot), { mode: 0o755 });
    const capabilityFiles = writePackagingCapabilityFiles(path.join(l.root, "opt-pi-worker", "capabilities"));
    const capability = parseAgyReleaseCapability(packagingReleaseCapability(), "test");
    const uid = process.getuid!(); const gid = process.getgid!();
    const options = { guestRoot, agyPath, agySha256, uid, gid, programs: [process.execPath], requireRoot: false, capabilityFiles };
    const run = (mount: "ro" | "rw" | "none", generation: string, config: Record<string, unknown> = managedPersonalAgyLiveProvisionConfig(runtime, capability, generation, options)) => spawnSync(BWRAP, [
      "--unshare-user", "--unshare-pid", "--die-with-parent", "--dev-bind", "/", "/",
      ...(mount === "ro" ? ["--ro-bind", l.source, l.source] : mount === "rw" ? ["--bind", l.source, l.source] : []),
      "--proc", "/proc", "--", process.execPath, "-e", MANAGED_PERSONAL_AGY_LIVE_PROVISION_SCRIPT, JSON.stringify(config)
    ], { encoding: "utf8", timeout: 30_000 });
    const failed = (label: string, result: ReturnType<typeof run>, error: RegExp) => {
      assert.notEqual(result.status, 0, label); assert.equal(result.stdout, "", label); assert.match(result.stderr, error, label);
      assert.equal(existsSync(guestRoot), false, `${label}: a failed generation leaves no guest root to reuse`);
      assert.equal(`${result.stdout}${result.stderr}`.includes(l.canary), false, `${label}: no credential bytes in output`);
    };
    failed("writable mount", run("rw", randomUUID()), /not mounted read-only in the guest/);
    failed("not a mount", run("none", randomUUID()), /not its own mount in the guest/);
    const generation = randomUUID();
    const driftConfig = managedPersonalAgyLiveProvisionConfig({ ...runtime, source: { ...runtime.source, entries: runtime.source.entries.map(([relative, type, size]) => [relative, type, relative.endsWith("settings.json") ? size + 1 : size] as [string, "d" | "f", number]) } }, capability, generation, options);
    failed("guest-visible drift", run("ro", generation, driftConfig), /differs from the host admission/);
    failed("read fixture drift", run("ro", generation, { ...managedPersonalAgyLiveProvisionConfig(runtime, capability, generation, options), readFiles: { ...runtime.readFiles, "read/synthetic.txt": "0".repeat(64) } }), /read fixture digest mismatch/);
    const before = filesUnder(l.source).map((file) => [path.relative(l.source, file), lstatSync(file).size, lstatSync(file).mtimeMs]);
    const ok = run("ro", generation);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout, expectedManagedPersonalAgyLiveProvisionOutput(runtime, generation, agySha256));
    assert.equal(`${ok.stdout}${ok.stderr}`.includes(l.canary), false, "provisioning never prints credential bytes");
    assert.deepEqual(filesUnder(l.source).map((file) => [path.relative(l.source, file), lstatSync(file).size, lstatSync(file).mtimeMs]), before, "nothing is written back upstream");
    const mode = (relative: string) => lstatSync(path.join(guestRoot, relative)).mode & 0o777;
    assert.deepEqual([mode("keyring"), mode("keyring/login.keyring"), mode("keyring/unlock"), mode("antigravity-cli"), mode("antigravity-cli/state"), mode("antigravity-cli/state/session.json"), mode("read"), mode("read/synthetic.txt"), mode(".generation")],
      [0o500, 0o400, 0o400, 0o700, 0o700, 0o600, 0o500, 0o400, 0o444]);
    assert.equal(readFileSync(path.join(guestRoot, "keyring", "unlock"), "utf8"), `fake-unlock-${l.canary}`, "private guest copy matches the mounted source");
    assert.equal(readFileSync(path.join(guestRoot, ".generation"), "utf8"), `${RUN_ID}\n${generation}\n`);
    assert.deepEqual(readdirSync(path.join(guestRoot, "read")), ["synthetic.txt"], "the synthetic read target is separate from the credential copies");

    // Adapter: the live selection activates only on this run's completed generation.
    const selection = managedPersonalAgyGuestSelection({ ...runtime, provisionGeneration: generation, provisionEvidenceSha256: "9".repeat(64) });
    assert.equal(selection.mode, "personal-free-live-trial");
    assert.equal(JSON.stringify(selection).includes(l.canary), false);
    const env = { PI_WORKER_HOST_RPC: "1", PI_WORKER_ID: WORKER_ID, PI_WORKER_RUN_ID: RUN_ID, PI_WORKER_ROLE: "work", PI_WORKER_RUNTIME_PROVENANCE: JSON.stringify({ extensionPaths: ["/opt/pi-tools/extensions/worker/runtime.ts", ADAPTER], capabilities: { agy: packagingReleaseCapability() } }), [MANAGED_PERSONAL_AGY_ENV]: JSON.stringify(selection) };
    const adapterLayout: ManagedPersonalAgyLayout = { agyPath, agySha256, guestRoot, bwrapPath: process.execPath, programs: [process.execPath], requireRootOwned: false, capabilityFiles };
    const activate = (overrides: Record<string, string> = {}) => resolveManagedPersonalAgyActivation({ env: { ...env, ...overrides }, modulePath: ADAPTER, layout: adapterLayout, uid });
    const activation = activate()!;
    assert.deepEqual([...activation.readFiles], [path.join(guestRoot, "read", "synthetic.txt")]);
    const config = activation.processConfig();
    assert.deepEqual([config.isolatedAgy?.networkMode, config.isolatedAgy?.model, config.isolatedAgy?.dedicatedKeyringDir, config.isolatedAgy?.dedicatedCliStateDir, config.exposedTools], ["personal-sandbox-trial", "gemini-4-hydrogen", path.join(guestRoot, "keyring"), path.join(guestRoot, "antigravity-cli"), ["read_many"]]);
    assert.throws(() => activate({ [MANAGED_PERSONAL_AGY_ENV]: JSON.stringify({ ...selection, provisionGeneration: randomUUID() }) }), /generation does not match/, "earlier or foreign generation");
    for (const [label, value] of [["wrong intent", { ...selection, liveTrial: { account: "real-user", egress: "sandbox-guest-network" } }], ["extra field", { ...selection, credentialPath: l.source }], ["non-uuid generation", { ...selection, provisionGeneration: "reuse" }]] as const) {
      assert.throws(() => parseManagedPersonalAgyGuestSelection(JSON.stringify(value)), /live-trial/, label);
    }
    chmodSync(path.join(guestRoot, ".generation"), 0o644);
    assert.throws(() => activate(), /missing or mutable generation/, "writable marker");
    rmSync(path.join(guestRoot, ".generation"));
    assert.throws(() => activate(), /missing or mutable generation/, "interrupted provisioning");

    const second = randomUUID();
    assert.equal(run("ro", second).status, 0, "a new generation replaces the old one");
    assert.equal(readFileSync(path.join(guestRoot, ".generation"), "utf8"), `${RUN_ID}\n${second}\n`);
    assert.throws(() => activate(), /generation does not match/, "the previous generation's selection is refused");
  } finally {
    for (const dir of ["keyring", "read"]) try { chmodSync(path.join(l.root, "var-lib", "pi-agy-personal", dir), 0o700); } catch {}
    removeTree(l.root);
  }
});

test("the exported selector type admits exactly the synthetic and live-trial host selections", () => {
  const read = { path: "/invented/read-fixture", files: {} };
  // Compile-time seam: these must type-check against the exported ManagedPersonalAgySelector, and the two
  // expect-error entries must stay type errors (an unused directive fails the test build).
  const selectors: ManagedPersonalAgySelector[] = [
    (run) => liveTrialSelection(run, "/invented/source", read),
    (run) => ({ version: 1, mode: "personal-free-synthetic", workerId: run.workerId, runId: run.runId, fixture: read }),
    () => undefined,
    // @ts-expect-error an unknown mode is not a host selection
    (run) => ({ version: 1, mode: "personal-free-default", workerId: run.workerId, runId: run.runId, fixture: read }),
    // @ts-expect-error a live trial without its explicit intent is not a host selection
    (run) => ({ version: 1, mode: "personal-free-live-trial", workerId: run.workerId, runId: run.runId, credentialSource: { path: "/invented/source" }, readFixture: read })
  ];
  const run = { workerId: WORKER_ID, runId: RUN_ID, role: "work" as const };
  assert.deepEqual(selectors.map((select) => select(run)?.mode), ["personal-free-live-trial", "personal-free-synthetic", undefined, "personal-free-default", "personal-free-live-trial"]);
});

test("mount-table decoding finds every mountpoint strictly below the source with exact escapes, whole segments, and fail-closed parsing", () => {
  const table = (...lines: string[]) => Buffer.from(`${lines.join("\n")}\n`, "utf8");
  const root = "/srv/agy test\\dir/source";
  const encoded = encodeMountinfoPath(root);
  assert.equal(encoded, "/srv/agy\\040test\\134dir/source");
  const base = [mountinfoLine(20, "/"), mountinfoLine(21, "/srv"), mountinfoLine(22, encoded, "ro,relatime")];
  assert.deepEqual(managedPersonalAgyMountpointsBelow(table(...base), root), [], "the exact source mount itself is allowed");
  assert.deepEqual(managedPersonalAgyMountpointsBelow(table(...base, mountinfoLine(23, `${encoded}-other`), mountinfoLine(24, `${encoded}x/keyring`), mountinfoLine(25, "/srv/agy\\040test\\134dir")), root), [], "prefix-sharing siblings and parents are not below the source");
  // A same-device bind (same 0:27 as the source mount) below the source.
  assert.deepEqual(managedPersonalAgyMountpointsBelow(table(...base, mountinfoLine(26, `${encoded}/antigravity-cli/state`)), root), [`${root}/antigravity-cli/state`]);
  assert.deepEqual(managedPersonalAgyMountpointsBelow(table(...base, mountinfoLine(27, `${encoded}/antigravity-cli/a\\040b\\011c\\012d\\134e`)), root), [`${root}/antigravity-cli/a b\tc\nd\\e`], "all four kernel escapes decode exactly");
  assert.deepEqual(managedPersonalAgyMountpointsBelow(table(...base, mountinfoLine(28, `${encoded}/keyring\\040(deleted)`)), root), [`${root}/keyring (deleted)`]);
  assert.deepEqual(managedPersonalAgyMountpointsBelow(table(mountinfoLine(1, "/"), mountinfoLine(2, `${encoded}/keyring/login.keyring`)), root).length, 1, "a file bind below the source counts");
  // Byte-exact: UTF-8 bytes match the UTF-8 root; the same name written as a single latin1 byte does not.
  const utf = "/srv/caf\u00e9/source";
  assert.equal(managedPersonalAgyMountpointsBelow(Buffer.from(`${mountinfoLine(1, "/")}\n${mountinfoLine(2, `${utf}/keyring`)}\n`, "utf8"), utf).length, 1);
  assert.equal(managedPersonalAgyMountpointsBelow(Buffer.from(`${mountinfoLine(1, "/")}\n${mountinfoLine(2, `${utf}/keyring`)}\n`, "latin1"), utf).length, 0);
  const refuses = (label: string, value: Buffer, error: RegExp) => assert.throws(() => managedPersonalAgyMountpointsBelow(value, root), error, label);
  refuses("unknown escape", table(...base, mountinfoLine(30, `${encoded}/x\\101`)), /unrecognized escape/);
  refuses("truncated escape", table(...base, mountinfoLine(31, `${encoded}/x\\04`)), /unrecognized escape/);
  refuses("no separator", table(...base, "32 1 0:27 / /srv/x rw,relatime shared:1"), /malformed/);
  refuses("separator too early", table(...base, "33 1 0:27 - tmpfs tmpfs rw"), /malformed/);
  refuses("missing fields after separator", table(...base, "34 1 0:27 / /srv/x rw - tmpfs"), /malformed/);
  for (const point of ["/srv/x/../y", "srv/relative", "/srv//x", "/srv/./x", "/srv/x/"]) refuses(point, table(...base, mountinfoLine(35, point)), /non-canonical/);
  refuses("empty", Buffer.alloc(0), /empty/);
});

/** Guest provisioning inputs (fake agy, capability files, relocated guest root) for running the real guest program. */
function guestHarness(l: Layout) {
  const bin = path.join(l.root, "opt-bin"); mkdirSync(bin, { mode: 0o755 });
  const agyPath = path.join(bin, "agy"); writeFileSync(agyPath, "#!/bin/sh\necho fake agy 1.5.25\n", { mode: 0o755 }); chmodSync(agyPath, 0o755);
  const agySha256 = sha256(readFileSync(agyPath));
  const guestRoot = path.join(l.root, "var-lib", "pi-agy-personal"); mkdirSync(path.dirname(guestRoot), { mode: 0o755 });
  const capabilityFiles = writePackagingCapabilityFiles(path.join(l.root, "opt-pi-worker", "capabilities"));
  const capability = parseAgyReleaseCapability(packagingReleaseCapability(), "test");
  const options = { guestRoot, agyPath, agySha256, uid: process.getuid!(), gid: process.getgid!(), programs: [process.execPath], requireRoot: false, capabilityFiles };
  const config = (runtime: ManagedPersonalAgyLiveRunRuntime, extra: Record<string, unknown> = {}) => ({ ...managedPersonalAgyLiveProvisionConfig(runtime, capability, randomUUID(), options), ...extra });
  const plain = (value: Record<string, unknown>) => spawnSync(process.execPath, ["-e", MANAGED_PERSONAL_AGY_LIVE_PROVISION_SCRIPT, JSON.stringify(value)], { encoding: "utf8", timeout: 30_000 });
  const namespaced = (binds: string[], value: Record<string, unknown>) => spawnSync(BWRAP, [
    "--unshare-user", "--unshare-pid", "--die-with-parent", "--dev-bind", "/", "/", ...binds, "--proc", "/proc", "--", process.execPath, "-e", MANAGED_PERSONAL_AGY_LIVE_PROVISION_SCRIPT, JSON.stringify(value)
  ], { encoding: "utf8", timeout: 30_000 });
  const refused = (label: string, result: ReturnType<typeof plain>, error: RegExp) => {
    assert.notEqual(result.status, 0, label); assert.equal(result.stdout, "", label); assert.match(result.stderr, error, label);
    assert.equal(existsSync(guestRoot), false, `${label}: the refused generation leaves no guest root`);
    assert.equal(`${result.stdout}${result.stderr}`.includes(l.canary), false, `${label}: no credential bytes in output`);
  };
  return { guestRoot, config, plain, namespaced, refused };
}

test("host admission and guest provisioning refuse a nested mountpoint in the mount table, and refuse unreadable or undecodable tables", () => {
  const l = layout();
  try {
    const mountinfo = path.join(l.root, "mountinfo");
    const encoded = encodeMountinfoPath(l.source);
    const write = (...lines: string[]) => writeFileSync(mountinfo, `${lines.join("\n")}\n`);
    // Host: refused before any snapshot exists; the same-device nested bind is invisible to st_dev.
    write(mountinfoLine(1, "/"), mountinfoLine(2, `${encoded}/antigravity-cli/state`));
    assert.throws(() => admit(l, undefined, { mountinfo }), /contains 1 nested mountpoint/);
    assert.equal(existsSync(l.snapshot), false, "refused before the synthetic snapshot");
    assert.throws(() => inspectManagedPersonalAgyLiveSource(l.source, { mountinfo }), /contains 1 nested mountpoint/);
    assert.throws(() => inspectManagedPersonalAgyLiveSource(l.source, { mountinfo: path.join(l.root, "absent-mountinfo") }), /mountpoints cannot be inspected; refusing/);
    write("garbage");
    assert.throws(() => inspectManagedPersonalAgyLiveSource(l.source, { mountinfo }), /cannot be inspected; refusing: Mount table line is malformed/);
    write(mountinfoLine(1, "/"), mountinfoLine(2, `${encoded}/x\\101`));
    assert.throws(() => inspectManagedPersonalAgyLiveSource(l.source, { mountinfo }), /cannot be inspected; refusing: Mount table contains an unrecognized escape/);
    // The exact source mount and prefix-sharing siblings are admitted; a nested mount appearing later fails re-verification.
    write(mountinfoLine(1, "/"), mountinfoLine(2, encoded, "ro,relatime"), mountinfoLine(3, `${encoded}-sibling`), mountinfoLine(4, `${encoded}.d/keyring`));
    const runtime = admit(l, undefined, { mountinfo });
    assert.doesNotThrow(() => reverifyManagedPersonalAgyLiveSource(runtime, { mountinfo }));
    write(mountinfoLine(1, "/"), mountinfoLine(2, encoded, "ro,relatime"), mountinfoLine(3, `${encoded}/keyring`));
    assert.throws(() => reverifyManagedPersonalAgyLiveSource(runtime, { mountinfo }), /no longer admissible: .*nested mountpoint/);

    // Guest: the real guest program, reading invented tables; it refuses before any copy and erases the generation.
    const guest = guestHarness(l);
    const ro = mountinfoLine(2, encoded, "ro,relatime");
    write(mountinfoLine(1, "/"), ro, mountinfoLine(3, `${encoded}/antigravity-cli/state`));
    guest.refused("same-device nested bind", guest.plain(guest.config(runtime, { mountinfo })), /contains a nested mountpoint in the guest/);
    write(mountinfoLine(1, "/"), ro, mountinfoLine(3, `${encoded}/antigravity-cli/a\\040b`));
    guest.refused("escaped nested name", guest.plain(guest.config(runtime, { mountinfo })), /contains a nested mountpoint in the guest/);
    write(mountinfoLine(1, "/"), ro, mountinfoLine(3, `${encoded}/x\\101`));
    guest.refused("unknown escape", guest.plain(guest.config(runtime, { mountinfo })), /unrecognized escape/);
    write(mountinfoLine(1, "/"), ro, "9 1 0:27 / /srv rw");
    guest.refused("malformed line", guest.plain(guest.config(runtime, { mountinfo })), /mount table line is malformed/);
    write(mountinfoLine(1, "/"), ro, mountinfoLine(3, "/srv/../etc"));
    guest.refused("non-canonical point", guest.plain(guest.config(runtime, { mountinfo })), /non-canonical mount point/);
    writeFileSync(mountinfo, "");
    guest.refused("empty table", guest.plain(guest.config(runtime, { mountinfo })), /mount table is empty/);
    guest.refused("unreadable table", guest.plain(guest.config(runtime, { mountinfo: path.join(l.root, "absent-mountinfo") })), /mount table cannot be inspected/);
    // Siblings and parents are not nested; a table that merely claims ro still needs the EROFS proof.
    write(mountinfoLine(1, "/"), mountinfoLine(5, encodeMountinfoPath(path.dirname(l.source))), ro, mountinfoLine(3, `${encoded}-sibling`));
    guest.refused("forged ro table", guest.plain(guest.config(runtime, { mountinfo })), /credential source is writable in the guest/);
    // A source path that itself needs escaping: the guest's own-mount match and nesting both depend on exact decoding.
    const spaced = path.join(l.root, "operator", "agy test\\source"); writeFakeSealedSource(spaced, l.canary);
    const spacedEncoded = encodeMountinfoPath(spaced);
    assert.match(spacedEncoded, /agy\\040test\\134source$/);
    write(mountinfoLine(1, "/"), mountinfoLine(2, spacedEncoded, "ro,relatime"));
    const spacedRuntime = admit(l, liveTrialSelection({ workerId: WORKER_ID, runId: RUN_ID }, spaced, l.readFixture), { mountinfo });
    write(mountinfoLine(1, "/"), mountinfoLine(2, spacedEncoded, "ro,relatime"), mountinfoLine(3, `${spacedEncoded}/keyring`));
    guest.refused("escaped source path with a nested bind", guest.plain(guest.config(spacedRuntime, { mountinfo })), /contains a nested mountpoint in the guest/);
    write(mountinfoLine(1, "/"), mountinfoLine(2, spacedEncoded, "ro,relatime"), mountinfoLine(3, `${spacedEncoded}-sibling`));
    guest.refused("escaped source path, forged ro", guest.plain(guest.config(spacedRuntime, { mountinfo })), /credential source is writable in the guest/);
  } finally { removeTree(l.root); }
});

test("an actual same-filesystem bind mountpoint below the source is refused by host admission and guest provisioning although st_dev matches", { skip: sandboxSkip }, () => {
  const l = layout();
  try {
    const runtime = admit(l);
    const outside = path.join(l.root, "outside-state"); mkdirSync(outside, { mode: 0o700 });
    writeFileSync(path.join(outside, "session.json"), `{"outside":"${l.canary}"}\n`, { mode: 0o600 });
    const nested = path.join(l.source, "antigravity-cli", "state");
    // Host: inspect inside a private mount namespace where the outside directory is bound below the source.
    const moduleUrl = new URL("../extensions/worker/agy-personal.js", import.meta.url).href;
    const probe = [
      `const m = await import(${JSON.stringify(moduleUrl)}); const fs = await import("node:fs");`,
      "const [root, target] = process.argv.slice(1); const devs = [fs.lstatSync(root).dev, fs.lstatSync(target).dev];",
      "let result; try { m.inspectManagedPersonalAgyLiveSource(root); result = 'admitted'; } catch (error) { result = 'refused: ' + error.message; }",
      "process.stdout.write(JSON.stringify({ sameDevice: devs[0] === devs[1], visible: fs.readdirSync(target), result }));"
    ].join("\n");
    const host = spawnSync(BWRAP, ["--unshare-user", "--unshare-pid", "--die-with-parent", "--dev-bind", "/", "/", "--bind", outside, nested, "--proc", "/proc", "--", process.execPath, "--input-type=module", "-e", probe, l.source, nested], { encoding: "utf8", timeout: 30_000 });
    assert.equal(host.status, 0, host.stderr);
    const observed = JSON.parse(host.stdout) as { sameDevice: boolean; visible: string[]; result: string };
    assert.equal(observed.sameDevice, true, "the bind keeps the source's st_dev, so a device comparison alone cannot see it");
    assert.deepEqual(observed.visible, ["session.json"], "outside state is visible below the source through the bind");
    assert.match(observed.result, /^refused: Personal agy credential source contains 1 nested mountpoint/);
    assert.equal(host.stdout.includes(l.canary), false);
    // Guest: the source is its own ro mount, but a same-filesystem bind below it is refused before any copy.
    const guest = guestHarness(l);
    guest.refused("actual nested bind", guest.namespaced(["--ro-bind", l.source, l.source, "--ro-bind", outside, nested], guest.config(runtime)), /contains a nested mountpoint in the guest/);
    // Control: the same guest program and topology without the nested bind provisions successfully.
    const control = guest.namespaced(["--ro-bind", l.source, l.source], guest.config(runtime));
    assert.equal(control.status, 0, control.stderr);
    assert.match(control.stdout, /^PI_AGY_PERSONAL_LIVE_PROVISION_V1\n/);
  } finally {
    for (const dir of ["keyring", "read"]) try { chmodSync(path.join(l.root, "var-lib", "pi-agy-personal", dir), 0o700); } catch {}
    removeTree(l.root);
  }
});


test("one Pi enrollment supplies only its sealed source to the exact selected role", () => {
  const l = layout();
  try {
    const agentDir = path.join(l.home, ".pi", "agent");
    mkdirSync(agentDir, { recursive: true });
    assert.equal(workerAgyLogin(agentDir), undefined);
    const credentialSource = path.join(agentDir, "agy-login.abc123");
    renameSync(l.source, credentialSource);
    const profile = path.join(agentDir, "agy-primary.json");
    const config = { version: 1, agy: "/usr/local/bin/agy", credentialSource };
    writeFileSync(profile, JSON.stringify(config), { mode: 0o600 });
    const source = workerAgyLogin(agentDir);
    assert.ok(source);
    for (const role of ["work", "review", "integration"] as const) {
      const runtime = admitEnrolledAgyRun({ role, workerId: WORKER_ID, runId: RUN_ID, source, agentDir,
        workspaceRoot: l.workspace, runtimeRoot: l.runtime, codeRoot: l.code });
      const sandbox = capableReference(runtime);
      assert.deepEqual(sandbox.mounts, [{ source: credentialSource, readOnly: true }]);
      if (role === "review") sandbox.reviewOverlay = { setupEvidenceSha256: "a".repeat(64) };
      assertManagedPersonalAgyRunBinding(sandbox, runtime);
      assert.throws(() => assertManagedPersonalAgyRunBinding({ ...sandbox, reviewOverlay: role === "review" ? undefined : {} }, runtime));
      const generation = randomUUID();
      const provision = managedPersonalAgyLiveProvisionConfig(runtime, sandbox.capabilities.agy, generation);
      assert.equal(provision.uid, role === "review" ? 0 : 1000);
      const personalAgy = managedPersonalAgyGuestSelection({ ...runtime, provisionGeneration: generation, provisionEvidenceSha256: "9".repeat(64) }, "gemini-4-neon");
      assert.deepEqual(personalAgy.readFiles, []);
      const record = { role, personalAgy, workerId: WORKER_ID, runId: RUN_ID, modelSelection: "agy/gemini-4-neon:high" } as WorkerLaunchRecord;
      assert.throws(() => verifiedPersonalAgyEnvironment({ ...record, modelSelection: "agy/gemini-4-carbon:high" }, sandbox), /model mismatch/);
      const env = verifiedPersonalAgyEnvironment(record, sandbox);
      assert.equal(env.includes(l.canary) || env.includes(credentialSource), false);
      const guest = { PI_WORKER_STATE_ROOT: `/workers/${WORKER_ID}/guest`, PI_WORKER_WORKSPACE_ROOT: `/workers/${WORKER_ID}/guest/workspace` };
      assert.throws(() => workerAgySessionEnvironment(record), /Missing durable/);
      assert.deepEqual(workerAgySessionEnvironment({ ...record, personalAgy: undefined }), {});
      assert.throws(() => workerEnrollment(personalAgy, record.modelSelection, guest), /missing worker/);
      const bound = { ...record, sessionId: randomUUID(), sessionFile: `${guest.PI_WORKER_STATE_ROOT}/session/session.jsonl`,
        nativeAgy: { identity: "e".repeat(64), initial: false } };
      const native = { ...guest, ...workerAgySessionEnvironment(bound) };
      assert.equal(workerEnrollment(personalAgy, record.modelSelection, native).worker.sessionId, bound.sessionId);
      assert.ok(!JSON.stringify(native).includes(credentialSource));
      assert.throws(() => workerAgySessionEnvironment({ ...bound, personalAgy: undefined }), /Unexpected durable/);
      assert.throws(() => workerEnrollment({ ...personalAgy, runId: "other" }, record.modelSelection, native), /binding/);
      assert.throws(() => workerEnrollment(personalAgy, "agy/gemini-4-neon:low", native), /binding/);
      assert.throws(() => workerEnrollment(personalAgy, record.modelSelection, { ...native, PI_WORKER_STATE_ROOT: l.workspace }), /binding/);
      assert.throws(() => verifiedPersonalAgyEnvironment({ ...record, role: role === "work" ? "integration" : "work" }, sandbox));
      assert.throws(() => verifiedPersonalAgyEnvironment({ ...record, modelSelection: "other/model:high" }, sandbox));
    }
    chmodSync(profile, 0o644);
    assert.throws(() => workerAgyLogin(agentDir), /owner-only/);
    chmodSync(profile, 0o600);
    writeFileSync(profile, JSON.stringify({ ...config, credentialSource: agentDir }));
    assert.throws(() => workerAgyLogin(agentDir), /dedicated/);
  } finally { removeTree(l.root); }
});


test("enrolled role provision and activation require only the read-only login mount", { skip: sandboxSkip }, () => {
  for (const role of ["work", "integration", "review"] as const) {
    const l = layout();
    try {
      const agentDir = path.dirname(l.source);
      const root = path.join(agentDir, "agy-login.abc123");
      renameSync(l.source, root);
      const source = inspectManagedPersonalAgyLiveSource(root);
      const runtime = admitEnrolledAgyRun({ role, workerId: WORKER_ID, runId: RUN_ID, source, agentDir,
        workspaceRoot: l.workspace, runtimeRoot: l.runtime, codeRoot: l.code });
      const bin = path.join(l.root, "opt-bin"); mkdirSync(bin, { mode: 0o755 });
      const agyPath = path.join(bin, "agy"); writeFileSync(agyPath, "#!/bin/sh\necho fake agy 1.5.25\n", { mode: 0o755 }); chmodSync(agyPath, 0o755);
      const agySha256 = sha256(readFileSync(agyPath));
      const guestRoot = path.join(l.root, "var-lib", "pi-agy-personal"); mkdirSync(path.dirname(guestRoot), { mode: 0o755 });
      const capabilityFiles = writePackagingCapabilityFiles(path.join(l.root, "opt-pi-worker", "capabilities"));
      const capability = parseAgyReleaseCapability(packagingReleaseCapability(), "test");
      const uid = process.getuid!(); const gid = process.getgid!();
      const options = { guestRoot, agyPath, agySha256, uid, gid, programs: [process.execPath], requireRoot: false, capabilityFiles };
      const run = (mount: "ro" | "rw" | "none", generation: string, config: Record<string, unknown> = managedPersonalAgyLiveProvisionConfig(runtime, capability, generation, options)) => spawnSync(BWRAP, [
        "--unshare-user", "--unshare-pid", "--die-with-parent", "--dev-bind", "/", "/",
        ...(mount === "ro" ? ["--ro-bind", source.root, source.root] : mount === "rw" ? ["--bind", source.root, source.root] : []),
        "--proc", "/proc", "--", process.execPath, "-e", MANAGED_PERSONAL_AGY_LIVE_PROVISION_SCRIPT, JSON.stringify(config)
      ], { encoding: "utf8", timeout: 30_000 });
      const generation = randomUUID();
      const result = run("ro", generation);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, expectedManagedPersonalAgyLiveProvisionOutput(runtime, generation, agySha256));
      const selection = managedPersonalAgyGuestSelection({ ...runtime, provisionGeneration: generation, provisionEvidenceSha256: "9".repeat(64) });
      const env = { PI_WORKER_HOST_RPC: "1", PI_WORKER_ID: WORKER_ID, PI_WORKER_RUN_ID: RUN_ID, PI_WORKER_ROLE: role, PI_WORKER_AGY_PRIMARY_ROUTE: "agy/gemini-4-hydrogen:high", PI_WORKER_RUNTIME_PROVENANCE: JSON.stringify({ extensionPaths: ["/opt/pi-tools/extensions/worker/runtime.ts", ADAPTER], capabilities: { agy: packagingReleaseCapability() } }), [MANAGED_PERSONAL_AGY_ENV]: JSON.stringify(selection) };
      const adapterLayout: ManagedPersonalAgyLayout = { agyPath, agySha256, guestRoot, bwrapPath: process.execPath, programs: [process.execPath], requireRootOwned: false, capabilityFiles };
      const activate = (overrides: Record<string, string> = {}) => resolveManagedPersonalAgyActivation({ env: { ...env, ...overrides }, modulePath: ADAPTER, layout: adapterLayout, uid });
      assert.equal(activate()?.readFiles.size, 0);
      assert.throws(() => activate({ PI_WORKER_ROLE: role === "work" ? "review" : "work" }), /role mismatch/);
      assert.throws(() => activate({ PI_WORKER_AGY_PRIMARY_ROUTE: "" }), /exact Gemini/);
      reverifyManagedPersonalAgyLiveSource(runtime);
    } finally { removeTree(l.root); }
  }
});

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  MANAGED_PERSONAL_AGY_ADAPTER_PATH,
  MANAGED_PERSONAL_AGY_CAPABILITY_FILES,
  MANAGED_PERSONAL_AGY_CATALOG,
  MANAGED_PERSONAL_AGY_EXECUTABLE,
  MANAGED_PERSONAL_AGY_GUEST_CLI_STATE,
  MANAGED_PERSONAL_AGY_GUEST_KEYRING,
  MANAGED_PERSONAL_AGY_GUEST_ROOT,
  MANAGED_PERSONAL_AGY_GUEST_UID,
  MANAGED_PERSONAL_AGY_LIMITS,
  MANAGED_PERSONAL_AGY_LIVE_INTENT, isEnrolledAgyIntent, type EnrolledAgyIntent,
  MANAGED_PERSONAL_AGY_LIVE_LIMITS,
  MANAGED_PERSONAL_AGY_LIVE_MODE,
  MANAGED_PERSONAL_AGY_MODE,
  MANAGED_PERSONAL_AGY_SYNTHETIC_MARKER,
  MANAGED_PERSONAL_AGY_MODEL,
  MANAGED_PERSONAL_AGY_SHA256,
  MANAGED_PERSONAL_AGY_SYNTHETIC_MARKER_TEXT,
  MANAGED_PERSONAL_AGY_VERSION,
  classifyManagedPersonalAgyFixturePath,
  hasAttestedManagedPersonalAgyAdapter,
  managedPersonalAgyFixtureDigest,
  managedPersonalAgyLiveSourceDigest,
  managedPersonalAgyReadTargets,
  validateManagedPersonalAgyReadFixtureFiles,
  type ManagedPersonalAgyLiveGuestSelection,
  type ManagedPersonalAgyLiveSourceEntry,
  agyCapabilityManifestText,
  parseManagedPersonalAgyGuestSelection,
  parseWorkerGuestCapabilities,
  validateManagedPersonalAgyFixtureFiles,
  type AgyReleaseCapability,
  type ManagedPersonalAgyFixtureFiles,
  type ManagedPersonalAgyGuestSelection
} from "../_shared/agy-personal-contract.js";
import type { WorkerRole } from "./registry.js";
import type { WorkerSandboxReference } from "./sandbox.js";

const execFileAsync = promisify(execFile);
const SHA256 = /^[a-f0-9]{64}$/;
/** Linux Secret Service and namespace programs required by the proved launcher inside the guest. */
export const MANAGED_PERSONAL_AGY_GUEST_PROGRAMS = ["/usr/bin/bwrap", "/usr/bin/dbus-run-session", "/usr/bin/dbus-daemon", "/usr/bin/gnome-keyring-daemon", "/usr/bin/dbus-send"] as const;

/**
 * Trusted host selection for one exact planned run. It is only reachable through host code (the worker extension's
 * internal dependency hook), never through `worker_run` arguments, workspace files, inputs, or the environment.
 */
export type ManagedPersonalAgyRunSelection = {
  version: 1;
  mode: typeof MANAGED_PERSONAL_AGY_MODE;
  workerId: string;
  runId: string;
  fixture: { path: string; files: ManagedPersonalAgyFixtureFiles };
};
/** Exactly one typed host selection: the synthetic fixture mode or the separately intended live trial. No default. */
export type ManagedPersonalAgyHostSelection = ManagedPersonalAgyRunSelection | ManagedPersonalAgyLiveTrialSelection;
export type ManagedPersonalAgySelector = (run: { workerId: string; runId: string; role: WorkerRole }) => ManagedPersonalAgyHostSelection | undefined;

/** Durable per-run admission, persisted in the host-only run runtime. */
export type ManagedPersonalAgyRunRuntime = {
  version: 1;
  mode: typeof MANAGED_PERSONAL_AGY_MODE;
  workerId: string;
  runId: string;
  snapshot: string;
  files: ManagedPersonalAgyFixtureFiles;
  fixtureSha256: string;
  provisionEvidenceSha256?: string;
};

/** Admit an exact synthetic fixture for exactly the planned work run, and snapshot it into host-owned run inputs. */
export function admitManagedPersonalAgySelection(input: {
  selection: unknown;
  workerId: string;
  runId: string;
  role: WorkerRole;
  snapshotDirectory: string;
  workspaceRoot: string;
  runtimeRoot: string;
}): ManagedPersonalAgyRunRuntime {
  const selection = input.selection;
  if (!isRecord(selection) || !exactKeys(selection, ["version", "mode", "workerId", "runId", "fixture"]) || selection.version !== 1 || selection.mode !== MANAGED_PERSONAL_AGY_MODE) {
    throw new Error("Personal agy selection is not an exact version 1 synthetic host selection.");
  }
  if (selection.workerId !== input.workerId || selection.runId !== input.runId) throw new Error(`Personal agy selection does not name the exact planned run ${input.workerId}/${input.runId}.`);
  if (input.role !== "work") throw new Error(`Personal agy mode is only admitted for work runs, not ${input.role}.`);
  const fixture = selection.fixture;
  if (!isRecord(fixture) || !exactKeys(fixture, ["path", "files"]) || typeof fixture.path !== "string") throw new Error("Personal agy selection fixture must contain only an exact path and file digests.");
  const files = validateManagedPersonalAgyFixtureFiles(fixture.files);
  const snapshot = snapshotPinnedFixture(fixture.path, files, input);
  return { version: 1, mode: MANAGED_PERSONAL_AGY_MODE, workerId: input.workerId, runId: input.runId, snapshot, files, fixtureSha256: sha256(Buffer.from(managedPersonalAgyFixtureDigest(files))) };
}

/** Validate an exact pinned fixture directory and copy it into the host-owned run snapshot (synthetic content only). */
function snapshotPinnedFixture(source: string, files: ManagedPersonalAgyFixtureFiles, input: { snapshotDirectory: string; workspaceRoot: string; runtimeRoot: string }): string {
  if (!path.isAbsolute(source) || path.normalize(source) !== source || Buffer.byteLength(source) > 4096) throw new Error("Personal agy fixture path must be an absolute normalized path.");
  let canonical: string;
  try { canonical = realpathSync(source); }
  catch { throw new Error(`Personal agy fixture is missing: ${source}.`); }
  if (canonical !== source || !lstatSync(source).isDirectory()) throw new Error("Personal agy fixture must be a canonical directory without symlinks.");
  const home = canonicalOrResolved(homedir());
  for (const root of sensitiveRoots(input.workspaceRoot, input.runtimeRoot, home)) {
    if (overlaps(root, canonical, home)) throw new Error(`Personal agy fixture overlaps a credential, runtime, or writable root: ${root}.`);
  }
  const snapshot = path.resolve(input.snapshotDirectory);
  if (snapshot === canonical || within(snapshot, canonical) || within(canonical, snapshot)) throw new Error("Personal agy fixture cannot overlap its run snapshot.");
  assertExactFixtureTree(canonical, files);
  rmSync(snapshot, { recursive: true, force: true });
  mkdirSync(snapshot, { recursive: false, mode: 0o700 });
  try {
    let cliBytes = 0;
    for (const [relative, digest] of Object.entries(files)) {
      const kind = classifyManagedPersonalAgyFixturePath(relative)!;
      const bytes = readExactFile(path.join(canonical, ...relative.split("/")), kind);
      if (sha256(bytes) !== digest) throw new Error(`Personal agy fixture digest mismatch: ${relative}.`);
      if (kind === "marker" && bytes.toString("utf8") !== MANAGED_PERSONAL_AGY_SYNTHETIC_MARKER_TEXT) throw new Error("Personal agy fixture is not labelled with the exact synthetic-only marker.");
      if (kind === "cli" && (cliBytes += bytes.length) > MANAGED_PERSONAL_AGY_LIMITS.cliBytes) throw new Error(`Personal agy fixture CLI seed exceeds ${MANAGED_PERSONAL_AGY_LIMITS.cliBytes} bytes.`);
      const target = path.join(snapshot, ...relative.split("/"));
      mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, bytes, { mode: 0o400, flag: "wx" });
    }
  } catch (error) {
    rmSync(snapshot, { recursive: true, force: true });
    throw error;
  }
  return snapshot;
}

/**
 * A selected run requires a capable release: the exact validated `guest.capabilities.agy` record (base plus three
 * evidence digests) and its matching adapter attested exactly once and last. Adapter presence alone never suffices.
 */
export function assertManagedPersonalAgyRelease(reference: Pick<WorkerSandboxReference, "extensionPaths" | "capabilities">): AgyReleaseCapability {
  const capability = reference.capabilities === undefined ? undefined : parseWorkerGuestCapabilities(reference.capabilities, reference.extensionPaths, "Approved worker release")?.agy;
  if (!capability || !hasAttestedManagedPersonalAgyAdapter(reference.extensionPaths) || capability.adapter !== MANAGED_PERSONAL_AGY_ADAPTER_PATH ||
    capability.path !== MANAGED_PERSONAL_AGY_EXECUTABLE || capability.sha256 !== MANAGED_PERSONAL_AGY_SHA256 || capability.agyVersion !== MANAGED_PERSONAL_AGY_VERSION) {
    throw new Error(`Approved worker release is not an exact agy-capable release attesting ${MANAGED_PERSONAL_AGY_ADAPTER_PATH}; personal agy mode is refused.`);
  }
  return capability;
}

/**
 * Guest provisioning program, executed as root by the host through `sbx exec`. Arguments are positional and
 * host-generated. It verifies the pinned agy executable and required programs, then copies the read-only run
 * snapshot into fixed guest-local paths owned by the worker UID. It never prints fixture contents.
 */
/**
 * Guest checks shared by both provisioning programs. They expect `fs`, `path`, `crypto`, `root`, `agy`, `agySha`,
 * `programs`, `strict`, `capabilityJson`, and `capabilityText`, and leave a fresh, empty guest root with its three
 * private directories.
 */
const PROVISION_GUEST_CHECKS = [
  "const fail=(message)=>{throw new Error(message)};",
  "if(strict&&process.getuid()!==0)fail('personal agy provisioning requires root');",
  "const hash=(bytes)=>crypto.createHash('sha256').update(bytes).digest('hex');",
  "const readNoFollow=(file)=>{const st=fs.lstatSync(file);if(!st.isFile())fail('not a regular file: '+file);const fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));try{const cur=fs.fstatSync(fd);if(!cur.isFile()||cur.ino!==st.ino||cur.dev!==st.dev)fail('file changed: '+file);return fs.readFileSync(fd)}finally{fs.closeSync(fd)}};",
  "const immutable=(file)=>{const st=fs.lstatSync(file);if(st.isSymbolicLink())fail('symlink in immutable path: '+file);if(strict&&st.uid!==0)fail('not root-owned: '+file);if((st.mode&0o022)!==0)fail('group/other writable: '+file);return st};",
  "const agyStat=immutable(agy);if(!agyStat.isFile()||(agyStat.mode&0o111)===0)fail('agy is not an executable regular file');",
  "if(strict)for(let dir=path.dirname(agy);;dir=path.dirname(dir)){immutable(dir);if(dir===path.dirname(dir))break}",
  "const agyDigest=hash(readNoFollow(agy));if(agyDigest!==agySha)fail('agy digest mismatch');",
  "for(const program of programs){const st=fs.statSync(program);if(!st.isFile()||(st.mode&0o111)===0)fail('missing required program: '+program)}",
  "const capabilityFiles=JSON.parse(capabilityJson);for(const [file,digest] of capabilityFiles){immutable(file);if(hash(readNoFollow(file))!==digest)fail('image capability evidence mismatch: '+file)}",
  "if(readNoFollow(capabilityFiles[0][0]).toString('utf8')!==capabilityText)fail('image capability record mismatch');",
  "const reopen=(dir)=>{let st;try{st=fs.lstatSync(dir)}catch{return}if(st.isSymbolicLink()||!st.isDirectory())return;fs.chmodSync(dir,0o700);for(const name of fs.readdirSync(dir))reopen(path.join(dir,name))};",
  "reopen(root);fs.rmSync(root,{recursive:true,force:true});fs.mkdirSync(root,{mode:0o755});fs.chmodSync(root,0o755);",
  "const keyring=path.join(root,'keyring'),read=path.join(root,'read'),cli=path.join(root,'antigravity-cli');",
  "for(const dir of [keyring,read,cli])fs.mkdirSync(dir,{mode:0o700});"
];

export const MANAGED_PERSONAL_AGY_PROVISION_SCRIPT = [
  "const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');",
  "const [snapshot,root,agy,agySha,uidText,gidText,filesJson,programsJson,requireRoot,fixtureSha,capabilityJson,capabilityText]=process.argv.slice(1);",
  "const uid=Number(uidText),gid=Number(gidText),files=JSON.parse(filesJson),programs=JSON.parse(programsJson),strict=requireRoot==='1';",
  ...PROVISION_GUEST_CHECKS,
  "let count=0;const cliDirs=new Set([cli]);",
  "for(const [relative,digest] of Object.entries(files).sort(([a],[b])=>a.localeCompare(b))){",
  "  const parts=relative.split('/');if(parts.some((part)=>!part||part==='.'||part==='..'))fail('invalid fixture path');",
  "  const bytes=readNoFollow(path.join(snapshot,...parts));if(hash(bytes)!==digest)fail('fixture digest mismatch: '+relative);",
  "  count+=1;if(relative==='SYNTHETIC_ONLY')continue;",
  "  let target;const cliFile=parts[0]==='cli-state';",
  "  if(parts[0]==='keyring'||parts[0]==='read')target=path.join(root,...parts);",
  "  else if(cliFile){target=path.join(cli,...parts.slice(1));for(let dir=path.dirname(target);dir!==cli;dir=path.dirname(dir))cliDirs.add(dir);fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700})}",
  "  else fail('unexpected fixture path');",
  "  fs.writeFileSync(target,bytes,{flag:'wx',mode:0o600});fs.chownSync(target,uid,gid);fs.chmodSync(target,cliFile?0o600:0o400);",
  "}",
  "for(const dir of cliDirs){fs.chownSync(dir,uid,gid);fs.chmodSync(dir,0o700)}",
  "for(const dir of [keyring,read]){fs.chownSync(dir,uid,gid);fs.chmodSync(dir,0o500)}",
  "const rootStat=fs.lstatSync(root);if((rootStat.mode&0o022)!==0||(strict&&rootStat.uid!==0))fail('guest root is not immutable');",
  "process.stdout.write(['PI_AGY_PERSONAL_PROVISION_V1','agy='+agyDigest,'fixture='+fixtureSha,'files='+count,''].join(String.fromCharCode(10)));"
].join("\n");

/**
 * The image's capability files, each paired with its release evidence digest, verified in the guest before any copy:
 * `agy.json` (whose exact bytes are also the base record), the requested package lock, and the installed lock.
 */
export function managedPersonalAgyCapabilityEvidence(capability: AgyReleaseCapability, files = MANAGED_PERSONAL_AGY_CAPABILITY_FILES): Array<[string, string]> {
  return [[files.manifest, capability.capabilityManifestSha256], [files.nativePackageLock, capability.nativePackageLockSha256], [files.installedPackageLock, capability.installedPackageLockSha256]];
}

export function managedPersonalAgyProvisionArgs(runtime: ManagedPersonalAgyRunRuntime, capability: AgyReleaseCapability, options: {
  guestRoot?: string; agyPath?: string; agySha256?: string; uid?: number; gid?: number; programs?: readonly string[]; requireRoot?: boolean; capabilityFiles?: typeof MANAGED_PERSONAL_AGY_CAPABILITY_FILES;
} = {}): string[] {
  return [
    runtime.snapshot, options.guestRoot ?? MANAGED_PERSONAL_AGY_GUEST_ROOT, options.agyPath ?? MANAGED_PERSONAL_AGY_EXECUTABLE, options.agySha256 ?? MANAGED_PERSONAL_AGY_SHA256,
    String(options.uid ?? MANAGED_PERSONAL_AGY_GUEST_UID), String(options.gid ?? MANAGED_PERSONAL_AGY_GUEST_UID), JSON.stringify(runtime.files),
    JSON.stringify(options.programs ?? MANAGED_PERSONAL_AGY_GUEST_PROGRAMS), options.requireRoot === false ? "0" : "1", runtime.fixtureSha256,
    JSON.stringify(managedPersonalAgyCapabilityEvidence(capability, options.capabilityFiles)), agyCapabilityManifestText(capability)
  ];
}

export function expectedManagedPersonalAgyProvisionOutput(runtime: ManagedPersonalAgyRunRuntime, agySha256 = MANAGED_PERSONAL_AGY_SHA256): string {
  return `PI_AGY_PERSONAL_PROVISION_V1\nagy=${agySha256}\nfixture=${runtime.fixtureSha256}\nfiles=${Object.keys(runtime.files).length}\n`;
}

/** Host step after Sandbox creation and before supervisor launch. Fails closed on any identity or evidence mismatch. */
export async function provisionManagedPersonalAgyAsync<T extends ManagedPersonalAgyAnyRunRuntime>(sbxPath: string, reference: WorkerSandboxReference, runtime: T): Promise<T>;
export async function provisionManagedPersonalAgyAsync(sbxPath: string, reference: WorkerSandboxReference, runtime: ManagedPersonalAgyAnyRunRuntime): Promise<ManagedPersonalAgyAnyRunRuntime> {
  if (isLiveRuntime(runtime)) return provisionManagedPersonalAgyLiveAsync(sbxPath, reference, runtime);
  const capability = assertManagedPersonalAgyRunBinding(reference, runtime);
  const args = ["exec", "--user", "root", reference.sandboxName, "/usr/bin/env", "-u", "BASH_ENV", "-u", "ENV", "PATH=/usr/sbin:/usr/bin:/sbin:/bin", "/usr/bin/node", "-e", MANAGED_PERSONAL_AGY_PROVISION_SCRIPT, ...managedPersonalAgyProvisionArgs(runtime, capability)];
  const { stdout, stderr } = await execFileAsync(sbxPath, args, { encoding: "utf8", maxBuffer: 64 * 1024, timeout: 60_000 });
  if (stdout !== expectedManagedPersonalAgyProvisionOutput(runtime)) throw new Error("Personal agy guest provisioning returned unexpected evidence.");
  return { ...runtime, provisionEvidenceSha256: sha256(Buffer.from(`${JSON.stringify(args)}\n${stdout}\n${stderr}`)) };
}

export function assertManagedPersonalAgyRunBinding(reference: WorkerSandboxReference, runtime: ManagedPersonalAgyAnyRunRuntime): AgyReleaseCapability {
  if (isLiveRuntime(runtime)) return assertManagedPersonalAgyLiveBinding(reference, runtime);
  assertManagedPersonalAgyRunRuntime(runtime);
  if (reference.workerId !== runtime.workerId || reference.runId !== runtime.runId) throw new Error("Personal agy admission does not belong to this exact Sandbox run.");
  const capability = assertManagedPersonalAgyRelease(reference);
  if (reference.reviewOverlay) throw new Error("Personal agy mode is refused for review Sandboxes.");
  if (!reference.mounts.some((mount) => mount.source === runtime.snapshot && mount.readOnly === true)) throw new Error("Personal agy fixture snapshot is not bound read-only into this Sandbox.");
  return capability;
}

/** Exact guest selection for the launch manifest, only after verified provisioning evidence exists. */
export function managedPersonalAgyGuestSelection(runtime: ManagedPersonalAgyAnyRunRuntime, model?: string): ManagedPersonalAgyGuestSelection {
  if (isLiveRuntime(runtime)) return managedPersonalAgyLiveGuestSelection(runtime, model);
  assertManagedPersonalAgyRunRuntime(runtime);
  if (!runtime.provisionEvidenceSha256 || !SHA256.test(runtime.provisionEvidenceSha256)) throw new Error("Personal agy selection has no verified guest provisioning evidence.");
  const selection: ManagedPersonalAgyGuestSelection = {
    version: 1, mode: MANAGED_PERSONAL_AGY_MODE, workerId: runtime.workerId, runId: runtime.runId, adapterPath: MANAGED_PERSONAL_AGY_ADAPTER_PATH,
    agy: { path: MANAGED_PERSONAL_AGY_EXECUTABLE, version: MANAGED_PERSONAL_AGY_VERSION, sha256: MANAGED_PERSONAL_AGY_SHA256 },
    model: MANAGED_PERSONAL_AGY_MODEL, catalog: [...MANAGED_PERSONAL_AGY_CATALOG], keyringDir: MANAGED_PERSONAL_AGY_GUEST_KEYRING, cliStateDir: MANAGED_PERSONAL_AGY_GUEST_CLI_STATE,
    readFiles: managedPersonalAgyReadTargets(runtime.files), fixtureSha256: runtime.fixtureSha256, provisionEvidenceSha256: runtime.provisionEvidenceSha256
  };
  return parseManagedPersonalAgyGuestSelection(JSON.stringify(selection));
}

// ---------------------------------------------------------------------------------------------------------------
// Live trial: dedicated operator-supplied credential source for a dedicated test account.
// ---------------------------------------------------------------------------------------------------------------

/**
 * Operator input for one exact live-trial work run, supplied only through the trusted host selector. The credential
 * source is a dedicated, private, host-backed root with exactly `keyring/{login.keyring,unlock}` and
 * `antigravity-cli/`. It is mounted read-only and copied only inside the disposable guest. The separate read fixture
 * is synthetic and is the only Pi `read_many` target.
 */
export type ManagedPersonalAgyLiveTrialSelection = {
  version: 1;
  mode: typeof MANAGED_PERSONAL_AGY_LIVE_MODE;
  workerId: string;
  runId: string;
  liveTrial: { account: "dedicated-test-account"; egress: "sandbox-guest-network" };
  credentialSource: { path: string };
  readFixture: { path: string; files: ManagedPersonalAgyFixtureFiles };
};

export type ManagedPersonalAgyLiveSource = {
  root: string;
  entries: ManagedPersonalAgyLiveSourceEntry[];
  manifestSha256: string;
  /** Host-only identity (inode, mode, owner, times, links); detects replacement or drift without reading contents. */
  identitySha256: string;
};

export type ManagedPersonalAgyLiveRunRuntime = {
  version: 1;
  mode: typeof MANAGED_PERSONAL_AGY_LIVE_MODE;
  workerId: string;
  runId: string;
  liveTrial: typeof MANAGED_PERSONAL_AGY_LIVE_INTENT | EnrolledAgyIntent;
  source: ManagedPersonalAgyLiveSource;
  readSnapshot?: string;
  readFiles: ManagedPersonalAgyFixtureFiles;
  readFixtureSha256: string;
  provisionGeneration?: string;
  provisionEvidenceSha256?: string;
};

export type ManagedPersonalAgyAnyRunRuntime = ManagedPersonalAgyRunRuntime | ManagedPersonalAgyLiveRunRuntime;

export function isLiveRuntime(runtime: ManagedPersonalAgyAnyRunRuntime): runtime is ManagedPersonalAgyLiveRunRuntime {
  return isRecord(runtime) && runtime.mode === MANAGED_PERSONAL_AGY_LIVE_MODE;
}

/** Route a trusted host selection to the exact synthetic or live-trial admission. There is no implicit live mode. */
export function admitManagedPersonalAgyRun(input: Parameters<typeof admitManagedPersonalAgySelection>[0] & { codeRoot: string; expectedUid?: number; mountinfo?: string }): ManagedPersonalAgyAnyRunRuntime {
  return isRecord(input.selection) && input.selection.mode === MANAGED_PERSONAL_AGY_LIVE_MODE ? admitManagedPersonalAgyLiveTrial(input) : admitManagedPersonalAgySelection(input);
}

/** Read-only Sandbox mounts for an admitted run: the synthetic snapshot, plus the credential source for a live trial. */
export function managedPersonalAgyMounts(runtime: ManagedPersonalAgyAnyRunRuntime): Array<{ source: string; readOnly: true }> {
  if (!isLiveRuntime(runtime)) return [{ source: runtime.snapshot, readOnly: true }];
  assertManagedPersonalAgyLiveRunRuntime(runtime);
  const sources = runtime.readSnapshot ? [runtime.readSnapshot, runtime.source.root] : [runtime.source.root];
  return sources.map(source => ({ source, readOnly: true }));
}

/** Cache-boundary input. The synthetic value is unchanged; a live trial binds its mode, read fixture, and source metadata. */
export function managedPersonalAgyCacheBoundary(runtime: ManagedPersonalAgyAnyRunRuntime): string {
  return isLiveRuntime(runtime) ? sha256(Buffer.from(JSON.stringify([runtime.mode, runtime.liveTrial, runtime.readFixtureSha256, runtime.source.manifestSha256, runtime.source.identitySha256]))) : runtime.fixtureSha256;
}

/** Only the enrollment helper's direct child is eligible, never a caller-selected ancestor or sibling. */
export function admitEnrolledAgyRun(input: {
  agentDir: string; source: ManagedPersonalAgyLiveSource; role: WorkerRole; workerId: string; runId: string;
  workspaceRoot: string; runtimeRoot: string; codeRoot: string;
}): ManagedPersonalAgyLiveRunRuntime {
  const { source, role, workerId, runId } = input;
  if (path.dirname(source.root) !== realpathSync(input.agentDir) || !/^agy-login\.[a-zA-Z0-9]{6}$/.test(path.basename(source.root))) {
    throw new Error("Worker agy requires a dedicated /agy:login enrollment.");
  }
  for (const root of [input.workspaceRoot, input.runtimeRoot, input.codeRoot]) {
    const blocked = canonicalOrResolved(root);
    if (blocked === source.root || within(blocked, source.root) || within(source.root, blocked)) throw new Error("Worker agy enrollment overlaps a worker root.");
  }
  return { version: 1, mode: MANAGED_PERSONAL_AGY_LIVE_MODE, workerId, runId, source,
    liveTrial: { account: "pi-login", egress: "sandbox-guest-network", role },
    readFiles: {}, readFixtureSha256: sha256(Buffer.from(managedPersonalAgyFixtureDigest({}))) };
}

export function admitManagedPersonalAgyLiveTrial(input: {
  selection: unknown; workerId: string; runId: string; role: WorkerRole; snapshotDirectory: string; workspaceRoot: string; runtimeRoot: string; codeRoot: string; expectedUid?: number; mountinfo?: string;
}): ManagedPersonalAgyLiveRunRuntime {
  const selection = input.selection;
  if (!isRecord(selection) || !exactKeys(selection, ["version", "mode", "workerId", "runId", "liveTrial", "credentialSource", "readFixture"]) || selection.version !== 1 || selection.mode !== MANAGED_PERSONAL_AGY_LIVE_MODE) {
    throw new Error("Personal agy live-trial selection is not an exact version 1 host selection.");
  }
  if (!isRecord(selection.liveTrial) || !exactKeys(selection.liveTrial, ["account", "egress"]) || selection.liveTrial.account !== MANAGED_PERSONAL_AGY_LIVE_INTENT.account || selection.liveTrial.egress !== MANAGED_PERSONAL_AGY_LIVE_INTENT.egress) {
    throw new Error("Personal agy live trial requires the explicit dedicated-test-account and sandbox-guest-network intent.");
  }
  if (selection.workerId !== input.workerId || selection.runId !== input.runId) throw new Error(`Personal agy selection does not name the exact planned run ${input.workerId}/${input.runId}.`);
  if (input.role !== "work") throw new Error(`Personal agy mode is only admitted for work runs, not ${input.role}.`);
  const credential = selection.credentialSource; const fixture = selection.readFixture;
  if (!isRecord(credential) || !exactKeys(credential, ["path"]) || typeof credential.path !== "string") throw new Error("Personal agy credential source must contain only an exact path.");
  if (!isRecord(fixture) || !exactKeys(fixture, ["path", "files"]) || typeof fixture.path !== "string") throw new Error("Personal agy read fixture must contain only an exact path and file digests.");
  const readFiles = validateManagedPersonalAgyReadFixtureFiles(fixture.files);
  const root = credential.path;
  if (!path.isAbsolute(root) || path.normalize(root) !== root || Buffer.byteLength(root) > 4096) throw new Error("Personal agy credential source must be an absolute normalized path.");
  let canonical: string;
  try { canonical = realpathSync(root); }
  catch { throw new Error("Personal agy credential source is missing."); }
  if (canonical !== root) throw new Error("Personal agy credential source must be canonical and not traverse a symlink.");
  const home = canonicalOrResolved(homedir());
  const snapshotDirectory = path.resolve(input.snapshotDirectory);
  for (const blocked of [...sensitiveRoots(input.workspaceRoot, input.runtimeRoot, home), canonicalOrResolved(input.codeRoot), canonicalOrResolved(fixture.path), snapshotDirectory]) {
    if (overlaps(blocked, canonical, home)) throw new Error(`Personal agy credential source overlaps a home, credential, runtime, code, fixture, or writable root: ${blocked}.`);
  }
  const source = inspectManagedPersonalAgyLiveSource(canonical, { expectedUid: input.expectedUid, mountinfo: input.mountinfo });
  const readSnapshot = snapshotPinnedFixture(fixture.path, readFiles, input);
  return {
    version: 1, mode: MANAGED_PERSONAL_AGY_LIVE_MODE, workerId: input.workerId, runId: input.runId, liveTrial: { ...MANAGED_PERSONAL_AGY_LIVE_INTENT },
    source, readSnapshot, readFiles, readFixtureSha256: sha256(Buffer.from(managedPersonalAgyFixtureDigest(readFiles)))
  };
}

/** The kernel escapes exactly space, tab, newline, and backslash in mountinfo paths as three-digit octal. */
const MOUNTINFO_ESCAPES = new Map([["040", " "], ["011", "\t"], ["012", "\n"], ["134", "\\"]]);

/**
 * Decode every mount point (field 5) of a `/proc/self/mountinfo` table read as bytes. Paths stay in byte-preserving
 * latin1 form so comparisons are exact for any filename bytes. Unknown escapes, malformed lines, an empty table, or a
 * non-canonical mount point fail closed.
 */
export function managedPersonalAgyMountpoints(table: Buffer): string[] {
  const lines = table.toString("latin1").split("\n").filter((line) => line.length > 0);
  if (lines.length === 0) throw new Error("Mount table is empty.");
  return lines.map((line) => {
    const fields = line.split(" ");
    const separator = fields.indexOf("-", 6);
    if (separator < 6 || fields.length < separator + 4) throw new Error("Mount table line is malformed.");
    const raw = fields[4]!;
    let point = "";
    for (let index = 0; index < raw.length; index += 1) {
      if (raw[index] !== "\\") { point += raw[index]; continue; }
      const decoded = MOUNTINFO_ESCAPES.get(raw.slice(index + 1, index + 4));
      if (decoded === undefined) throw new Error("Mount table contains an unrecognized escape.");
      point += decoded; index += 3;
    }
    if (point !== "/" && (!point.startsWith("/") || point.slice(1).split("/").some((segment) => !segment || segment === "." || segment === ".."))) throw new Error("Mount table contains a non-canonical mount point.");
    return point;
  });
}

/** Mount points strictly below `root`, compared by whole path segments on exact bytes. */
export function managedPersonalAgyMountpointsBelow(table: Buffer, root: string): string[] {
  const key = Buffer.from(root, "utf8").toString("latin1");
  return managedPersonalAgyMountpoints(table).filter((point) => point.startsWith(`${key}/`));
}

/** Refuse any mountpoint strictly below the source, including same-filesystem binds that keep `st_dev`. */
function assertNoNestedMountpoints(root: string, mountinfo: string): void {
  let nested: string[];
  try { nested = managedPersonalAgyMountpointsBelow(readFileSync(mountinfo), root); }
  catch (error) { throw new Error(`Personal agy credential source mountpoints cannot be inspected; refusing: ${error instanceof Error ? error.message : String(error)}`); }
  if (nested.length > 0) throw new Error(`Personal agy credential source contains ${nested.length} nested mountpoint(s).`);
}

/**
 * Inspect the dedicated source by metadata only: no credential file is ever opened on the host. Requires a private
 * root owned by the operator, exactly `keyring/{login.keyring,unlock}` and a bounded `antigravity-cli/` tree of
 * ordinary single-link files and directories on one filesystem, with no group/other permissions anywhere and no
 * mountpoint below the root in the host mount table (an unreadable table refuses).
 */
export function inspectManagedPersonalAgyLiveSource(root: string, options: { expectedUid?: number; mountinfo?: string } = {}): ManagedPersonalAgyLiveSource {
  const expectedUid = options.expectedUid ?? process.getuid?.();
  if (expectedUid === undefined) throw new Error("Personal agy credential source ownership cannot be verified on this platform.");
  const mountinfo = options.mountinfo ?? "/proc/self/mountinfo";
  const rootStat = lstatSync(root, { throwIfNoEntry: false });
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error("Personal agy credential source must be a directory, not a link or special file.");
  // Checked before any entry below the root is examined, and again after the walk.
  assertNoNestedMountpoints(root, mountinfo);
  const privateNode = (label: string, stats: Stats) => {
    if (stats.uid !== expectedUid) throw new Error(`Personal agy credential source ${label} is not owned by the operator.`);
    if ((stats.mode & 0o077) !== 0) throw new Error(`Personal agy credential source ${label} must be private (no group or other permissions).`);
  };
  privateNode("root", rootStat);
  const entries: ManagedPersonalAgyLiveSourceEntry[] = [];
  const identity: unknown[] = [[rootStat.dev, rootStat.ino, rootStat.mode, rootStat.uid, rootStat.mtimeMs, rootStat.ctimeMs]];
  let cliEntries = 0; let cliBytes = 0;
  const walk = (relative: string, depth: number): void => {
    const directory = relative ? path.join(root, ...relative.split("/")) : root;
    for (const name of readdirSync(directory).sort()) {
      if (Buffer.byteLength(name) > MANAGED_PERSONAL_AGY_LIVE_LIMITS.nameBytes || [...name].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)) throw new Error("Personal agy credential source contains an unsupported entry name.");
      const child = relative ? `${relative}/${name}` : name;
      const stats = lstatSync(path.join(directory, name));
      if (stats.dev !== rootStat.dev) throw new Error("Personal agy credential source contains a nested mount.");
      if (stats.isSymbolicLink() || (!stats.isDirectory() && !stats.isFile())) throw new Error("Personal agy credential source contains a link or special file.");
      privateNode(stats.isDirectory() ? "directory" : "file", stats);
      if (stats.isFile() && stats.nlink !== 1) throw new Error("Personal agy credential source files must have exactly one link.");
      if (child.startsWith("antigravity-cli/")) {
        if (++cliEntries > MANAGED_PERSONAL_AGY_LIVE_LIMITS.cliEntries) throw new Error(`Personal agy credential source CLI state exceeds ${MANAGED_PERSONAL_AGY_LIVE_LIMITS.cliEntries} entries.`);
        if (depth > MANAGED_PERSONAL_AGY_LIVE_LIMITS.cliDepth) throw new Error(`Personal agy credential source CLI state exceeds depth ${MANAGED_PERSONAL_AGY_LIVE_LIMITS.cliDepth}.`);
        if (stats.isFile() && stats.size > MANAGED_PERSONAL_AGY_LIVE_LIMITS.cliFileBytes) throw new Error(`Personal agy credential source CLI file exceeds ${MANAGED_PERSONAL_AGY_LIVE_LIMITS.cliFileBytes} bytes.`);
        if (stats.isFile() && (cliBytes += stats.size) > MANAGED_PERSONAL_AGY_LIVE_LIMITS.cliTotalBytes) throw new Error(`Personal agy credential source CLI state exceeds ${MANAGED_PERSONAL_AGY_LIVE_LIMITS.cliTotalBytes} bytes.`);
      }
      entries.push([child, stats.isDirectory() ? "d" : "f", stats.isDirectory() ? 0 : stats.size]);
      identity.push([child, stats.ino, stats.mode, stats.uid, stats.nlink, stats.size, stats.mtimeMs, stats.ctimeMs]);
      if (stats.isDirectory()) walk(child, depth + 1);
    }
  };
  walk("", 0);
  assertNoNestedMountpoints(root, mountinfo);
  if (Buffer.byteLength(JSON.stringify(entries)) > MANAGED_PERSONAL_AGY_LIVE_LIMITS.manifestBytes) throw new Error(`Personal agy credential source metadata manifest exceeds ${MANAGED_PERSONAL_AGY_LIVE_LIMITS.manifestBytes} bytes.`);
  const top = entries.filter(([relative]) => !relative.includes("/")).map(([relative, type]) => `${relative}:${type}`);
  if (JSON.stringify(top) !== JSON.stringify(["antigravity-cli:d", "keyring:d"])) throw new Error("Personal agy credential source must contain exactly keyring/ and antigravity-cli/.");
  const keyring = entries.filter(([relative]) => relative.startsWith("keyring/"));
  if (JSON.stringify(keyring.map(([relative, type]) => `${relative}:${type}`)) !== JSON.stringify(["keyring/login.keyring:f", "keyring/unlock:f"])) throw new Error("Personal agy credential source keyring/ must contain exactly login.keyring and unlock.");
  for (const [relative, , size] of keyring) {
    const limit = relative.endsWith("/unlock") ? MANAGED_PERSONAL_AGY_LIMITS.unlockBytes : MANAGED_PERSONAL_AGY_LIMITS.keyringBytes;
    if (size < 1 || size > limit) throw new Error(`Personal agy credential source ${relative} must be 1-${limit} bytes.`);
  }
  return { root, entries, manifestSha256: managedPersonalAgyLiveSourceDigest(entries), identitySha256: sha256(Buffer.from(JSON.stringify(identity))) };
}

/** Re-inspect immediately before use; any added, removed, resized, replaced, re-permissioned, or re-owned entry fails. */
export function reverifyManagedPersonalAgyLiveSource(runtime: ManagedPersonalAgyLiveRunRuntime, options: { expectedUid?: number; mountinfo?: string } = {}): void {
  let current: ManagedPersonalAgyLiveSource;
  try { current = inspectManagedPersonalAgyLiveSource(runtime.source.root, options); }
  catch (error) { throw new Error(`Personal agy credential source is no longer admissible: ${error instanceof Error ? error.message : String(error)}`); }
  if (current.manifestSha256 !== runtime.source.manifestSha256 || current.identitySha256 !== runtime.source.identitySha256) throw new Error("Personal agy credential source changed after admission; refusing to use it.");
}

export function assertManagedPersonalAgyLiveRunRuntime(runtime: ManagedPersonalAgyLiveRunRuntime): void {
  const source = isRecord(runtime) ? runtime.source : undefined;
  if (!isRecord(runtime) || runtime.version !== 1 || runtime.mode !== MANAGED_PERSONAL_AGY_LIVE_MODE || typeof runtime.workerId !== "string" || typeof runtime.runId !== "string" ||
    (!isEnrolledAgyIntent(runtime.liveTrial) && (JSON.stringify(runtime.liveTrial) !== JSON.stringify(MANAGED_PERSONAL_AGY_LIVE_INTENT) ||
      typeof runtime.readSnapshot !== "string" || !path.isAbsolute(runtime.readSnapshot))) ||
    !isRecord(source) || typeof source.root !== "string" || !path.isAbsolute(source.root) || !Array.isArray(source.entries) || !SHA256.test(String(source.manifestSha256)) || !SHA256.test(String(source.identitySha256)) ||
    managedPersonalAgyLiveSourceDigest(source.entries) !== source.manifestSha256 || typeof runtime.readFixtureSha256 !== "string") throw new Error("Invalid personal agy live-trial admission.");
  const enrolled = isEnrolledAgyIntent(runtime.liveTrial);
  if (enrolled && (runtime.readSnapshot !== undefined || !isRecord(runtime.readFiles) || Object.keys(runtime.readFiles).length)) throw new Error("Enrolled agy cannot mount trial inputs.");
  const readFiles = enrolled ? {} : validateManagedPersonalAgyReadFixtureFiles(runtime.readFiles);
  if (sha256(Buffer.from(managedPersonalAgyFixtureDigest(readFiles))) !== runtime.readFixtureSha256) throw new Error("Personal agy live-trial read fixture digest mismatch.");
}

/** A live run's exact Sandbox: same run, exact capable release, both read-only mounts, and an unchanged source. */
export function assertManagedPersonalAgyLiveBinding(reference: WorkerSandboxReference, runtime: ManagedPersonalAgyLiveRunRuntime, options: { expectedUid?: number; mountinfo?: string } = {}): AgyReleaseCapability {
  assertManagedPersonalAgyLiveRunRuntime(runtime);
  if (reference.workerId !== runtime.workerId || reference.runId !== runtime.runId) throw new Error("Personal agy admission does not belong to this exact Sandbox run.");
  const capability = assertManagedPersonalAgyRelease(reference);
  const review = isEnrolledAgyIntent(runtime.liveTrial) && runtime.liveTrial.role === "review";
  if (Boolean(reference.reviewOverlay) !== review) throw new Error("Personal agy admission mismatch for review Sandboxes.");
  for (const { source } of managedPersonalAgyMounts(runtime)) {
    if (reference.mounts.filter((mount) => mount.source === source).length !== 1 || !reference.mounts.some((mount) => mount.source === source && mount.readOnly === true)) {
      throw new Error("Personal agy live-trial inputs are not bound exactly once and read-only into this Sandbox.");
    }
  }
  reverifyManagedPersonalAgyLiveSource(runtime, options);
  return capability;
}

/**
 * Live-trial guest provisioning, executed as root through `sbx exec` with one JSON argument. It runs the shared
 * image/agy checks, then proves from inside the guest that the credential source is its own read-only mount with no
 * mountpoint below it (byte-exact decoded mount table plus a non-mutating EROFS write-access probe), matches the host's
 * metadata manifest, and copies it into the existing private agy locations. A generation marker is written last; any
 * failure erases the guest root.
 */
export const MANAGED_PERSONAL_AGY_LIVE_PROVISION_SCRIPT = [
  "const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');",
  "const cfg=JSON.parse(process.argv[1]);const {source,readSnapshot,root,agy,agySha,readFiles,readFixtureSha,capabilityJson,capabilityText,manifest,manifestSha,mountinfo,generation,runId,limits}=cfg;",
  "const uid=Number(cfg.uid),gid=Number(cfg.gid),programs=cfg.programs,strict=cfg.requireRoot===true;",
  ...PROVISION_GUEST_CHECKS,
  "try{",
  "  const bs=String.fromCharCode(92),nl=String.fromCharCode(10);",
  "  const escapes=new Map([['040',' '],['011',String.fromCharCode(9)],['012',nl],['134',bs]]);",
  "  const decode=(value)=>{let out='';for(let i=0;i<value.length;i++){if(value[i]!==bs){out+=value[i];continue}const ch=escapes.get(value.slice(i+1,i+4));if(ch===undefined)fail('guest mount table contains an unrecognized escape');out+=ch;i+=3}return out};",
  "  const canonicalPoint=(point)=>point==='/'||(point[0]==='/'&&point.slice(1).split('/').every((part)=>part&&part!=='.'&&part!=='..'));",
  "  let table;try{table=fs.readFileSync(mountinfo).toString('latin1')}catch{fail('guest mount table cannot be inspected')}",
  "  const mounts=table.split(nl).filter(Boolean).map((line)=>{const fields=line.split(' ');const sep=fields.indexOf('-',6);if(sep<6||fields.length<sep+4)fail('guest mount table line is malformed');const point=decode(fields[4]);if(!canonicalPoint(point))fail('guest mount table contains a non-canonical mount point');return {point,options:fields[5]}});",
  "  if(mounts.length===0)fail('guest mount table is empty');",
  "  const sourceKey=Buffer.from(source,'utf8').toString('latin1');const own=mounts.filter((mount)=>mount.point===sourceKey);",
  "  if(own.length===0)fail('credential source is not its own mount in the guest');",
  "  if(!own[own.length-1].options.split(',').includes('ro'))fail('credential source is not mounted read-only in the guest');",
  "  if(mounts.some((mount)=>mount.point.startsWith(sourceKey+'/')))fail('credential source contains a nested mountpoint in the guest');",
  "  let writable=true;try{fs.accessSync(source,fs.constants.W_OK)}catch(error){if(error.code!=='EROFS')throw error;writable=false}if(writable)fail('credential source is writable in the guest');",
  "  const sourceStat=fs.lstatSync(source);if(!sourceStat.isDirectory()||sourceStat.isSymbolicLink())fail('credential source is not a directory');",
  "  const seen=[];const walk=(relative)=>{const dir=relative?path.join(source,...relative.split('/')):source;for(const name of fs.readdirSync(dir).sort()){const child=relative?relative+'/'+name:name;const st=fs.lstatSync(path.join(dir,name));if(st.dev!==sourceStat.dev)fail('credential source contains a nested mount');if(st.isDirectory()){seen.push([child,'d',0]);walk(child)}else if(st.isFile())seen.push([child,'f',st.size]);else fail('credential source contains a link or special file')}};",
  "  walk('');if(JSON.stringify(seen)!==JSON.stringify(manifest)||hash(JSON.stringify(manifest))!==manifestSha)fail('credential source differs from the host admission');",
  "  let total=0;const copy=(from,to,mode,size)=>{const data=readNoFollow(from);if(data.length!==size)fail('credential source changed while copying');total+=data.length;if(total>limits.total)fail('credential source exceeds its bounds');fs.writeFileSync(to,data,{flag:'wx',mode:0o600});fs.chownSync(to,uid,gid);fs.chmodSync(to,mode)};",
  "  const cliDirs=[cli];for(const [relative,type,size] of manifest){const parts=relative.split('/');",
  "    if(parts[0]==='keyring'&&type==='f')copy(path.join(source,...parts),path.join(keyring,parts[1]),0o400,size);",
  "    else if(parts[0]==='antigravity-cli'&&parts.length>1){const target=path.join(cli,...parts.slice(1));if(type==='d'){fs.mkdirSync(target,{mode:0o700});cliDirs.push(target)}else copy(path.join(source,...parts),target,0o600,size)}}",
  "  for(const dir of cliDirs){fs.chownSync(dir,uid,gid);fs.chmodSync(dir,0o700)}",
  "  let reads=0;for(const [relative,digest] of Object.entries(readFiles).sort(([a],[b])=>a.localeCompare(b))){const parts=relative.split('/');if(parts.some((part)=>!part||part==='.'||part==='..'))fail('invalid read fixture path');const data=readNoFollow(path.join(readSnapshot,...parts));if(hash(data)!==digest)fail('read fixture digest mismatch: '+relative);if(relative==='SYNTHETIC_ONLY')continue;if(parts[0]!=='read'||parts.length!==2)fail('unexpected read fixture path');const target=path.join(read,parts[1]);fs.writeFileSync(target,data,{flag:'wx',mode:0o600});fs.chownSync(target,uid,gid);fs.chmodSync(target,0o400);reads+=1}",
  "  for(const dir of [keyring,read]){fs.chownSync(dir,uid,gid);fs.chmodSync(dir,0o500)}",
  "  const rootStat=fs.lstatSync(root);if((rootStat.mode&0o022)!==0||(strict&&rootStat.uid!==0))fail('guest root is not immutable');",
  "  const marker=path.join(root,'.generation');fs.writeFileSync(marker,runId+nl+generation+nl,{flag:'wx',mode:0o444});fs.chmodSync(marker,0o444);",
  "  process.stdout.write(['PI_AGY_PERSONAL_LIVE_PROVISION_V1','agy='+agyDigest,'readFixture='+readFixtureSha,'reads='+reads,'source='+manifestSha,'entries='+manifest.length,'generation='+generation,''].join(nl));",
  "}catch(error){reopen(root);fs.rmSync(root,{recursive:true,force:true});throw error}"
].join("\n");

export function managedPersonalAgyLiveProvisionConfig(runtime: ManagedPersonalAgyLiveRunRuntime, capability: AgyReleaseCapability, generation: string, options: {
  guestRoot?: string; agyPath?: string; agySha256?: string; uid?: number; gid?: number; programs?: readonly string[]; requireRoot?: boolean; capabilityFiles?: typeof MANAGED_PERSONAL_AGY_CAPABILITY_FILES; mountinfo?: string;
} = {}): Record<string, unknown> {
  const guestUid = isEnrolledAgyIntent(runtime.liveTrial) && runtime.liveTrial.role === "review" ? 0 : MANAGED_PERSONAL_AGY_GUEST_UID;
  return {
    source: runtime.source.root, readSnapshot: runtime.readSnapshot, root: options.guestRoot ?? MANAGED_PERSONAL_AGY_GUEST_ROOT, agy: options.agyPath ?? MANAGED_PERSONAL_AGY_EXECUTABLE,
    agySha: options.agySha256 ?? MANAGED_PERSONAL_AGY_SHA256, uid: options.uid ?? guestUid, gid: options.gid ?? guestUid,
    programs: [...(options.programs ?? MANAGED_PERSONAL_AGY_GUEST_PROGRAMS)], requireRoot: options.requireRoot !== false, readFiles: runtime.readFiles, readFixtureSha: runtime.readFixtureSha256,
    capabilityJson: JSON.stringify(managedPersonalAgyCapabilityEvidence(capability, options.capabilityFiles)), capabilityText: agyCapabilityManifestText(capability),
    manifest: runtime.source.entries, manifestSha: runtime.source.manifestSha256, mountinfo: options.mountinfo ?? "/proc/self/mountinfo", generation, runId: runtime.runId,
    limits: { total: MANAGED_PERSONAL_AGY_LIVE_LIMITS.cliTotalBytes + MANAGED_PERSONAL_AGY_LIMITS.keyringBytes + MANAGED_PERSONAL_AGY_LIMITS.unlockBytes }
  };
}

export function expectedManagedPersonalAgyLiveProvisionOutput(runtime: ManagedPersonalAgyLiveRunRuntime, generation: string, agySha256 = MANAGED_PERSONAL_AGY_SHA256): string {
  const reads = Object.keys(runtime.readFiles).filter((relative) => relative !== MANAGED_PERSONAL_AGY_SYNTHETIC_MARKER).length;
  return `PI_AGY_PERSONAL_LIVE_PROVISION_V1\nagy=${agySha256}\nreadFixture=${runtime.readFixtureSha256}\nreads=${reads}\nsource=${runtime.source.manifestSha256}\nentries=${runtime.source.entries.length}\ngeneration=${generation}\n`;
}

export async function provisionManagedPersonalAgyLiveAsync(sbxPath: string, reference: WorkerSandboxReference, runtime: ManagedPersonalAgyLiveRunRuntime): Promise<ManagedPersonalAgyLiveRunRuntime> {
  const capability = assertManagedPersonalAgyLiveBinding(reference, runtime);
  // A fresh generation per attempt: a failed or earlier generation is never accepted by the guest adapter.
  const generation = randomUUID();
  const args = ["exec", "--user", "root", reference.sandboxName, "/usr/bin/env", "-u", "BASH_ENV", "-u", "ENV", "PATH=/usr/sbin:/usr/bin:/sbin:/bin", "/usr/bin/node", "-e", MANAGED_PERSONAL_AGY_LIVE_PROVISION_SCRIPT, JSON.stringify(managedPersonalAgyLiveProvisionConfig(runtime, capability, generation))];
  const { stdout, stderr } = await execFileAsync(sbxPath, args, { encoding: "utf8", maxBuffer: 64 * 1024, timeout: 120_000 });
  if (stdout !== expectedManagedPersonalAgyLiveProvisionOutput(runtime, generation)) throw new Error("Personal agy live-trial guest provisioning returned unexpected evidence.");
  return { ...runtime, provisionGeneration: generation, provisionEvidenceSha256: sha256(Buffer.from(`${JSON.stringify(args)}\n${stdout}\n${stderr}`)) };
}

export function managedPersonalAgyLiveGuestSelection(runtime: ManagedPersonalAgyLiveRunRuntime, model?: string): ManagedPersonalAgyLiveGuestSelection {
  assertManagedPersonalAgyLiveRunRuntime(runtime);
  if (!runtime.provisionEvidenceSha256 || !SHA256.test(runtime.provisionEvidenceSha256) || typeof runtime.provisionGeneration !== "string") throw new Error("Personal agy live-trial selection has no verified guest provisioning evidence.");
  const selection: ManagedPersonalAgyLiveGuestSelection = {
    version: 1, mode: MANAGED_PERSONAL_AGY_LIVE_MODE, workerId: runtime.workerId, runId: runtime.runId, adapterPath: MANAGED_PERSONAL_AGY_ADAPTER_PATH,
    agy: { path: MANAGED_PERSONAL_AGY_EXECUTABLE, version: MANAGED_PERSONAL_AGY_VERSION, sha256: MANAGED_PERSONAL_AGY_SHA256 },
    model: model ?? MANAGED_PERSONAL_AGY_MODEL, catalog: [...MANAGED_PERSONAL_AGY_CATALOG], keyringDir: MANAGED_PERSONAL_AGY_GUEST_KEYRING, cliStateDir: MANAGED_PERSONAL_AGY_GUEST_CLI_STATE,
    readFiles: managedPersonalAgyReadTargets(runtime.readFiles), liveTrial: { ...runtime.liveTrial }, readFixtureSha256: runtime.readFixtureSha256,
    sourceManifestSha256: runtime.source.manifestSha256, provisionGeneration: runtime.provisionGeneration, provisionEvidenceSha256: runtime.provisionEvidenceSha256
  };
  return parseManagedPersonalAgyGuestSelection(JSON.stringify(selection)) as ManagedPersonalAgyLiveGuestSelection;
}

export function assertManagedPersonalAgyRunRuntime(runtime: ManagedPersonalAgyRunRuntime): void {
  if (!isRecord(runtime) || runtime.version !== 1 || runtime.mode !== MANAGED_PERSONAL_AGY_MODE || typeof runtime.workerId !== "string" || typeof runtime.runId !== "string" ||
    typeof runtime.snapshot !== "string" || !path.isAbsolute(runtime.snapshot) || typeof runtime.fixtureSha256 !== "string" || !SHA256.test(runtime.fixtureSha256)) throw new Error("Invalid personal agy run admission.");
  const files = validateManagedPersonalAgyFixtureFiles(runtime.files);
  if (sha256(Buffer.from(managedPersonalAgyFixtureDigest(files))) !== runtime.fixtureSha256) throw new Error("Personal agy run admission digest mismatch.");
}

function assertExactFixtureTree(root: string, files: ManagedPersonalAgyFixtureFiles): void {
  const expectedFiles = new Set(Object.keys(files));
  const expectedDirs = new Set<string>();
  for (const relative of expectedFiles) for (let dir = path.posix.dirname(relative); dir !== "."; dir = path.posix.dirname(dir)) expectedDirs.add(dir);
  const seenFiles = new Set<string>();
  let nodes = 0;
  const visit = (relative: string): void => {
    for (const name of readdirSync(path.join(root, ...relative.split("/").filter(Boolean))).sort()) {
      if (++nodes > 256) throw new Error("Personal agy fixture has too many filesystem nodes.");
      const child = relative ? `${relative}/${name}` : name;
      const metadata = lstatSync(path.join(root, ...child.split("/")));
      if (metadata.isSymbolicLink()) throw new Error(`Personal agy fixture rejects symbolic links: ${child}.`);
      if (metadata.isDirectory()) {
        if (!expectedDirs.has(child)) throw new Error(`Personal agy fixture contains an unlisted directory: ${child}.`);
        visit(child);
      } else if (metadata.isFile()) {
        if (!expectedFiles.has(child)) throw new Error(`Personal agy fixture contains an unlisted file: ${child}.`);
        seenFiles.add(child);
      } else throw new Error(`Personal agy fixture contains a special file: ${child}.`);
    }
  };
  visit("");
  const missing = [...expectedFiles].filter((relative) => !seenFiles.has(relative));
  if (missing.length) throw new Error(`Personal agy fixture is missing pinned files: ${missing.join(", ")}.`);
}

function readExactFile(file: string, kind: NonNullable<ReturnType<typeof classifyManagedPersonalAgyFixturePath>>): Buffer {
  const limit = kind === "keyring" ? MANAGED_PERSONAL_AGY_LIMITS.keyringBytes : kind === "unlock" ? MANAGED_PERSONAL_AGY_LIMITS.unlockBytes : kind === "read" ? MANAGED_PERSONAL_AGY_LIMITS.readBytes : kind === "marker" ? 256 : MANAGED_PERSONAL_AGY_LIMITS.cliBytes;
  const metadata = lstatSync(file);
  if (!metadata.isFile() || metadata.nlink !== 1) throw new Error(`Personal agy fixture file must be a regular file with one link: ${path.basename(file)}.`);
  if ((kind === "keyring" || kind === "unlock" || kind === "read") && metadata.size === 0) throw new Error(`Personal agy fixture file is empty: ${path.basename(file)}.`);
  if (metadata.size > limit) throw new Error(`Personal agy fixture file exceeds ${limit} bytes: ${path.basename(file)}.`);
  const descriptor = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const current = fstatSync(descriptor);
    if (!current.isFile() || current.dev !== metadata.dev || current.ino !== metadata.ino || current.size !== metadata.size) throw new Error(`Personal agy fixture changed during admission: ${path.basename(file)}.`);
    return readFileSync(descriptor);
  } finally { closeSync(descriptor); }
}

function sensitiveRoots(workspaceRoot: string, runtimeRoot: string, home: string): string[] {
  return [
    home, workspaceRoot, runtimeRoot, process.env.BEADS_DIR, process.env.XDG_CONFIG_HOME, process.env.XDG_DATA_HOME, process.env.DOCKER_CONFIG, process.env.KUBECONFIG,
    path.join(home, ".gemini"), path.join(home, ".local", "share", "keyrings"), path.join(home, ".local", "share", "agent"), path.join(home, ".pi"), path.join(home, ".ssh"),
    path.join(home, ".config"), path.join(home, ".aws"), path.join(home, ".gnupg"), path.join(home, ".docker"), path.join(home, ".kube")
  ].filter((value): value is string => typeof value === "string" && value.length > 0).map(canonicalOrResolved);
}

/** A fixture may sit below an ordinary home subdirectory but never be or contain the home; other roots may not overlap. */
function overlaps(root: string, candidate: string, home: string): boolean {
  if (root === home) return candidate === home || within(candidate, home);
  return candidate === root || within(root, candidate) || within(candidate, root);
}
function within(root: string, value: string): boolean { const relative = path.relative(root, value); return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative); }
function canonicalOrResolved(value: string): string { const resolved = path.resolve(value); try { return realpathSync(resolved); } catch { return resolved; } }
function exactKeys(value: Record<string, unknown>, keys: string[]): boolean { return JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort()); }
function isRecord(value: unknown): value is Record<string, any> { return !!value && typeof value === "object" && !Array.isArray(value); }
function sha256(bytes: Buffer): string { return createHash("sha256").update(bytes).digest("hex"); }

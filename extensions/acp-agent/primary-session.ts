// Private continuity metadata. The opaque CLI tree belongs to agy, never to the Pi transcript.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, copyFileSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { checkAccountName } from "../_shared/agy-accounts.js";
import { inspectManagedPersonalAgyLiveSource, managedPersonalAgyMountpointsBelow } from "../worker/agy-personal.js";
import { assertManagedAgyPrimaryRoute, type WorkerAgySession } from "../_shared/agy-primary-route.js";
import { MANAGED_PERSONAL_AGY_GUEST_UID, MANAGED_PERSONAL_AGY_LIVE_LIMITS } from "../_shared/agy-personal-contract.js";
import { isWorkerId } from "../_shared/worker-id.js";

export type HostEnrollment = { agentDir: string; account: string; identity: string; seal: string; worker?: WorkerAgySession };
export type Mirror = Pick<ExtensionContext["sessionManager"], "getSessionId" | "getBranch" | "getLeafId" | "getHeader" | "getEntries" | "getSessionFile">;

/** Admission is a point in Pi's append-only file, not a leaf that /tree may abandon. */
export function admissionTail(manager: Mirror) {
  return manager.getEntries ? manager.getEntries().at(-1)?.id ?? null : manager.getLeafId?.();
}
export type Selection = { model: string; thought: string | null; systemHash: string; toolsHash: string };
type Sync = { leaf: string; projectionHash: string; syncedAt: number };
type SessionKey = { version: 1; account: string; identity: string; piSessionId: string; updatedAt: number };
type RecordV1 = SessionKey & (
  { status: "initialized"; firstInput: string | null; refusals?: string[] } |
  (Selection & { agySessionId: string; status: "dirty" | "clean"; sync: Sync | null; detachedAt?: number })
);
export type NativeInput = { resumeId?: string; boundary: number; texts: string[] };
const digest = /^[a-f0-9]{64}$/;
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const acpId = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/;
export function hashProjection(value: string | readonly string[]) {
  return createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
}
function ensure(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unsafe or inconsistent agy session storage. Check permissions and session identity.");
}
// Sandbox virtiofs presents ownership to the current caller (including UID 0
// for reviews). Require that exact owner throughout; never assume chown stuck.
function privateStore() {
  const owned = (uid: number) => uid === process.getuid?.();
  function directory(dir: string, create = false) {
    if (create && !lstatSync(dir, { throwIfNoEntry: false })) {
      try { mkdirSync(dir, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    const s = lstatSync(dir);
    ensure(s.isDirectory() && owned(s.uid) && (s.mode & 0o777) === 0o700 && realpathSync(dir) === dir);
    return dir;
  }
  function openPrivate(file: string, flags: number) {
    const fd = openSync(file, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const s = fstatSync(fd);
      ensure(s.isFile() && owned(s.uid) && (s.mode & 0o777) === 0o600 && s.nlink === 1 && s.size <= 8192 && realpathSync(file) === file);
      return fd;
    } catch (e) { closeSync(fd); throw e; }
  }
  function read(file: string): string | undefined {
    if (!lstatSync(file, { throwIfNoEntry: false })) return;
    const fd = openPrivate(file, constants.O_RDONLY);
    try { return readFileSync(fd, "utf8"); } finally { closeSync(fd); }
  }
  function publish(file: string, text: string) {
    ensure(Buffer.byteLength(text) <= 8192);
    const dir = directory(path.dirname(file));
    const temp = path.join(dir, randomUUID());
    const fd = openPrivate(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
    try {
      try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(temp, file);
      const parent = openSync(dir, constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { fsyncSync(parent); } finally { closeSync(parent); }
    } catch (error) { rmSync(temp, { force: true }); throw error; }
  }
  function checkTree(cli: string) {
    const dev = lstatSync(directory(cli)).dev;
    let remaining = 100_000;
    function walk(dir: string, depth: number) {
      ensure(depth <= 48);
      for (const name of readdirSync(dir)) {
        const item = path.join(dir, name), stat = lstatSync(item);
        ensure(--remaining >= 0 && stat.dev === dev && owned(stat.uid) && !(stat.mode & 0o077));
        if (stat.isDirectory()) walk(item, depth + 1);
        else ensure(stat.isFile() && stat.nlink === 1);
      }
    }
    walk(cli, 0);
  }
  return { directory, openPrivate, read, publish, checkTree };
}
function recoveryTarget(worker?: WorkerAgySession) {
  return worker ? "a new worker" : "a separate Pi session";
}
function parse(text: string, identity: string, piSessionId: string, worker?: WorkerAgySession) {
  let value: RecordV1;
  try { value = JSON.parse(text); } catch { throw new Error("Invalid agy session metadata."); }
  ensure(value?.version === 1 && value.identity === identity && value.piSessionId === piSessionId && Number.isSafeInteger(value.updatedAt));
  checkAccountName(value.account);
  if (value.status === "initialized") {
    const keys = Object.keys(value).sort().join();
    ensure(keys === "account,firstInput,identity,piSessionId,status,updatedAt,version" ||
      keys === "account,firstInput,identity,piSessionId,refusals,status,updatedAt,version");
    if (value.refusals !== undefined) ensure(Array.isArray(value.refusals) && value.refusals.every(hash => typeof hash === "string" && digest.test(hash)));
    ensure(value.firstInput === null || (typeof value.firstInput === "string" && identifier.test(value.firstInput)));
    return value;
  }
  ensure(typeof value.agySessionId === "string" && acpId.test(value.agySessionId) &&
    typeof value.model === "string" && (value.thought === null || typeof value.thought === "string") &&
    digest.test(value.systemHash) && digest.test(value.toolsHash));
  if (value.status === "dirty") throw new Error(`Previous agy turn was interrupted before Pi confirmed persistence. Check its effects and start ${recoveryTarget(worker)}; no request was replayed.`);
  ensure(value.status === "clean" && value.sync && identifier.test(value.sync.leaf) && digest.test(value.sync.projectionHash) && Number.isSafeInteger(value.sync.syncedAt));
  // An observed Pi stop doesn't prove the native process flushed its last turn.
  if (!Number.isSafeInteger(value.detachedAt)) throw new Error(`agy did not shut down cleanly. Inspect the previous turn and start ${recoveryTarget(worker)} for recovery; no prompt sent.`);
  return value;
}
function seed({ seal, identity, worker }: HostEnrollment, cli: string) {
  // A worker gets a new disposable guest copy, not the host seal's inode identity.
  if (!worker) ensure(inspectManagedPersonalAgyLiveSource(seal).identitySha256 === identity);
  const temp = mkdtempSync(path.join(path.dirname(cli), ".seed-"));
  try {
    // Do not clone a login's conversations, brain, history, databases, caches or unknown files.
    // The per-launch private keyring is still required. Treat even vendor settings as sensitive.
    const settings = "antigravity-cli/settings.json";
    const src = path.join(seal, settings);
    const stat = lstatSync(src, { throwIfNoEntry: false });
    if (stat) {
      ensure(stat.isFile() && stat.uid === process.getuid?.() && stat.nlink === 1 && !(stat.mode & 0o077) && realpathSync(src) === src);
      const dest = path.join(temp, "settings.json");
      const fd = openSync(src, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const opened = fstatSync(fd);
        ensure(opened.dev === stat.dev && opened.ino === stat.ino && opened.size <= MANAGED_PERSONAL_AGY_LIVE_LIMITS.cliFileBytes);
        copyFileSync(`/proc/self/fd/${fd}`, dest, constants.COPYFILE_EXCL);
      } finally { closeSync(fd); }
      chmodSync(dest, 0o600);
    }
    if (!worker) ensure(inspectManagedPersonalAgyLiveSource(seal).identitySha256 === identity);
    renameSync(temp, cli);
  } catch (error) { rmSync(temp, { recursive: true, force: true }); throw error; }
}
function inputText(content: string | readonly { type: string; text?: string }[]) {
  if (typeof content === "string") return content;
  return content.map(block => {
    if (block.type !== "text" || typeof block.text !== "string") throw new Error("Unsupported agy input. Only text can be continued.");
    return block.text;
  }).join("\n");
}

type Entry = ReturnType<Mirror["getBranch"]>[number];

function bookkeeping(entry: Entry) {
  switch (entry.type) {
    case "custom": case "thinking_level_change": case "usage": case "label": case "session_info": case "model_change": return true;
    case "message": return entry.message.role === "system";
    default: return false;
  }
}

function inputEntry(entry: Entry) {
  return entry.type === "custom_message" || (entry.type === "message" && entry.message.role === "user");
}

/** Empty Pi failure entries are only skippable *inside* the verified local suffix. */
function localFailure(message: { role: string; provider?: string; stopReason?: string; content?: unknown }) {
  return message.role === "assistant" && message.provider === "agy" &&
    (message.stopReason === "error" || message.stopReason === "aborted") &&
    Array.isArray(message.content) && message.content.length === 0;
}

/** Only a pre-dispatch refusal this lease actually observed being appended is exempt
 * from the missing-binding guard. Never store the error text or treat it as input. */
function failureFingerprint(message: AssistantMessage) {
  // Match the provider fields; Pi appends its own duration and thinking metadata before persistence.
  return hashProjection(JSON.stringify([message.api, message.provider, message.model, message.timestamp,
    message.stopReason, message.content, message.errorMessage]));
}

function refusalHash(entry: Entry): string | undefined {
  if (entry.type !== "message" || entry.message.role !== "assistant" || !localFailure(entry.message)) return;
  return hashProjection(JSON.stringify([entry.id, entry.parentId, failureFingerprint(entry.message)]));
}

function witnessedRefusal(record: RecordV1 | undefined, entry: Entry) {
  const hash = refusalHash(entry);
  return hash !== undefined && record?.status === "initialized" && record.refusals?.includes(hash);
}

function checkUnboundBranch(record: RecordV1 | undefined, branch: Entry[], worker?: WorkerAgySession) {
  for (const entry of branch) {
    if (entry.type !== "message" || entry.message.role !== "assistant" || entry.message.provider !== "agy") continue;
    if (witnessedRefusal(record, entry)) continue;
    throw new Error(`An agy transcript without its native binding cannot be resumed. Check prior actions; use ${recoveryTarget(worker)} for recovery.`);
  }
}

/** One lease across account labels and processes; the bwrap monitor also holds the open file description. */
export class HostAgySession {
  private constructor(private readonly storage: ReturnType<typeof privateStore>, private readonly host: HostEnrollment, private readonly mirror: Mirror, readonly piSessionId: string,
    readonly cli: string, readonly lockFd: number, private readonly binding: string, private owner: string | undefined,
    private readonly file: string, private record: RecordV1, private switched: boolean, private firstUse: boolean) {}
  private closed = false;
  private attachedId?: string;
  private pendingRefusal?: { parent: string | null; fingerprint: string };

  static acquire(host: HostEnrollment, mirror: Mirror, switchConfirmed = false) {
    const { agentDir, identity, account, seal, worker } = host;
    const id = mirror.getSessionId();
    const agent = lstatSync(agentDir);
    const storage = privateStore();
    const { directory, openPrivate, read, publish, checkTree } = storage;
    ensure(process.platform === "linux" && agent.isDirectory() && agent.uid === process.getuid?.() && !(agent.mode & 0o002) && realpathSync(agentDir) === agentDir);
    checkAccountName(account);
    ensure(realpathSync(seal) === seal && digest.test(identity) && identifier.test(id));
    // Allow legacy external dedicated sources, never an arbitrary path inside the agent directory.
    if (seal === agentDir || seal.startsWith(agentDir + path.sep)) {
      ensure(path.dirname(seal) === agentDir && /^agy-login\.[A-Za-z0-9]{6}$/.test(path.basename(seal)));
    }
    if (worker) {
      assertManagedAgyPrimaryRoute(worker.route, worker.role);
      const file = mirror.getSessionFile();
      ensure(account === "pi-login" && !switchConfirmed && worker.identity === identity && worker.sessionId === id && isWorkerId(worker.workerId) &&
        path.basename(agentDir) === "guest" && path.basename(path.dirname(agentDir)) === worker.workerId &&
        (agent.mode & 0o777) === 0o700 &&
        process.getuid?.() === (worker.role === "review" ? 0 : MANAGED_PERSONAL_AGY_GUEST_UID) &&
        file && file === worker.sessionFile && path.dirname(file) === path.join(agentDir, "session") && realpathSync(file) === file &&
        path.dirname(seal) !== agentDir && !seal.startsWith(agentDir + path.sep));
      const mirrorStat = lstatSync(file);
      ensure(mirrorStat.isFile() && mirrorStat.nlink === 1 && mirrorStat.uid === agent.uid);
      const existing = lstatSync(path.join(agentDir, "agy-sessions"), { throwIfNoEntry: false });
      if (worker.initial === !!existing) {
        throw new Error("Missing or unexpected worker agy state. Inspect previous actions and start a new worker; no prompt sent.");
      }
    } else ensure(inspectManagedPersonalAgyLiveSource(seal).identitySha256 === identity);
    const initialize = !worker || worker.initial;
    const root = directory(path.join(agentDir, "agy-sessions"), initialize);
    ensure(!managedPersonalAgyMountpointsBelow(readFileSync("/proc/self/mountinfo"), root).length);
    // A different active account in a newly opened window must not silently receive the old transcript.
    const owners = directory(path.join(root, ".owners"), initialize);
    const binding = path.join(owners, `${id}.identity`);
    const fd = openPrivate(path.join(owners, `${id}.lock`), (initialize ? constants.O_CREAT : 0) | constants.O_RDWR);
    try {
      const lock = spawnSync("/usr/bin/flock", ["-n", "3"], { stdio: ["ignore", "ignore", "ignore", fd], timeout: 3000, env: {} });
      if (lock.status !== 0) throw new Error("Cannot lock this agy session. Close its other Pi window or check /usr/bin/flock.");
      const owner = read(binding);
      ensure(owner === undefined || digest.test(owner));
      if (owner && owner !== identity && !switchConfirmed) throw new Error(`This Pi session belongs to another agy enrollment. Switch back to the original account or start ${recoveryTarget(worker)}.`);
      if (owner && owner !== identity) {
        // A confirmed transfer is not authority to ignore an unresolved prior dispatch.
        const old = directory(path.join(directory(path.join(root, owner)), id));
        const previous = read(path.join(old, "session.json"));
        ensure(previous);
        ensure(parse(previous, owner, id).status === "clean");
        directory(path.join(old, "cli"));
      }
      const dir = directory(path.join(directory(path.join(root, identity), initialize), id), initialize);
      const file = path.join(dir, "session.json"), cli = path.join(dir, "cli");
      const text = read(file);
      let record = text === undefined ? undefined : parse(text, identity, id, worker);
      const hasCli = !!lstatSync(cli, { throwIfNoEntry: false });
      if (worker?.initial) ensure(!record && !hasCli && !owner);
      if (worker && !worker.initial && (record?.status !== "clean" || record.account !== account || !hasCli || owner !== identity)) {
        throw new Error("Cannot verify a clean retained worker thread. Check previous actions and start a new worker; no prompt sent.");
      }
      const bound = owner === identity;
      const unmarkedCli = !record && hasCli;
      const lostDispatchRecord = bound && record?.status !== "clean";
      const incompleteBinding = record?.status === "clean" && (!owner || !hasCli);
      if (unmarkedCli || lostDispatchRecord || incompleteBinding) {
        throw new Error(`Missing agy session state. Inspect the previous turn and start ${recoveryTarget(worker)} for recovery; no prompt sent.`);
      }
      if (!owner && !mirror.getHeader()?.parentSession) checkUnboundBranch(record, mirror.getBranch(), worker);
      // This lease has not dispatched. It does NOT vouch for pre-existing or inherited inputs.
      const firstUse = !record;
      if (!record) {
        record = { version: 1, account, identity, piSessionId: id, updatedAt: Date.now(), status: "initialized", firstInput: null };
        publish(file, JSON.stringify(record));
      }
      if (!hasCli) seed(host, cli);
      checkTree(cli);
      return new HostAgySession(storage, host, mirror, id, cli, fd, binding, owner, file, record, switchConfirmed, firstUse);
    } catch (error) { closeSync(fd); throw error; }
  }

  /** Exactly one first input appended after admission may establish a retry boundary.
   * Never promote a fork, legacy transcript, previously initialized unknown lease or old leaf. */
  noteFirstInput(admissionLeaf: string | null | undefined) {
    const worker = this.host.worker;
    if (worker && !worker.initial) {
      // A retained worker may not treat a pre-existing unsynchronized suffix as new input.
      const branch = this.mirror.getBranch();
      const admitted = branch.findIndex(e => e.id === admissionLeaf);
      ensure(this.record.status === "clean" && this.record.sync && admitted >= 0);
      const { leaf } = this.record.sync;
      const prior = branch.slice(0, admitted + 1).filter(e => !bookkeeping(e));
      if (!prior.some(e => e.id === leaf)) {
        throw new Error("Cannot verify the retained worker's synchronized Pi branch. Inspect prior effects and start a new worker; no prompt sent.");
      }
      if (prior.at(-1)?.id !== leaf) {
        throw new Error("Prior-run input or history extends beyond the last synchronized agy mirror. Inspect prior effects and start a new worker; no prompt sent.");
      }
    }
    if (!this.firstUse) return;
    this.firstUse = false;
    if (this.record.status !== "initialized" || this.mirror.getHeader()?.parentSession || admissionLeaf === undefined) return;
    const branch = this.mirror.getBranch();
    const start = admissionLeaf === null ? -1 : branch.findIndex(entry => entry.id === admissionLeaf);
    if (admissionLeaf !== null && start < 0) return;
    const inputs = branch.filter(entry => !bookkeeping(entry));
    const only = inputs[0];
    if (inputs.length !== 1 || !only || !inputEntry(only) || branch.indexOf(only) <= start) return;
    ensure(identifier.test(only.id));
    this.write({ ...this.record, firstInput: only.id });
  }

  expectRefusal(message: AssistantMessage) {
    if (this.record.status === "initialized" && localFailure(message)) {
      this.pendingRefusal = { parent: this.leaf, fingerprint: failureFingerprint(message) };
    }
  }

  recordRefusal(id: string) {
    const pending = this.pendingRefusal;
    this.pendingRefusal = undefined;
    if (!pending || this.record.status !== "initialized") return;
    const entry = this.mirror.getBranch().find(e => e.id === id);
    if (entry?.type !== "message" || entry.message.role !== "assistant" || entry.parentId !== pending.parent) return;
    const hash = refusalHash(entry);
    if (!hash || failureFingerprint(entry.message) !== pending.fingerprint) return;
    this.verify();
    // The existing metadata limit bounds these receipts. On failure we have no evidence
    // to excuse this entry at restart, and must stop rather than broaden the exemption.
    this.write({ ...this.record, refusals: [...(this.record.refusals ?? []), hash] });
  }

  authorizeMount(seal: string | undefined, keyring: string | undefined) {
    ensure(!this.closed && seal === this.host.seal && keyring === path.join(seal, "keyring"));
    ensure(this.mirror.getSessionId() === this.piSessionId);
    this.storage.checkTree(this.cli);
    return this.cli;
  }

  get leaf() { return this.mirror.getLeafId(); }
  get isWorker() { return !!this.host.worker; }
  get recovery() { return recoveryTarget(this.host.worker); }
  get needsDetach() { return this.attachedId !== undefined && this.record.status !== "dirty"; }

  verify() {
    ensure(!this.closed && this.storage.read(this.binding) === this.owner && this.storage.read(this.file) === JSON.stringify(this.record));
    this.storage.directory(this.cli);
    if (this.record.status === "dirty") throw new Error("Unresolved agy turn; inspect its effects before recovery.");
  }

  /** Only a clean boundary (or our positive never-dispatched marker) establishes an unsent suffix.
   * Compare BOTH the sync prefix hash and every remaining model-visible user/custom input. */
  match(selection: Selection, projected: readonly Message[], prints: readonly string[]): NativeInput | undefined {
    this.verify();
    const record = this.record;
    if (this.host.worker && this.host.worker.route !== `agy/${selection.model}:${selection.thought ?? "off"}`) {
      throw new Error("Managed agy model or thinking level changed. No prompt sent.");
    }
    const branch = this.mirror.getBranch();
    // The user may have changed branches since acquire(), including before a retry.
    if (!this.owner && !this.mirror.getHeader()?.parentSession) checkUnboundBranch(record, branch, this.host.worker);
    if (this.switched || record.account !== this.host.account) return;
    let start: number;
    if (record.status === "initialized") {
      const first = branch.findIndex(entry => !bookkeeping(entry));
      const input = branch[first];
      if (this.mirror.getHeader()?.parentSession || !input || input.id !== record.firstInput || !inputEntry(input)) return;
      start = first;
    } else if (record.status === "clean") {
      if (this.host.worker && record.thought !== selection.thought) return;
      if (record.model !== selection.model || record.systemHash !== selection.systemHash || record.toolsHash !== selection.toolsHash) return;
      const index = branch.findIndex(entry => entry.id === record.sync?.leaf);
      const leaf = branch[index];
      if (leaf?.type !== "message" || leaf.message.role !== "assistant" || leaf.message.provider !== "agy" || leaf.message.model !== selection.model) return;
      start = index + 1;
    } else return;
    const texts: string[] = [];
    for (const entry of branch.slice(start)) {
      if (bookkeeping(entry)) continue;
      switch (entry.type) {
        case "custom_message": texts.push(inputText(entry.content)); break;
        case "message": {
          const msg = entry.message;
          if (localFailure(msg)) {
            if (record.status === "initialized" && !witnessedRefusal(record, entry)) {
              throw new Error("Cannot prove this agy failure was local. Inspect prior effects before continuing.");
            }
            break;
          }
          if (msg.role !== "user") return;
          texts.push(inputText(msg.content));
          break;
        }
        default: return; // edits, branch summaries, compactions etc. require explicit handoff
      }
    }
    const boundary = projected.length - texts.length;
    if (!texts.length || boundary < 0) return;
    if (record.status === "initialized" && boundary !== 0) return;
    if (record.status === "clean" && record.sync?.projectionHash !== hashProjection(prints.slice(0, boundary))) return;
    for (const [i, text] of texts.entries()) {
      const observed = projected[boundary + i];
      if (observed?.role !== "user" || inputText(observed.content) !== text) return;
    }
    return { boundary, texts, resumeId: record.status === "clean" ? record.agySessionId : undefined };
  }

  /** Even with consent, the live block must be new input, not the tip of inherited history. */
  checkHandoffInput(admissionLeaf: string | null | undefined, text: string) {
    if (this.host.worker && (this.record.status !== "initialized" || !this.host.worker.initial)) {
      throw new Error("Cannot prove native worker continuity. Check branch, instructions and tools and start a new worker; no prompt sent.");
    }
    if (this.record.status !== "initialized") return;
    const branch = this.mirror.getBranch();
    const last = branch.filter(entry => !bookkeeping(entry)).at(-1);
    // A different branch may omit the admission entry. Only a tip appended to this
    // session file *since admission* can be the live question; selecting old text isn't enough.
    const entries = this.mirror.getEntries?.() ?? branch;
    const entered = admissionLeaf === null ? -1 : entries.findIndex(entry => entry.id === admissionLeaf);
    const knownBoundary = admissionLeaf === null || entered >= 0;
    if (knownBoundary && last && entries.findIndex(entry => entry.id === last.id) > entered) {
      if (last.type === "custom_message" && inputText(last.content) === text) return;
      if (last.type === "message" && last.message.role === "user" && inputText(last.message.content) === text) return;
    }
    throw new Error("Cannot prove agy continuity. Enter a new user message on an explicit branch; no prompt sent.");
  }

  get switchConfirmed() { return this.switched; }

  /** Reopening is not known to be read-only. Revoke the previous orderly exit before launching. */
  opening(resumeId?: string) {
    this.verify();
    ensure(!this.attachedId);
    if (this.record.status === "initialized") {
      ensure(!resumeId);
      return; // no previous native thread or detach evidence
    }
    if (this.record.status !== "clean" || this.record.detachedAt === undefined) {
      throw new Error(`The previous agy attachment did not shut down cleanly. Inspect its effects; use ${this.recovery} for recovery. No prompt sent.`);
    }
    if (resumeId) ensure(this.record.agySessionId === resumeId);
    const { detachedAt: _, ...attached } = this.record;
    this.write(attached);
  }

  attached(id: string) {
    this.attachedId = id;
  }

  begin(agySessionId: string, selection: Selection) {
    ensure(!this.closed && this.mirror.getSessionId() === this.piSessionId && typeof agySessionId === "string" && acpId.test(agySessionId));
    ensure(this.record.status !== "dirty" && (!this.attachedId || this.attachedId === agySessionId));
    ensure(this.storage.read(this.binding) === this.owner);
    if (this.owner !== this.host.identity) {
      this.storage.publish(this.binding, this.host.identity);
      this.owner = this.host.identity;
    }
    this.write({ version: 1, identity: this.host.identity, account: this.host.account, piSessionId: this.piSessionId,
      agySessionId, ...selection, status: "dirty", updatedAt: Date.now(), sync: this.record.status === "clean" ? this.record.sync : null });
    this.switched = false;
  }

  complete(leaf: string, projection: readonly string[]) {
    ensure(!this.closed && this.record?.status === "dirty" && typeof leaf === "string" && identifier.test(leaf) && this.mirror.getSessionId() === this.piSessionId);
    ensure(this.storage.read(this.binding) === this.host.identity);
    const now = Date.now();
    this.write({ ...this.record, status: "clean", updatedAt: now, sync: { leaf, projectionHash: hashProjection(projection), syncedAt: now } });
  }

  /** Only after ACP close and observed zero process exit. Not a vendor durability guarantee. */
  detached(id: string) {
    ensure(!this.closed && (!this.attachedId || this.attachedId === id));
    if (this.record.status === "clean") {
      ensure(this.record.detachedAt === undefined && this.storage.read(this.binding) === this.owner);
      this.write({ ...this.record, detachedAt: Date.now() });
    }
    this.attachedId = undefined;
  }

  private write(next: RecordV1) {
    ensure(this.storage.read(this.file) === JSON.stringify(this.record));
    this.storage.publish(this.file, JSON.stringify(next));
    this.record = next;
  }

  close() {
    if (!this.closed) { this.closed = true; closeSync(this.lockFd); }
  }
}

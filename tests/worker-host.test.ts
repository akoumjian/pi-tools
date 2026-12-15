import assert from "node:assert/strict";
import { chmod, chown, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveWorkerSandboxPlatform } from "../extensions/_shared/worker-platform.js";
import { buildWorkerRpcArgs, resolveWorkerBeadsRouteAsync, type WorkerHostConfig } from "../extensions/worker/runner.js";
import { assertWorkerSandboxReference, createWorkerSandboxAsync, MAX_WORKER_SANDBOX_RESOURCES, planWorkerSandbox, resolveWorkerSandboxResources, settleWorkerSandboxAsync, WORKER_SANDBOX_CPU_LIMIT, WORKER_SANDBOX_MEMORY_LIMIT, type WorkerSandboxRelease } from "../extensions/worker/sandbox.js";
import { createReviewWorkspaceOverlayAsync, planReviewWorkspaceOverlay } from "../extensions/worker/review-workspace.js";
import { assertEmbeddedRuntimeProvenance, expectedEmbeddedRuntimeProvenance } from "../extensions/worker/sandbox.js";
import { workerRuntimeProvenance } from "../extensions/worker/runner.js";
import { MANAGED_PERSONAL_AGY_ADAPTER_PATH } from "../extensions/_shared/agy-personal-contract.js";
import { packagingEmbeddedRuntime, packagingReleaseCapability } from "./fixtures/agy-personal-fixture.js";

const revisions = { pi: "1".repeat(40), profile: "2".repeat(40), piTools: "3".repeat(40), piDocparser: "4".repeat(40) };
const extensionPaths = ["/opt/profile/extensions", "/opt/pi-tools/extensions/worker/runtime.ts"];
const recordedUpdateTrailer=`
╭──────────────────────────────────────────────────────────────────────────────────╮
│ Docker Sandboxes Update Available                                                │
├──────────────────────────────────────────────────────────────────────────────────┤
│ v0.49.1  →  v0.49.2                                                              │
├──────────────────────────────────────────────────────────────────────────────────┤
│ Release notes  https://github.com/docker/sbx-releases/releases/tag/v0.49.2       │
├──────────────────────────────────────────────────────────────────────────────────┤
│ To upgrade     brew upgrade docker/tap/sbx                                       │
╰──────────────────────────────────────────────────────────────────────────────────╯

`;
const runtimeJson = JSON.stringify({ protocolVersion: 1, stagedLockSha256: "e".repeat(64), piRevision: revisions.pi, profileRevision: revisions.profile, piToolsRevision: revisions.piTools, piDocparserRevision: revisions.piDocparser, resourceManifestSha256: "c".repeat(64), extensionPaths });
const release: WorkerSandboxRelease = { schemaVersion: 2, protocolVersion: 1, releaseOrdinal: 1, status: "approved", kit: { reference: "/immutable/pi-kit", sha256: "a".repeat(64) }, image: { reference: `pi-managed-worker:sha256-${"b".repeat(64)}`, digest: "b".repeat(64), archive: { reference: "/immutable/worker.tar", sha256: "f".repeat(64) } }, sandbox: { version: "v0.49.1", buildCommit: "c5b19951af121b439800029695f88bf1139a0b0b" }, revisions, guest: { stagedLockSha256: "e".repeat(64), piCli: "/usr/local/bin/pi", rpcLauncher: "/opt/pi-worker/launch.mjs", codingAgentDir: "/run/pi-worker/agent", resourceManifestSha256: "c".repeat(64), runtimeProvenanceSha256: createHash("sha256").update(runtimeJson).digest("hex"), extensionPaths, searxngUrl: "http://host.docker.internal:18888" } };

async function temp(run: (root: string) => Promise<void>) { const root = await mkdtemp(path.join(tmpdir(), "pi-worker-sbx-")); try { await run(root); } finally { await rm(root, { recursive: true, force: true }); } }
async function withBeadsDir<T>(directory: string, run: () => Promise<T>): Promise<T> { const before = process.env.BEADS_DIR; process.env.BEADS_DIR = directory; try { return await run(); } finally { if (before === undefined) delete process.env.BEADS_DIR; else process.env.BEADS_DIR = before; } }
function processExists(pid: number): boolean { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; } }
async function waitForProcessesGone(pids: number[], timeoutMs = 1_000): Promise<void> { const deadline = Date.now() + timeoutMs; while (pids.some(processExists) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10)); }
async function releaseWithExactKit(root: string): Promise<WorkerSandboxRelease> { const directory=path.join(root,"kit"),spec=`name: pi-worker\nservices:\n  image: ${release.image.reference}\n`;await mkdir(directory);await writeFile(path.join(directory,"spec.yaml"),spec);const hash=createHash("sha256").update("spec.yaml").update("\0").update(spec).update("\0").digest("hex");const archive=path.join(root,"image.tar");await writeFile(archive,"local image");await chmod(archive,0o400);return{...release,image:{...release.image,archive:{reference:archive,sha256:createHash("sha256").update("local image").digest("hex")}},kit:{reference:await realpath(directory),sha256:hash}}; }
async function withPlatform<T>(value: NodeJS.Platform, run: () => Promise<T>): Promise<T> { const descriptor = Object.getOwnPropertyDescriptor(process, "platform"); if (!descriptor) throw new Error("process.platform descriptor is unavailable"); Object.defineProperty(process, "platform", { ...descriptor, value }); try { return await run(); } finally { Object.defineProperty(process, "platform", descriptor); } }

test("bounded asynchronous Beads route resolution validates exact central identity", async () => temp(async (root) => {
  const beads = path.join(root, "beads"), database = path.join(beads, ".beads", "embeddeddolt"), fake = path.join(root, "bd"); await mkdir(beads);
  await writeFile(fake, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ prefix: "personal", path: "__BEADS__", database_path: "__DATABASE__" })}' | sed 's#__BEADS__#${beads}#;s#__DATABASE__#${database}#'\n`); await chmod(fake, 0o755);
  await withBeadsDir(beads, async () => assert.deepEqual(await resolveWorkerBeadsRouteAsync(fake, root), { prefix: "personal", path: beads, databasePath: database }));
  await writeFile(fake, "#!/bin/sh\nprintf '%s\\n' '{}'"); await assert.rejects(withBeadsDir(beads, () => resolveWorkerBeadsRouteAsync(fake, root)), /central personal Beads route/);
  await writeFile(fake, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ prefix: "personal", path: path.join(root, "other"), database_path: database })}'`); await assert.rejects(withBeadsDir(beads, () => resolveWorkerBeadsRouteAsync(fake, root)), /ambient BEADS_DIR/);
}));

test("Beads route suppresses only its exact child event flusher in supervised and direct paths", async () => temp(async (root) => {
  const beads = path.join(root, "beads"); await mkdir(beads);
  const route = JSON.stringify({ prefix: "personal", path: beads, database_path: path.join(beads, ".beads", "embeddeddolt") });
  const before = process.env.BD_DISABLE_EVENT_FLUSH; process.env.BD_DISABLE_EVENT_FLUSH = "parent-sentinel"; const helperPidFiles: string[] = [];
  const run = async (name: string, direct: boolean): Promise<void> => {
    const fake = path.join(root, `bd-${name}`), observedFile = path.join(root, `observed-${name}`), helperPidFile = path.join(root, `helper-${name}`); helperPidFiles.push(helperPidFile);
    await writeFile(fake, `#!/bin/sh\nprintf '%s' "$BD_DISABLE_EVENT_FLUSH" > ${JSON.stringify(observedFile)}\nif [ "$BD_DISABLE_EVENT_FLUSH" != 1 ]; then\n  ( trap '' TERM; exec >/dev/null 2>&1; sleep 5 ) &\n  printf '%s' "$!" > ${JSON.stringify(helperPidFile)}\nfi\nprintf '%s\\n' '${route}'\n`); await chmod(fake, 0o755);
    const resolve = () => withBeadsDir(beads, () => resolveWorkerBeadsRouteAsync(fake, root, { timeoutMs: 5_000, killGraceMs: 30 }));
    const resolved = direct ? await withPlatform("win32", resolve) : await resolve();
    assert.deepEqual(resolved, { prefix: "personal", path: beads, databasePath: path.join(beads, ".beads", "embeddeddolt") }); assert.equal(await readFile(observedFile, "utf8"), "1"); assert.equal(existsSync(helperPidFile), false, `${name} must suppress the detached event flusher`);
  };
  try {
    await run("supervised", false); await run("direct", true);
    assert.equal(process.env.BD_DISABLE_EVENT_FLUSH, "parent-sentinel");
    assert.equal(execFileSync(process.execPath, ["-e", "process.stdout.write(process.env.BD_DISABLE_EVENT_FLUSH || '')"], { encoding: "utf8" }), "parent-sentinel", "unrelated subprocesses must retain the parent environment");
  } finally {
    if (before === undefined) delete process.env.BD_DISABLE_EVENT_FLUSH; else process.env.BD_DISABLE_EVENT_FLUSH = before;
    for (const pidFile of helperPidFiles) if (existsSync(pidFile)) { const pid = Number(await readFile(pidFile, "utf8")); try { process.kill(pid, "SIGKILL"); } catch {} await waitForProcessesGone([pid]); }
  }
}));

test("Beads route timeout still terminates descendants after the group leader exits first", async () => temp(async (root) => {
  const beads = path.join(root, "beads"), fake = path.join(root, "bd"), pidFile = path.join(root, "pid"); await mkdir(beads);
  const route = JSON.stringify({ prefix: "personal", path: beads, database_path: path.join(beads, ".beads", "embeddeddolt") });
  await writeFile(fake, `#!/bin/sh\nsleep 5 &\nchild=$!\nprintf '%s %s' "$$" "$child" > ${JSON.stringify(pidFile)}\nprintf '%s\\n' '${route}'\nexit 0\n`); await chmod(fake, 0o755);
  const startedAt = Date.now(); await assert.rejects(withBeadsDir(beads, () => resolveWorkerBeadsRouteAsync(fake, root, { timeoutMs: 200, killGraceMs: 30 })), /timed out after 200ms/);
  const pids = (await readFile(pidFile, "utf8")).trim().split(/\s+/).map(Number); await waitForProcessesGone(pids);
  assert.equal(pids.every((pid) => !processExists(pid)), true, "leader-exit-first process group must be gone before rejection"); assert.ok(Date.now() - startedAt < 1_000, "leader-exit-first cleanup must remain bounded");
}));

test("Beads route timeout escalates after TERM exits the leader but a same-group child resists", async () => temp(async (root) => {
  const beads = path.join(root, "beads"), fake = path.join(root, "bd"), pidFile = path.join(root, "pid"); await mkdir(beads);
  await writeFile(fake, `#!/bin/sh\n( trap '' TERM; while :; do sleep 1; done ) &\nchild=$!\nprintf '%s %s' "$$" "$child" > ${JSON.stringify(pidFile)}\nwhile :; do sleep 1; done\n`); await chmod(fake, 0o755);
  const startedAt = Date.now(); await assert.rejects(withBeadsDir(beads, () => resolveWorkerBeadsRouteAsync(fake, root, { timeoutMs: 200, killGraceMs: 30 })), /timed out after 200ms/);
  const pids = (await readFile(pidFile, "utf8")).trim().split(/\s+/).map(Number); await waitForProcessesGone(pids);
  assert.equal(pids.every((pid) => !processExists(pid)), true, "TERM-resistant same-group child must be SIGKILLed before rejection"); assert.ok(Date.now() - startedAt < 1_000, "TERM escalation must remain bounded");
}));

test("Beads route timeout does not leave a resistant same-group child after it closes inherited pipes", async () => temp(async (root) => {
  const beads = path.join(root, "beads"), fake = path.join(root, "bd"), pidFile = path.join(root, "pid"); await mkdir(beads);
  await writeFile(fake, `#!/bin/sh\n( trap '' TERM; exec >/dev/null 2>&1; while :; do sleep 1; done ) &\nchild=$!\nprintf '%s %s' "$$" "$child" > ${JSON.stringify(pidFile)}\nwhile :; do sleep 1; done\n`); await chmod(fake, 0o755);
  const startedAt = Date.now(); await assert.rejects(withBeadsDir(beads, () => resolveWorkerBeadsRouteAsync(fake, root, { timeoutMs: 200, killGraceMs: 30 })), /timed out after 200ms/);
  const pids = (await readFile(pidFile, "utf8")).trim().split(/\s+/).map(Number); await waitForProcessesGone(pids);
  assert.equal(pids.every((pid) => !processExists(pid)), true, "closed-pipe descendant must not escape process-group cleanup"); assert.ok(Date.now() - startedAt < 1_000);
}));

test("Beads route cancellation is bounded when TERM exits the leader before its resistant child", async () => temp(async (root) => {
  const beads = path.join(root, "beads"), fake = path.join(root, "bd"), pidFile = path.join(root, "pid"); await mkdir(beads);
  await writeFile(fake, `#!/bin/sh\n( trap '' TERM; while :; do sleep 1; done ) &\nchild=$!\nprintf '%s %s' "$$" "$child" > ${JSON.stringify(pidFile)}\nwhile :; do sleep 1; done\n`); await chmod(fake, 0o755);
  const controller = new AbortController(); const resolving = withBeadsDir(beads, () => resolveWorkerBeadsRouteAsync(fake, root, { signal: controller.signal, timeoutMs: 5_000, killGraceMs: 30 }));
  for (let attempt = 0; attempt < 100 && !existsSync(pidFile); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(existsSync(pidFile), true); const abortedAt = Date.now(); controller.abort(); await assert.rejects(resolving, /cancelled/);
  const pids = (await readFile(pidFile, "utf8")).trim().split(/\s+/).map(Number); await waitForProcessesGone(pids);
  assert.equal(pids.every((pid) => !processExists(pid)), true, "cancelled route process group must be gone before rejection"); assert.ok(Date.now() - abortedAt < 1_000, "abort cleanup must remain bounded");
}));

test("Beads route hard settlement closes leaked pipes without signalling an escaped group", { skip: process.platform !== "linux" }, async () => temp(async (root) => {
  const beads = path.join(root, "beads"), fake = path.join(root, "bd"), pidFile = path.join(root, "pid"), escapedPidFile = path.join(root, "escaped-pid"); await mkdir(beads);
  await writeFile(fake, `#!/bin/sh\nsetsid sh -c 'trap "" TERM; printf "%s" "$$" > "$1"; sleep 5' sh ${JSON.stringify(escapedPidFile)} &\nescaped=$!\nprintf '%s %s' "$$" "$escaped" > ${JSON.stringify(pidFile)}\nwhile :; do sleep 1; done\n`); await chmod(fake, 0o755);
  let escapedPid = 0;
  try {
    const startedAt = Date.now(); await assert.rejects(withBeadsDir(beads, () => resolveWorkerBeadsRouteAsync(fake, root, { timeoutMs: 200, killGraceMs: 30 })), /cleanup could not be confirmed/);
    const pids = (await readFile(pidFile, "utf8")).trim().split(/\s+/).map(Number); escapedPid = Number((await readFile(escapedPidFile, "utf8")).trim()); await waitForProcessesGone([pids[0]!]);
    assert.equal(processExists(pids[0]!), false, "direct route child must be reaped before hard settlement"); assert.ok(Date.now() - startedAt < 1_000, "leaked output pipes must not defeat the cleanup deadline");
  } finally {
    if (escapedPid > 0) { try { process.kill(-escapedPid, "SIGKILL"); } catch {} try { process.kill(escapedPid, "SIGKILL"); } catch {} await waitForProcessesGone([escapedPid]); assert.equal(processExists(escapedPid), false, "escaped fixture leader must be cleaned by the test"); }
  }
}));

test("route supervision never carries a stale numeric PGID after the inner leader exits", { skip: process.platform !== "linux" }, async () => temp(async (root) => {
  const beads = path.join(root, "beads"), fake = path.join(root, "bd"), pidFile = path.join(root, "pid"), escapedPidFile = path.join(root, "escaped-pid"); await mkdir(beads);
  const route = JSON.stringify({ prefix: "personal", path: beads, database_path: path.join(beads, ".beads", "embeddeddolt") });
  await writeFile(fake, `#!/bin/sh\nsetsid sh -c 'trap "" TERM; printf "%s" "$$" > "$1"; sleep 5' sh ${JSON.stringify(escapedPidFile)} &\nescaped=$!\nprintf '%s %s' "$$" "$escaped" > ${JSON.stringify(pidFile)}\nprintf '%s\\n' '${route}'\nexit 0\n`); await chmod(fake, 0o755);
  const originalKill = process.kill; const parentGroupSignals: Array<{ pid: number; signal: NodeJS.Signals | number | undefined }> = []; let escapedPid = 0;
  (process as any).kill = ((pid: number, signal?: NodeJS.Signals | number) => { if (pid < 0 && signal !== 0) parentGroupSignals.push({ pid, signal }); return originalKill(pid, signal as NodeJS.Signals | number); });
  try {
    await assert.rejects(withBeadsDir(beads, () => resolveWorkerBeadsRouteAsync(fake, root, { timeoutMs: 200, killGraceMs: 30 })), /cleanup could not be confirmed/);
  } finally { (process as any).kill = originalKill; }
  try {
    const pids = (await readFile(pidFile, "utf8")).trim().split(/\s+/).map(Number); escapedPid = Number((await readFile(escapedPidFile, "utf8")).trim()); await waitForProcessesGone([pids[0]!]);
    assert.deepEqual(parentGroupSignals, [], "the parent must signal only through the live in-group supervisor, never a retained numeric PGID"); assert.equal(processExists(pids[0]!), false); assert.equal(processExists(escapedPid), true, "an unattributable escaped fixture remains for explicit test cleanup");
  } finally {
    if (escapedPid > 0) { try { originalKill(-escapedPid, "SIGKILL"); } catch {} try { originalKill(escapedPid, "SIGKILL"); } catch {} await waitForProcessesGone([escapedPid]); assert.equal(processExists(escapedPid), false); }
  }
}));

test("Sandbox planning freezes exact runtime provenance and deterministic mounts", async () => temp(async (root) => {
  const workerRoot = path.join(root, "worker"); const codeRoot = path.join(root, "Code"); const input = path.join(root, "input.txt"); await mkdir(workerRoot); await mkdir(codeRoot); await writeFile(input, "evidence\n");
  const planned = planWorkerSandbox({ workerId: "worker_20260101000000_aaaaaaaa", runId: "run_20260101000000_bbbbbbbb", creationNonce: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", workerRoot, codeRoot, mounts: [{ source: input, readOnly: true }, { source: input, readOnly: true }], release });
  const workspace = statSync(workerRoot);
  assert.equal(planned.kind, "docker-sandbox"); assert.deepEqual([planned.requestedCpu, planned.requestedMemoryGiB], [1, 4]); assert.equal(planned.imageDigest, "b".repeat(64)); assert.equal(planned.kitSha256, "a".repeat(64)); assert.deepEqual(planned.mounts, [{ source: await realpath(input), readOnly: true }]); assert.deepEqual([planned.workspaceDevice, planned.workspaceInode, planned.workspaceOwnerUid, planned.workspaceOwnerGid], [Number(workspace.dev), Number(workspace.ino), Number(workspace.uid), Number(workspace.gid)]); assert.equal(planned.extensionPaths.length, 2); assert.ok(planned.sandboxName.endsWith(`-${planned.creationNonce}`)); assert.equal(planned.sandboxName.length, 60);
}));



test("review OverlayFS uses exact privileged sbx exec, private upper/work, and no host copy fallback", async () => temp(async (root) => {
  const subject = path.join(root, "subject"), reviewer = path.join(root, "reviewer"), codeRoot = path.join(root, "Code"); await mkdir(path.join(subject, "deep"), { recursive: true }); await mkdir(reviewer); await mkdir(codeRoot); await writeFile(path.join(subject, "source.txt"), "authoritative\n"); await writeFile(path.join(subject, "deep", "untouched.txt"), "untouched\n");
  const workerId = "worker_20260101000000_aaaaaaaa", runId = "run_20260101000000_bbbbbbbb"; const overlay = planReviewWorkspaceOverlay({ workerId, runId, subjectWorkspace: subject });
  const planned = planWorkerSandbox({ workerId, runId, creationNonce: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", workerRoot: reviewer, codeRoot, mounts: [], reviewSubjectWorkspace: subject, release });
  assert.equal(planned.workingDirectory, "/review/subject"); assert.deepEqual(planned.mounts, [{ source: await realpath(subject), readOnly: true }]); assert.deepEqual(planned.reviewOverlay, overlay); assert.equal(existsSync(path.join(reviewer, "subject")), false, "planning must not recursively copy the subject");
  const calls: string[][] = []; const created = await createReviewWorkspaceOverlayAsync("/sbx", planned.sandboxName, overlay, async (args) => { calls.push(args); if (args.includes("--privileged")) return { stdout: `PI_REVIEW_OVERLAY_V1\nlower=${overlay.lowerDirectory}\nscratch=${overlay.scratchDirectory}\nupper=${overlay.upperDirectory}\nwork=${overlay.workDirectory}\nmerged=${overlay.mergedDirectory}\n`, stderr: "" }; return { stdout: "PI_REVIEW_OVERLAY_WRITABLE_V1\n", stderr: "" }; });
  assert.match(created.setupEvidenceSha256 ?? "", /^[a-f0-9]{64}$/); assert.deepEqual(calls[0]!.slice(0, 5), ["exec", "--user", "root", "--privileged", planned.sandboxName]); assert.deepEqual(calls[0]!.slice(5, 12), ["/usr/bin/env", "-u", "BASH_ENV", "-u", "ENV", "PATH=/usr/sbin:/usr/bin:/sbin:/bin", "/bin/sh"]); assert.ok(calls[0]!.some((argument) => argument.includes("mount -t overlay overlay"))); const privilegedScript=calls[0]!.find((argument)=>argument.includes("mount -t overlay overlay"))!; assert.match(privilegedScript,/PATH=\/usr\/sbin:\/usr\/bin:\/sbin:\/bin/); assert.match(privilegedScript,/unset BASH_ENV ENV/); assert.match(privilegedScript, /mount -t tmpfs -o size=50%,mode=0700,nosuid,nodev tmpfs "\$scratch"/); assert.ok(privilegedScript.indexOf("mount -t tmpfs") < privilegedScript.indexOf("mount -t overlay")); assert.deepEqual(calls[1]!.slice(0, 6), ["exec", "--user", "root", "--workdir", "/review/subject", planned.sandboxName]);
  assert.equal(await readFile(path.join(subject, "source.txt"), "utf8"), "authoritative\n"); assert.equal(await readFile(path.join(subject, "deep", "untouched.txt"), "utf8"), "untouched\n");
  await assert.rejects(createReviewWorkspaceOverlayAsync("/sbx", planned.sandboxName, overlay, async () => { throw new Error("mount denied"); }), /mount denied/);
  let deniedCalls = 0;
  await assert.rejects(createReviewWorkspaceOverlayAsync("/sbx", planned.sandboxName, overlay, async () => { deniedCalls += 1; throw new Error("private tmpfs denied"); }), /private tmpfs denied/);
  assert.equal(deniedCalls, 1, "private storage failure must not retry or launch a fallback");
  await assert.rejects(createReviewWorkspaceOverlayAsync("/sbx", planned.sandboxName, { ...overlay, lowerDirectory: `${overlay.lowerDirectory},unsafe` }, async () => { throw new Error("must not execute"); }), /unsafe review OverlayFS lower layer/);
  const replaced = path.join(root, "subject-replaced"); await import("node:fs/promises").then(({ rename }) => rename(subject, replaced)); await mkdir(subject);
  await assert.rejects(createReviewWorkspaceOverlayAsync("/sbx", planned.sandboxName, overlay, async () => { throw new Error("must not execute"); }), /lower layer identity changed/);
}));

test("exact Sandbox references reject writable extension paths, duplicate extensions, and credential-bearing service URLs", async () => temp(async (root) => {
  const workerRoot = path.join(root, "worker"); const codeRoot = path.join(root, "Code"); await mkdir(workerRoot); await mkdir(codeRoot);
  const planned = planWorkerSandbox({ workerId: "worker_20260101000000_aaaaaaaa", runId: "run_20260101000000_bbbbbbbb", creationNonce: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", workerRoot, codeRoot, mounts: [], release });
  assert.throws(() => assertWorkerSandboxReference({ ...planned, extensionPaths: ["/worker/extensions/runtime.ts"] }), /Invalid exact/);
  assert.throws(() => assertWorkerSandboxReference({ ...planned, extensionPaths: [planned.extensionPaths[0]!, planned.extensionPaths[0]!] }), /Invalid exact/);
  assert.throws(() => assertWorkerSandboxReference({ ...planned, searxngUrl: "https://secret@example.invalid" }), /Invalid exact/);
  assert.throws(() => assertWorkerSandboxReference({ ...planned, codingAgentDir: "/tmp/pi-worker/agent" }), /runtime paths/);
  assert.throws(() => assertWorkerSandboxReference({ ...planned, workspaceOwnerUid: -1 }), /workspace ownership/);
  assert.throws(() => assertWorkerSandboxReference({ ...planned, requestedCpu: 9 }), /resources/);
  assert.throws(() => { const partial: any = { ...planned }; delete partial.requestedMemoryGiB; assertWorkerSandboxReference(partial); }, /partial/);
  assert.throws(() => { const partial: any = { ...planned }; delete partial.workspaceOwnerGid; assertWorkerSandboxReference(partial); }, /workspace ownership/);
  const legacy: any = { ...planned }; delete legacy.workspaceDevice; delete legacy.workspaceInode; delete legacy.workspaceOwnerUid; delete legacy.workspaceOwnerGid; assert.doesNotThrow(() => assertWorkerSandboxReference(legacy));
  assert.throws(() => assertWorkerSandboxReference({ ...planned, sandboxName: planned.sandboxName.slice(0, -1) }), /nonce|exact/i);
  assert.throws(() => assertWorkerSandboxReference({ ...planned, inspectEvidenceSha256: "not-a-digest" }), /inspect evidence/);
}));

test("worker Sandbox resources are exact bounded integers", () => {
  assert.deepEqual(resolveWorkerSandboxResources(), { cpus: 1, memoryGiB: 4 });
  assert.deepEqual(resolveWorkerSandboxResources({ cpus: 8, memoryGiB: 16 }), { cpus: 8, memoryGiB: 16 });
  assert.deepEqual(resolveWorkerSandboxResources({ cpus: 8 }), { cpus: 8, memoryGiB: 4 });
  assert.deepEqual(resolveWorkerSandboxResources({ memoryGiB: 16 }), { cpus: 1, memoryGiB: 16 });
  for (const value of [{ cpus: 0, memoryGiB: 4 }, { cpus: 9, memoryGiB: 4 }, { cpus: 1, memoryGiB: 17 }, { cpus: 1.5, memoryGiB: 4 }]) assert.throws(() => resolveWorkerSandboxResources(value as any), /integer cpus/);
  for (const value of [{}, { cpus: 1, memoryGiB: 4, extra: true }]) assert.throws(() => resolveWorkerSandboxResources(value as any), /allow only/);
});

test("Sandbox create and terminal removal use one exact name and verify absence", async () => temp(async (root) => {
  const workerRoot = path.join(root, "worker"); const codeRoot = path.join(root, "Code"); await mkdir(workerRoot); await mkdir(codeRoot); const log = path.join(root, "sbx.log"); const state = path.join(root, "state");
  const fake = path.join(root, "sbx"); await writeFile(fake, `#!/bin/sh
printf '%s\n' "$*" >> ${JSON.stringify(log)}
if [ "$1" = version ]; then printf 'sbx version v0.49.1 c5b19951af121b439800029695f88bf1139a0b0b\n'
elif [ "$1 $2" = "template load" ]; then :
elif [ "$1" = create ]; then printf 'ID: sandbox-id-1234\nName: %s\n' "$3"; printf '%s\n' "$3" > ${JSON.stringify(state)}
elif [ "$1" = inspect ] && [ "$3" = --json ]; then printf '{"name":"%s","id":"sandbox-id-1234","status":"running","agent":"shell","workspace":"%s"}\n' "$2" ${JSON.stringify(workerRoot)}; printf '%s' '${recordedUpdateTrailer}'
elif [ "$1" = exec ] && printf '%s\n' "$*" | grep -q PI_WORKER_RUNTIME_ROOT_V1; then printf 'PI_WORKER_RUNTIME_ROOT_V1\n'
elif [ "$1" = exec ]; then printf 'platform=${resolveWorkerSandboxPlatform()}\ncpu=1\nmemoryBytes=4294967296\nruntime=%s\nresource=%s\n' '${runtimeJson}' '${release.guest.resourceManifestSha256}'
elif [ "$1" = stop ]; then :
elif [ "$1" = rm ]; then rm -f ${JSON.stringify(state)}
elif [ "$1 $2" = "ls --json" ]; then if test -e ${JSON.stringify(state)}; then n=$(cat ${JSON.stringify(state)}); printf '[{"id":"sandbox-id-1234","name":"%s","status":"running","agent":"shell","workspace":"${workerRoot}"}]\n' "$n"; printf '%s' '${recordedUpdateTrailer}'; else printf '[]\n'; printf '%s' '${recordedUpdateTrailer}'; fi
elif [ "$1" = ls ]; then test -e ${JSON.stringify(state)} && cat ${JSON.stringify(state)} || :
else exit 64
fi
`); await chmod(fake, 0o755);
  const exactRelease=await releaseWithExactKit(root); const planned = planWorkerSandbox({ workerId: "worker_20260101000000_aaaaaaaa", runId: "run_20260101000000_bbbbbbbb", creationNonce: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", workerRoot, codeRoot, mounts: [], release: exactRelease });
  const bareVersion=path.join(root,"sbx-bare-version");await writeFile(bareVersion,"#!/bin/sh\nprintf 'v0.49.1\\n'\n");await chmod(bareVersion,0o755);await assert.rejects(createWorkerSandboxAsync(bareVersion,planned),/recorded v0\.49\.1 contract/);
  const created = await createWorkerSandboxAsync(fake, planned); assert.match(created.createEvidenceSha256 ?? "", /^[a-f0-9]{64}$/); assert.equal(created.observedCpu, WORKER_SANDBOX_CPU_LIMIT); assert.equal(created.observedMemoryBytes, 4 * 1024 ** 3); await settleWorkerSandboxAsync(fake, created);
  const commands = await readFile(log, "utf8"); assert.match(commands, new RegExp(`create --name ${planned.sandboxName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} --memory ${WORKER_SANDBOX_MEMORY_LIMIT} --cpus ${WORKER_SANDBOX_CPU_LIMIT} --pull never`)); assert.match(commands, new RegExp(`exec --user root ${planned.sandboxName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} /usr/bin/env`)); assert.match(commands, /PI_WORKER_RUNTIME_ROOT_V1/); assert.doesNotMatch(commands, /exec --user root --privileged/); assert.match(commands, new RegExp(`stop ${planned.sandboxName}`)); assert.match(commands, new RegExp(`rm --force ${planned.sandboxName}`));
  assert.ok(commands.indexOf("template load ") < commands.indexOf("create --name "));
  assert.doesNotMatch(commands, /pull always|pull missing/);
  const beforeTamper=await readFile(log,"utf8");
  await assert.rejects(createWorkerSandboxAsync(fake,{...planned,imageArchiveSha256:"0".repeat(64)}),/SHA-256 mismatch/);
  assert.equal((await readFile(log,"utf8")).slice(beforeTamper.length).includes("create "),false);
  const exactFake=await readFile(fake,"utf8");
  const wrongPlatform=path.join(root,"sbx-wrong-platform"); await writeFile(wrongPlatform,exactFake.replace(`platform=${resolveWorkerSandboxPlatform()}`,`platform=${resolveWorkerSandboxPlatform()==="linux/amd64"?"linux/arm64":"linux/amd64"}`)); await chmod(wrongPlatform,0o755); await assert.rejects(createWorkerSandboxAsync(wrongPlatform,planned),/native platform mismatch/);
  const overcommitted=path.join(root,"sbx-overcommitted"); await writeFile(overcommitted,exactFake.replace("cpu=1\nmemoryBytes=4294967296","cpu=4\nmemoryBytes=8589934592")); await chmod(overcommitted,0o755); await assert.rejects(createWorkerSandboxAsync(overcommitted,planned),/requested 1-CPU\/4g limit/);
  const maximumFake=path.join(root,"sbx-maximum"); await writeFile(maximumFake,exactFake.replace("cpu=1\nmemoryBytes=4294967296","cpu=8\nmemoryBytes=17179869184")); await chmod(maximumFake,0o755); const maximumPlan=planWorkerSandbox({ workerId: "worker_20260101000000_cccccccc", runId: "run_20260101000000_dddddddd", creationNonce: "ffffffff-eeee-4ddd-8ccc-bbbbbbbbbbbb", workerRoot, codeRoot, mounts: [], resources: MAX_WORKER_SANDBOX_RESOURCES, release: exactRelease }); const maximumCreated=await createWorkerSandboxAsync(maximumFake,maximumPlan); assert.deepEqual([maximumCreated.observedCpu,maximumCreated.observedMemoryBytes],[8,16*1024**3]); await settleWorkerSandboxAsync(maximumFake,maximumCreated); assert.match(await readFile(log,"utf8"),new RegExp(`create --name ${maximumPlan.sandboxName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} --memory 16g --cpus 8`));
  await writeFile(path.join(exactRelease.kit.reference,"spec.yaml"),`name: pi-worker\nservices:\n  image: example.invalid/tampered@sha256:${"f".repeat(64)}\n`); await assert.rejects(createWorkerSandboxAsync(fake,planned),/kit changed after planning/);
  await writeFile(path.join(exactRelease.kit.reference,"spec.yaml"),`name: pi-worker\nservices:\n  image: ${exactRelease.image.reference}\n`); await writeFile(fake,exactFake.replace("Docker Sandboxes Update Available","unexpected banner"));await assert.rejects(createWorkerSandboxAsync(fake,planned),/Sandbox inspect JSON was malformed/);
}));

test("cleanup-only settlement removes retained registry-image Sandboxes without enabling legacy launch", async () => temp(async (root) => {
  const workerRoot = path.join(root, "worker"), codeRoot = path.join(root, "Code"), log = path.join(root, "sbx-legacy-image.log"); await mkdir(workerRoot); await mkdir(codeRoot);
  const planned = planWorkerSandbox({ workerId: "worker_20260101000000_aaaaaaaa", runId: "run_20260101000000_bbbbbbbb", creationNonce: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", workerRoot, codeRoot, mounts: [], release });
  const legacy: any = { ...planned, imageReference: `docker.io/akoumjian/pi-managed-worker-image@sha256:${planned.imageDigest}` }; delete legacy.imageArchive; delete legacy.imageArchiveSha256;
  const fake = path.join(root, "sbx-legacy-image"); await writeFile(fake, `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
if [ "$1" = stop ] || [ "$1" = rm ]; then :
elif [ "$1 $2" = "ls --json" ]; then printf '[]\\n'; printf '%s' '${recordedUpdateTrailer}'
else exit 64
fi
`); await chmod(fake, 0o755);
  await settleWorkerSandboxAsync(fake, legacy);
  const commands = await readFile(log, "utf8"); assert.match(commands, new RegExp(`stop ${legacy.sandboxName}`)); assert.match(commands, new RegExp(`rm --force ${legacy.sandboxName}`)); assert.match(commands, /ls --json/); assert.doesNotMatch(commands, /create|template load/);
  assert.throws(() => assertWorkerSandboxReference(legacy), /content-addressed local tag/);
  await assert.rejects(createWorkerSandboxAsync(fake, legacy), /content-addressed local tag/);
  const legacyRelease: any = { ...release, image: { reference: legacy.imageReference, digest: legacy.imageDigest } };
  assert.throws(() => planWorkerSandbox({ workerId: legacy.workerId, runId: legacy.runId, creationNonce: "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff", workerRoot, codeRoot, mounts: [], release: legacyRelease }), /content-addressed local tag/);
  assert.equal(await readFile(log, "utf8"), commands, "rejected launch paths must not invoke sbx");
}));

test("settlement rejects malformed containment identities before invoking sbx", async () => temp(async (root) => {
  const subject = path.join(root, "subject"), reviewer = path.join(root, "reviewer"), codeRoot = path.join(root, "Code"), log = path.join(root, "dangerous.log"); await mkdir(subject); await mkdir(reviewer); await mkdir(codeRoot);
  const planned = planWorkerSandbox({ workerId: "worker_20260101000000_aaaaaaaa", runId: "run_20260101000000_bbbbbbbb", creationNonce: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", workerRoot: reviewer, codeRoot, mounts: [], reviewSubjectWorkspace: subject, release });
  const fake = path.join(root, "sbx-dangerous"); await writeFile(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexit 99\n`); await chmod(fake, 0o755);
  const variants: Array<[string, any]> = [
    ["kind", { ...planned, kind: "docker" }],
    ["worker binding", { ...planned, workerId: "worker_20260101000000_cccccccc" }],
    ["run binding", { ...planned, runId: "run_20260101000000_cccccccc" }],
    ["nonce", { ...planned, creationNonce: "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff" }],
    ["path", { ...planned, workspaceRoot: "relative/workspace" }],
    ["overlay", { ...planned, mounts: [] }],
    ["ownership", { ...planned, workspaceOwnerUid: -1 }],
  ];
  for (const [label, value] of variants) await assert.rejects(settleWorkerSandboxAsync(fake, value), (error: unknown) => { assert.ok(error instanceof Error, label); return true; });
  assert.equal(existsSync(log), false, "malformed settlement records must not execute stop, rm, exec, or ls");
}));

test("reviewer ownership normalization excludes nested read-only mounts and verifies exact host ownership after removal", async () => temp(async (root) => {
  const subject = path.join(root, "subject"), reviewer = path.join(root, "reviewer"), context = path.join(reviewer, "run-inputs", "context"), codeRoot = path.join(root, "Code"), log = path.join(root, "sbx-review.log");
  await mkdir(subject); await mkdir(context, { recursive: true }); await mkdir(codeRoot); await writeFile(path.join(subject, "source.txt"), "authoritative\n"); await writeFile(path.join(context, "context.json"), "{}\n");
  const planned = planWorkerSandbox({ workerId: "worker_20260101000000_aaaaaaaa", runId: "run_20260101000000_bbbbbbbb", creationNonce: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", workerRoot: reviewer, codeRoot, mounts: [{ source: context, readOnly: true }], reviewSubjectWorkspace: subject, release });
  const owner = statSync(reviewer); assert.deepEqual([planned.workspaceOwnerUid, planned.workspaceOwnerGid], [owner.uid, owner.gid]); const fake = path.join(root, "sbx-review");
  await writeFile(fake, `#!/bin/sh
printf '%s\n' "$*" >> ${JSON.stringify(log)}
if [ "$1" = exec ]; then printf 'PI_REVIEW_WORKSPACE_OWNERSHIP_V2\\nuid=${owner.uid}\\ngid=${owner.gid}\\nentries=3\\n'
elif [ "$1" = stop ] || [ "$1" = rm ]; then :
elif [ "$1 $2" = "ls --json" ]; then printf '[]\\n'; printf '%s' '${recordedUpdateTrailer}'
else exit 64
fi
`); await chmod(fake, 0o755);
  await withPlatform("linux", () => settleWorkerSandboxAsync(fake, planned));
  const commands = await readFile(log, "utf8");
  assert.match(commands, new RegExp(`exec --user root ${planned.sandboxName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} /usr/bin/env`)); assert.match(commands, /\/usr\/bin\/node -e/);
  const nestedMount = planned.mounts.find((mount) => mount.source.endsWith("/reviewer/run-inputs/context")); assert.ok(nestedMount);
  assert.match(commands, /lchownSync/); assert.match(commands, /contains a special file/); assert.match(commands, new RegExp(`${planned.workspaceRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} ${owner.uid} ${owner.gid}`)); assert.match(commands, new RegExp(JSON.stringify([nestedMount.source]).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(commands, /exec --user root --privileged/); assert.match(commands, new RegExp(`stop ${planned.sandboxName}`)); assert.match(commands, new RegExp(`rm --force ${planned.sandboxName}`));
}));

const currentHostUid = typeof process.getuid === "function" ? process.getuid() : undefined;
const currentHostGid = typeof process.getgid === "function" ? process.getgid() : undefined;
const alternateHostGid = currentHostGid === undefined ? undefined : currentHostUid === 0 ? (currentHostGid === 65_534 ? 65_533 : 65_534) : process.getgroups?.().find((gid) => gid !== currentHostGid);

test("post-removal host verification accepts an exact-UID Sandbox-mapped descendant group after guest normalization is unavailable", { skip: alternateHostGid === undefined }, async () => temp(async (root) => {
  const subject = path.join(root, "subject"), reviewer = path.join(root, "reviewer"), codeRoot = path.join(root, "Code"), log = path.join(root, "sbx-review-host-group.log");
  await mkdir(subject); await mkdir(reviewer); await mkdir(codeRoot);
  const planned = planWorkerSandbox({ workerId: "worker_20260101000000_aaaaaaaa", runId: "run_20260101000000_bbbbbbbb", creationNonce: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", workerRoot: reviewer, codeRoot, mounts: [], reviewSubjectWorkspace: subject, release });
  const mapped = path.join(reviewer, "review-report.md"); await writeFile(mapped, "approved\n"); await chown(mapped, planned.workspaceOwnerUid!, alternateHostGid!);
  assert.equal(statSync(mapped).gid, alternateHostGid);
  const fake = path.join(root, "sbx-review-host-group"); await writeFile(fake, `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
if [ "$1" = exec ]; then exit 81
elif [ "$1" = stop ] || [ "$1" = rm ]; then :
elif [ "$1 $2" = "ls --json" ]; then printf '[]\\n'; printf '%s' '${recordedUpdateTrailer}'
else exit 64
fi
`); await chmod(fake, 0o755);
  await withPlatform("linux", () => settleWorkerSandboxAsync(fake, planned));
  assert.deepEqual([statSync(mapped).uid, statSync(mapped).gid], [planned.workspaceOwnerUid, alternateHostGid]);
  const commands = await readFile(log, "utf8"); assert.match(commands, /^exec /m); assert.match(commands, new RegExp(`rm --force ${planned.sandboxName}`));
}));

test("post-removal host verification rejects a foreign descendant UID", { skip: currentHostUid !== 0 }, async () => temp(async (root) => {
  const subject = path.join(root, "subject"), reviewer = path.join(root, "reviewer"), codeRoot = path.join(root, "Code"); await mkdir(subject); await mkdir(reviewer); await mkdir(codeRoot);
  const planned = planWorkerSandbox({ workerId: "worker_20260101000000_aaaaaaaa", runId: "run_20260101000000_bbbbbbbb", creationNonce: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", workerRoot: reviewer, codeRoot, mounts: [], reviewSubjectWorkspace: subject, release });
  const foreign = path.join(reviewer, "foreign"); await writeFile(foreign, "unsafe\n"); await chown(foreign, planned.workspaceOwnerUid! + 1, planned.workspaceOwnerGid!);
  const fake = path.join(root, "sbx-foreign-uid"); await writeFile(fake, `#!/bin/sh
if [ "$1" = stop ] || [ "$1" = rm ]; then :
elif [ "$1 $2" = "ls --json" ]; then printf '[]\\n'; printf '%s' '${recordedUpdateTrailer}'
else exit 81
fi
`); await chmod(fake, 0o755);
  await withPlatform("linux", () => assert.rejects(settleWorkerSandboxAsync(fake, planned), /unexpected owner UID at /));
}));

test("reviewer ownership-normalization failure still removes the exact Sandbox and fails closed", async () => temp(async (root) => {  const subject = path.join(root, "subject"), reviewer = path.join(root, "reviewer"), codeRoot = path.join(root, "Code"), log = path.join(root, "sbx-review-failure.log");
  await mkdir(subject); await mkdir(reviewer); await mkdir(codeRoot);
  const planned = planWorkerSandbox({ workerId: "worker_20260101000000_aaaaaaaa", runId: "run_20260101000000_bbbbbbbb", creationNonce: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", workerRoot: reviewer, codeRoot, mounts: [], reviewSubjectWorkspace: subject, release });
  const mismatchedOwners = [
    { ...planned, workspaceOwnerUid: planned.workspaceOwnerUid! + 1 },
    { ...planned, workspaceOwnerGid: planned.workspaceOwnerGid! + 1 },
  ];
  const fake = path.join(root, "sbx-review-failure"); await writeFile(fake, `#!/bin/sh
printf '%s\n' "$*" >> ${JSON.stringify(log)}
if [ "$1" = exec ]; then exit 81
elif [ "$1" = stop ] || [ "$1" = rm ]; then :
elif [ "$1 $2" = "ls --json" ]; then printf '[]\\n'; printf '%s' '${recordedUpdateTrailer}'
else exit 64
fi
`); await chmod(fake, 0o755);
  for (const mismatched of mismatchedOwners) await withPlatform("linux", () => assert.rejects(settleWorkerSandboxAsync(fake, mismatched), /root identity or owner changed/));
  await withPlatform("linux", () => settleWorkerSandboxAsync(fake, planned));
  const commands = await readFile(log, "utf8"); assert.match(commands, /^exec /m);
  assert.match(commands, new RegExp(`stop ${planned.sandboxName}`)); assert.match(commands, new RegExp(`rm --force ${planned.sandboxName}`));
}));

test("legacy reviewer references remain exactly removable without ownership-normalization fields", async () => temp(async (root) => {
  const subject = path.join(root, "subject"), reviewer = path.join(root, "reviewer"), codeRoot = path.join(root, "Code"), log = path.join(root, "sbx-legacy.log"); await mkdir(subject); await mkdir(reviewer); await mkdir(codeRoot);
  const legacy: any = planWorkerSandbox({ workerId: "worker_20260101000000_aaaaaaaa", runId: "run_20260101000000_bbbbbbbb", creationNonce: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", workerRoot: reviewer, codeRoot, mounts: [], reviewSubjectWorkspace: subject, release });
  delete legacy.workspaceDevice; delete legacy.workspaceInode; delete legacy.workspaceOwnerUid; delete legacy.workspaceOwnerGid;
  const fake = path.join(root, "sbx-legacy"); await writeFile(fake, `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
if [ "$1" = stop ] || [ "$1" = rm ]; then :
elif [ "$1 $2" = "ls --json" ]; then printf '[]\\n'; printf '%s' '${recordedUpdateTrailer}'
else exit 64
fi
`); await chmod(fake, 0o755);
  await withPlatform("linux", () => settleWorkerSandboxAsync(fake, legacy));
  const commands = await readFile(log, "utf8"); assert.doesNotMatch(commands, /^exec /m); assert.match(commands, new RegExp(`stop ${legacy.sandboxName}`)); assert.match(commands, new RegExp(`rm --force ${legacy.sandboxName}`));
}));

test("macOS reviewer settlement skips guest chown and verifies host-visible ownership", async () => temp(async (root) => {
  const subject = path.join(root, "subject"), reviewer = path.join(root, "reviewer"), codeRoot = path.join(root, "Code"), log = path.join(root, "sbx-darwin.log"); await mkdir(subject); await mkdir(reviewer); await mkdir(codeRoot);
  const planned = planWorkerSandbox({ workerId: "worker_20260101000000_aaaaaaaa", runId: "run_20260101000000_bbbbbbbb", creationNonce: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", workerRoot: reviewer, codeRoot, mounts: [], reviewSubjectWorkspace: subject, release });
  const fake = path.join(root, "sbx-darwin"); await writeFile(fake, `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
if [ "$1" = stop ] || [ "$1" = rm ]; then :
elif [ "$1 $2" = "ls --json" ]; then printf '[]\\n'; printf '%s' '${recordedUpdateTrailer}'
else exit 64
fi
`); await chmod(fake, 0o755);
  await withPlatform("darwin", () => settleWorkerSandboxAsync(fake, planned));
  const commands = await readFile(log, "utf8"); assert.doesNotMatch(commands, /^exec /m); assert.match(commands, new RegExp(`stop ${planned.sandboxName}`));
}));

test("reviewer root-identity replacement still removes the exact Sandbox and requires manual repair", async () => temp(async (root) => {
  const subject = path.join(root, "subject"), reviewer = path.join(root, "reviewer"), moved = path.join(root, "moved-reviewer"), codeRoot = path.join(root, "Code"), log = path.join(root, "sbx-identity.log"); await mkdir(subject); await mkdir(reviewer); await mkdir(codeRoot);
  const planned = planWorkerSandbox({ workerId: "worker_20260101000000_aaaaaaaa", runId: "run_20260101000000_bbbbbbbb", creationNonce: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", workerRoot: reviewer, codeRoot, mounts: [], reviewSubjectWorkspace: subject, release }); await rename(reviewer, moved); await mkdir(reviewer);
  const fake = path.join(root, "sbx-identity"); await writeFile(fake, `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
if [ "$1" = stop ] || [ "$1" = rm ]; then :
elif [ "$1 $2" = "ls --json" ]; then printf '[]\\n'; printf '%s' '${recordedUpdateTrailer}'
else exit 64
fi
`); await chmod(fake, 0o755);
  await withPlatform("linux", () => assert.rejects(settleWorkerSandboxAsync(fake, planned), /Sandbox was removed.*root identity changed/));
  const commands = await readFile(log, "utf8"); assert.doesNotMatch(commands, /^exec /m); assert.match(commands, new RegExp(`stop ${planned.sandboxName}`)); assert.match(commands, new RegExp(`rm --force ${planned.sandboxName}`));
}));

test("post-removal host verification rejects special files and set-id modes", async () => temp(async (root) => {
  for (const kind of ["special", "setid"] as const) {
    const directory = path.join(root, kind), subject = path.join(directory, "subject"), reviewer = path.join(directory, "reviewer"), codeRoot = path.join(directory, "Code"), log = path.join(directory, "sbx.log"); await mkdir(subject, { recursive: true }); await mkdir(reviewer); await mkdir(codeRoot);
    if (kind === "special") execFileSync("/usr/bin/mkfifo", [path.join(reviewer, "unsafe")]); else { const file = path.join(reviewer, "unsafe"); await writeFile(file, "unsafe\n"); await chmod(file, 0o4755); }
    const planned = planWorkerSandbox({ workerId: "worker_20260101000000_aaaaaaaa", runId: `run_20260101000000_${kind === "special" ? "bbbbbbbb" : "cccccccc"}`, creationNonce: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", workerRoot: reviewer, codeRoot, mounts: [], reviewSubjectWorkspace: subject, release });
    const fake = path.join(directory, "sbx"); await writeFile(fake, `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
if [ "$1" = stop ] || [ "$1" = rm ]; then :
elif [ "$1 $2" = "ls --json" ]; then printf '[]\\n'; printf '%s' '${recordedUpdateTrailer}'
else exit 64
fi
`); await chmod(fake, 0o755);
    await withPlatform("linux", () => assert.rejects(settleWorkerSandboxAsync(fake, planned), kind === "special" ? /special file at / : /setuid or setgid mode bits at /));
    const commands = await readFile(log, "utf8"); assert.match(commands, new RegExp(`rm --force ${planned.sandboxName}`));
  }
}));

test("RPC arguments retain immutable explicit extensions and complete built-in tools", () => {
  const sandbox = { ...planWorkerSandbox } as never;
  const config = { provider: "openai-codex", model: "gpt", thinkingLevel: "xhigh", sessionFile: "/worker/session.jsonl", sessionDir: "/worker", sandbox: { extensionPaths: release.guest.extensionPaths } } as WorkerHostConfig;
  const args = buildWorkerRpcArgs(config); assert.equal(args.includes("--no-builtin-tools"), false); assert.equal(args.includes("--tools"), false); assert.equal(args.includes("--no-extensions"), true); for (const extension of release.guest.extensionPaths) assert.ok(args.includes(extension));
});

test("sbx RPC shim atomically reprovisions a sentinel-restarted ordinary sandbox before forwarding byte streams", async () => temp(async (root) => {
  const output = path.join(root, "output.json"); const fake = path.join(root, "sbx");
  await writeFile(fake, `#!/bin/sh\nprintf '%s\\n' 'WARN: sentinel connection unavailable, sandbox lifecycle may not be tracked: sentinel session rejected: HTTP/1.1 503 Service Unavailable' >&2\nnode -e 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{require("fs").writeFileSync(process.argv[1],JSON.stringify({argv:process.argv.slice(2),input:s,secret:process.env.REAL_TOKEN}))})' ${JSON.stringify(output)} "$@"\n`); await chmod(fake, 0o755);
  const manifest = path.join(root, "manifest.json"); await writeFile(manifest, JSON.stringify({ version: 1, sbxPath: fake, sandbox: { kind: "docker-sandbox", sandboxName: "pi-worker-run", workingDirectory: "/worker/workspace", workspaceRoot: "/worker/workspace", rpcLauncher: "/opt/pi-worker/launch.mjs" }, guestEnvironment: { PI_WORKER_ID: "worker_test", OPENAI_CODEX_SENTINEL: "header.payload.signature" } }));
  const shim = path.resolve("scripts/worker-sbx-rpc.mjs"); const child = spawn(process.execPath, [shim, "--mode", "rpc", "--session", "/worker/session.jsonl"], { env: { ...process.env, REAL_TOKEN: "must-not-cross", PI_WORKER_SANDBOX_LAUNCH_MANIFEST: manifest }, stdio: ["pipe", "pipe", "pipe"] }); child.stdin.end('{"type":"probe"}\n'); const [code, stderr] = await Promise.all([new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); }), collectStream(child.stderr)]); assert.equal(code, 0); assert.match(stderr, /sentinel session rejected: HTTP\/1\.1 503/);
  const captured = JSON.parse(await readFile(output, "utf8")); assert.equal(captured.input, '{"type":"probe"}\n'); assert.equal(captured.secret, "must-not-cross", "fake host process sees host env but guest receives only explicit env arguments"); const joined = captured.argv.join(" "); assert.match(joined, /^exec --user root --workdir \/worker\/workspace pi-worker-run \/usr\/bin\/env /); assert.match(joined, /PI_WORKER_ID=worker_test/); assert.doesNotMatch(joined, /must-not-cross/); assert.match(joined, /\/opt\/pi-worker\/launch\.mjs --mode rpc/);
  const scriptIndex = captured.argv.indexOf("-ceu"); assert.ok(scriptIndex >= 0); const script = captured.argv[scriptIndex + 1]; assert.match(script, /test "\$\(id -u\)" = 0/); assert.match(script, /rm -rf "\$root"[\s\S]*chown 1000:1000 "\$root"[\s\S]*chmod 0700 "\$root"/); assert.match(script, /stat -c "%u:%g:%a"[\s\S]*1000:1000:700/); assert.match(script, /setpriv --reuid=1000 --regid=1000 --init-groups/); assert.match(script, /test "\$\(id -u\)" = 1000/); assert.match(script, /test "\$\(id -g\)" = 1000/);
}));

test("review sbx RPC shim hermetically revalidates missing, wrong, and exact OverlayFS mounts as root without privileged exec", async () => temp(async (root) => {
  const trace = path.join(root, "sbx-args.jsonl"), fake = path.join(root, "sbx.cjs"), fakeBin = path.join(root, "bin"), mounts = path.join(root, "mounts"); await mkdir(fakeBin);
  await writeFile(path.join(fakeBin, "id"), "#!/bin/sh\nprintf '0\\n'\n"); await chmod(path.join(fakeBin, "id"), 0o755);
  const launched = path.join(root, "launched"), fakeLauncher = path.join(root, "launch"); await writeFile(fakeLauncher, `#!/bin/sh\nprintf launched >> ${JSON.stringify(launched)}\n`); await chmod(fakeLauncher, 0o755);
  const lower = path.join(root, "lower"), mappedUpper = path.join(root, "upper"), mappedWork = path.join(root, "work"), mappedMerged = path.join(root, "merged"); for (const directory of [lower, mappedUpper, mappedWork, mappedMerged]) await mkdir(directory);
  await writeFile(fake, `#!/usr/bin/env node
const fs=require("fs"),cp=require("child_process"),a=process.argv.slice(2),trace=${JSON.stringify(trace)},mounts=${JSON.stringify(mounts)},upper=${JSON.stringify(mappedUpper)},work=${JSON.stringify(mappedWork)},merged=${JSON.stringify(mappedMerged)};
fs.appendFileSync(trace,JSON.stringify(a)+"\\n");const shell=a.indexOf("/bin/sh");if(shell<0||a[shell+1]!=="-ceu")process.exit(90);const script=a[shell+2].replaceAll("/proc/mounts",mounts),tail=a.slice(shell+3);tail[2]=upper;tail[3]=work;tail[4]=merged;const result=cp.spawnSync("/bin/sh",["-ceu",script,...tail],{stdio:"inherit",env:process.env});process.exit(result.status??91);
`); await chmod(fake, 0o755);
  const scratch = "/run/pi-worker/review-overlays/" + "a".repeat(24), expectedUpper = `${scratch}/upper`, expectedWork = `${scratch}/work`;
  const manifest = path.join(root, "review-manifest.json"); await writeFile(manifest, JSON.stringify({ version: 1, sbxPath: fake, sandbox: { kind: "docker-sandbox", sandboxName: "pi-review-mount-check", workingDirectory: "/review/subject", rpcLauncher: fakeLauncher, reviewOverlay: { version: 1, lowerDirectory: lower, scratchDirectory: scratch, upperDirectory: expectedUpper, workDirectory: expectedWork, mergedDirectory: "/review/subject", setupEvidenceSha256: "f".repeat(64) } }, guestEnvironment: {} }));
  const run = async (mountTable: string) => { await writeFile(mounts, mountTable); const child = spawn(process.execPath, [path.resolve("scripts/worker-sbx-rpc.mjs"), "--mode", "rpc"], { env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, PI_WORKER_SANDBOX_LAUNCH_MANIFEST: manifest }, stdio: ["ignore", "pipe", "pipe"] }); const [code, stderr] = await Promise.all([new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); }), collectStream(child.stderr)]); return { code, stderr }; };
  const row = (options: string) => `overlay ${mappedMerged} overlay ${options} 0 0\n`;
  assert.equal((await run("")).code, 70, "missing mount must fail closed");
  assert.equal((await run(row(`rw,lowerdir=${lower}-wrong,upperdir=${mappedUpper},workdir=${mappedWork}`))).code, 71, "wrong lower must fail closed");
  assert.equal((await run(row(`rw,lowerdir=${lower},upperdir=${mappedUpper}-wrong,workdir=${mappedWork}`))).code, 72, "wrong upper must fail closed");
  assert.equal((await run(row(`rw,lowerdir=${lower},upperdir=${mappedUpper},workdir=${mappedWork}-wrong`))).code, 73, "wrong work must fail closed");
  const exact = await run(row(`rw,relatime,lowerdir=${lower},upperdir=${mappedUpper},workdir=${mappedWork},uuid=on,nouserxattr`)); assert.equal(exact.code, 0, exact.stderr); assert.equal(await readFile(launched, "utf8"), "launched");
  const calls = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as string[]); assert.equal(calls.length, 5); const args = calls[0]!.join(" "); assert.match(args, /^exec --user root --workdir \/review\/subject pi-review-mount-check \/bin\/sh -ceu /); assert.match(args, /\/proc\/mounts/); assert.match(args, /lowerdir=/); assert.doesNotMatch(args, /--privileged/); assert.match(args, new RegExp(`${fakeLauncher.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} --mode rpc$`));
}));

test("packaged worker-host spawns through the real shim and fake sbx, admits typed RPC, settles, and exits on EOF", async () => temp(async (root) => {
  const workerId = "worker_20260101000000_aaaaaaaa"; const runId = "run_20260101000000_bbbbbbbb"; const sessionId = "session-spawned-host";
  const workerRoot = path.join(root, "worker"); const workspaceRoot = path.join(workerRoot, "workspace"); const sessionDir = path.join(workerRoot, "session"); const runDir = path.join(root, "supervision", runId); await mkdir(workspaceRoot, { recursive: true }); await mkdir(sessionDir, { recursive: true }); await mkdir(runDir, { recursive: true }); await mkdir(path.join(workerRoot, "async-shell"));
  const sessionFile = path.join(sessionDir, "session.jsonl"); await writeFile(sessionFile, `${JSON.stringify({ type: "session", id: sessionId, cwd: workspaceRoot })}\n`);
  const fakeRpc = path.resolve("tests/fixtures/worker-sandbox-rpc-fixture.mjs"); const sbxLog = path.join(root, "sbx.log"); const fakeSbx = path.join(root, "sbx");
  await writeFile(fakeSbx, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(sbxLog)}\nif [ "$1" = exec ]; then while [ "$1" != env ]; do shift; done; shift; while echo "$1" | grep -q '='; do export "$1"; shift; done; shift; exec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeRpc)} "$@"; fi\nexit 0\n`); await chmod(fakeSbx, 0o755);
  const beadsDir = path.join(root, "beads"); await mkdir(beadsDir); const fakeBd = path.join(root, "bd");
  await writeFile(fakeBd, `#!/bin/sh
if echo "$*" | grep -q 'where --json'; then printf '%s\n' '{"prefix":"personal","path":"${beadsDir}","database_path":"${path.join(beadsDir, "db")}"}'
elif echo "$*" | grep -q 'search'; then printf '%s\n' '[{"id":"personal-test","title":"Test","status":"in_progress","priority":1,"issue_type":"task","design":"Spawned design"}]'
elif echo "$*" | grep -q 'show'; then printf '%s\n' '[{"id":"personal-test","title":"Test","status":"in_progress","priority":1,"issue_type":"task","design":"Spawned design"}]'
elif echo "$*" | grep -q 'update'; then printf '%s\n' '{"ok":true}'
else exit 9; fi
`); await chmod(fakeBd, 0o755);
  const provenance = { protocolVersion: 1, sandboxName: "pi-worker-spawned", creationNonce: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", piRevision: "1".repeat(40), profileRevision: "2".repeat(40), piToolsRevision: "3".repeat(40), piDocparserRevision: "4".repeat(40), stagedLockSha256: "e".repeat(64), resourceManifestSha256: "a".repeat(64), runtimeProvenanceSha256: "e".repeat(64), imageDigest: "b".repeat(64), kitSha256: "c".repeat(64), sbxVersion: "v0.49.1", sbxBuildCommit: "c5b19951af121b439800029695f88bf1139a0b0b", inspectEvidenceSha256: "f".repeat(64), sbxVersionEvidenceSha256: "9".repeat(64), extensionPaths: ["/opt/pi-tools/runtime.ts"], observedSandboxId: "sandbox-id-1234", observedRuntimeSha256: "d".repeat(64) };
  const sandbox = { kind: "docker-sandbox", sandboxName: provenance.sandboxName, creationNonce: provenance.creationNonce, workingDirectory: workspaceRoot, workspaceRoot, rpcLauncher: "/opt/pi-worker/launch.mjs" };
  const launchManifestFile = path.join(runDir, "launch.json"); const launchText = `${JSON.stringify({ version: 1, sbxPath: fakeSbx, sandbox, guestEnvironment: { FAKE_TRACE: path.join(root, "rpc.trace"), FAKE_WORKER_IDENTITY: JSON.stringify({ workerId, runId, role: "work", sessionId, ...provenance }) } }, null, 2)}\n`; await writeFile(launchManifestFile, launchText);
  const resultFile = path.join(runDir, "result.json"); const settledFile = path.join(runDir, "settled.json"); const processFile = path.join(runDir, "process.json"); const authorizationFile = path.join(runDir, "authorization.json"); const configFile = path.join(runDir, "host.json");
  await writeFile(authorizationFile, `${JSON.stringify({ version: 2, workerId, runId, processNonce: "process-nonce", sandboxName: sandbox.sandboxName, creationNonce: sandbox.creationNonce })}\n`);
  const config = { version: 2, backend: "docker-sandbox", workerId, runId, role: "work", sessionId, sessionFile, sessionDir, workerRoot, workspaceRoot, asyncJobRoot: path.join(workerRoot, "async-shell"), taskIds: ["personal-test"], resultFile, settledFile, helloFile: path.join(runDir, "hello.json"), stateFile: path.join(runDir, "state.json"), processFile, processNonce: "process-nonce", hostConfigFile: configFile, cancellationFile: path.join(runDir, "cancel-request.json"), supervisionRoot: runDir, authorizationFile, launchManifestFile, launchManifestSha256: createHash("sha256").update(launchText).digest("hex"), prompt: "spawned host probe", sandbox, sandboxShimPath: path.resolve("scripts/worker-sbx-rpc.mjs"), sbxPath: fakeSbx, runtimeProvenance: provenance, rpcArgs: ["--session", sessionFile] };
  await writeFile(configFile, `${JSON.stringify(config)}\n`);
  const host = spawn(process.execPath, [path.resolve("scripts/worker-host.mjs"), configFile], { detached: true, cwd: workspaceRoot, env: { ...process.env, PI_WORKER_JOB_TOKEN: "job-token-spawned", PI_WORKER_ID: workerId, PI_WORKER_RUN_ID: runId, PI_WORKER_RESULT_FILE: resultFile, PI_WORKER_WORKSPACE_ROOT: workspaceRoot, PI_WORKER_STATE_ROOT: workerRoot, PI_WORKER_SUPERVISION_ROOT: runDir, PI_WORKER_ASYNC_JOB_ROOT: path.join(workerRoot, "async-shell"), PI_WORKER_TASK_IDS: JSON.stringify(["personal-test"]), PI_WORKER_ROLE: "work", PI_WORKER_BD_PATH: fakeBd, PI_WORKER_BEADS_ROUTE: JSON.stringify({ prefix: "personal", path: beadsDir, databasePath: path.join(beadsDir, "db") }), BEADS_DIR: beadsDir, PI_WORKER_AUTHORIZATION_FILE: authorizationFile, PI_WORKER_PROCESS_NONCE: "process-nonce" }, stdio: ["ignore", "pipe", "pipe"] });
  const killTimer = setTimeout(() => { if (host.pid) try { process.kill(-host.pid, "SIGKILL"); } catch {} }, 30_000);
  const [code, stdout, stderr] = await Promise.all([new Promise<number | null>((resolve, reject) => { host.once("error", reject); host.once("exit", resolve); }), collectStream(host.stdout), collectStream(host.stderr)]);
  clearTimeout(killTimer); assert.equal(code, 0, `${stderr}\nstdout=${stdout}\nsbx=${existsSync(sbxLog) ? await readFile(sbxLog, "utf8") : "missing"}\nrpc=${existsSync(path.join(root, "rpc.trace")) ? await readFile(path.join(root, "rpc.trace"), "utf8") : "missing"}`); assert.equal(existsSync(resultFile), true); assert.equal(existsSync(settledFile), true); assert.match(stdout, /worker_host_result/); const trace = await readFile(path.join(root, "rpc.trace"), "utf8"); for (const label of ["additional-field-rejected", "assigned", "get", "search", "design", "update-status-less", "update-with-status", "result-additional-field-rejected", "identical-retry-after-response-loss", "conflicting-retry-rejected"]) assert.match(trace, new RegExp(`checked:${label}`)); assert.equal((trace.match(/^in:get_state:/gm) ?? []).length, 1, "get_state is a startup identity check, not a mid-run liveness poll"); assert.match(trace, /eof/); const sbxArgs = await readFile(sbxLog, "utf8"); assert.match(sbxArgs, new RegExp(`exec --user root --workdir ${workspaceRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} ${sandbox.sandboxName}`));
}));

async function collectStream(stream: NodeJS.ReadableStream): Promise<string> { let value = ""; for await (const chunk of stream) value += chunk; return value; }

test("sbx RPC shim propagates guest signal termination as nonzero", async () => temp(async (root) => {
  const fake=path.join(root,"sbx-signal"); await writeFile(fake,"#!/bin/sh\nkill -TERM $$\n"); await chmod(fake,0o755); const manifest=path.join(root,"manifest.json"); await writeFile(manifest,JSON.stringify({version:1,sbxPath:fake,sandbox:{kind:"docker-sandbox",sandboxName:"pi-worker-signal",workingDirectory:"/worker/workspace",workspaceRoot:"/worker/workspace",rpcLauncher:"/opt/pi-worker/launch.mjs"},guestEnvironment:{}})); const child=spawn(process.execPath,[path.resolve("scripts/worker-sbx-rpc.mjs"),"--mode","rpc"],{env:{...process.env,PI_WORKER_SANDBOX_LAUNCH_MANIFEST:manifest},stdio:["ignore","pipe","pipe"]}); const code=await new Promise<number|null>((resolve,reject)=>{child.once("error",reject);child.once("exit",resolve)}); assert.equal(code,143);
}));

test("spawned supervisor covers ordering, every result branch, missing-result grace, mutation-drained cancellation, and EOF-to-stop escalation", async () => {
  for (const scenario of ["acp-legacy-state", "active-delegate", "unresolved-delegate", "delegate-recovered", "missing", "provider-error", "recovered-provider-error", "latest-provider-error", "review-missing", "review-repair", "delayed-settled", "settled-before-state", "ignore-eof", "cancel", "cancel-mutation", "cancel-result", "ordering", "outcome-completed", "outcome-needs_input", "outcome-blocked", "outcome-approve", "outcome-request_changes"]) await temp(async (root) => {
    const workerId="worker_20260101000000_aaaaaaaa", runId="run_20260101000000_bbbbbbbb", sessionId=`session-${scenario}`, role=scenario === "review-repair" || scenario === "review-missing" || scenario === "outcome-approve" || scenario === "outcome-request_changes" ? "review" : "work";
    const workerRoot=path.join(root,"worker"), workspaceRoot=path.join(workerRoot,"workspace"), sessionDir=path.join(workerRoot,"session"), runDir=path.join(root,"supervision",runId);
    await mkdir(workspaceRoot,{recursive:true}); await writeFile(path.join(workspaceRoot,"report.md"),"# spawned review\n"); await mkdir(sessionDir,{recursive:true}); await mkdir(path.join(workerRoot,"async-shell")); await mkdir(runDir,{recursive:true});
    const sessionFile=path.join(sessionDir,"session.jsonl"); await writeFile(sessionFile,`${JSON.stringify({type:"session",id:sessionId,cwd:workspaceRoot})}\n`);
    const rpcTrace=path.join(root,"rpc.trace"), sbxTrace=path.join(root,"sbx.trace"), execPid=path.join(root,"exec.pid"), fakeSbx=path.join(root,"sbx"), fakeRpc=path.resolve("tests/fixtures/worker-sandbox-rpc-fixture.mjs");
    const settledFile=path.join(runDir,"settled.json"), beadsDir=path.join(root,"beads"), fakeBd=path.join(root,"bd"); await mkdir(beadsDir); await writeFile(fakeBd,`#!/usr/bin/env node\nconst args=process.argv.slice(2); if(args.includes("where")) process.stdout.write(${JSON.stringify(JSON.stringify({prefix:"personal",path:"__BEADS__",database_path:"__DB__"}))}.replace("__BEADS__",${JSON.stringify(beadsDir)}).replace("__DB__",${JSON.stringify(path.join(beadsDir,"db"))})); else if(args.includes("update")){Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1000);process.stdout.write('{"ok":true}');} else process.stdout.write('[]');\n`); await chmod(fakeBd,0o755);
    await writeFile(fakeSbx,`#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(sbxTrace)}\nif [ "$1" = exec ]; then echo $$ > ${JSON.stringify(execPid)}; while [ "$1" != env ]; do shift; done; shift; while echo "$1" | grep -q '='; do export "$1"; shift; done; shift; exec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeRpc)} "$@"; fi\nif [ "$1" = stop ]; then echo 'sbx-stop' >> ${JSON.stringify(rpcTrace)}; if test -e ${JSON.stringify(settledFile)}; then echo 'stop:settled=yes' >> ${JSON.stringify(sbxTrace)}; else echo 'stop:settled=no' >> ${JSON.stringify(sbxTrace)}; fi; test -e ${JSON.stringify(execPid)} && kill -KILL "$(cat ${JSON.stringify(execPid)})" 2>/dev/null || :; fi\nexit 0\n`); await chmod(fakeSbx,0o755);
    const provenance={protocolVersion:1,sandboxName:`pi-case-${scenario.replaceAll("_","-")}`,creationNonce:"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",piRevision:"1".repeat(40),profileRevision:"2".repeat(40),piToolsRevision:"3".repeat(40),piDocparserRevision:"4".repeat(40),stagedLockSha256:"e".repeat(64),resourceManifestSha256:"a".repeat(64),runtimeProvenanceSha256:"e".repeat(64),imageDigest:"b".repeat(64),kitSha256:"c".repeat(64),sbxVersion:"v0.49.1",sbxBuildCommit:"c5b19951af121b439800029695f88bf1139a0b0b",inspectEvidenceSha256:"f".repeat(64),sbxVersionEvidenceSha256:"9".repeat(64),extensionPaths:["acp-legacy-state","active-delegate","unresolved-delegate","delegate-recovered"].includes(scenario)?["/opt/pi-tools/extensions/acp-agent/index.ts"]:["/opt/pi-tools/runtime.ts"],observedSandboxId:"sandbox-id-1234",observedRuntimeSha256:"d".repeat(64)};
    const sandbox={kind:"docker-sandbox",sandboxName:provenance.sandboxName,creationNonce:provenance.creationNonce,workingDirectory:workspaceRoot,workspaceRoot,rpcLauncher:"/opt/pi-worker/launch.mjs"};
    const launchManifestFile=path.join(runDir,"launch.json"), launchText=`${JSON.stringify({version:1,sbxPath:fakeSbx,sandbox,guestEnvironment:{FAKE_TRACE:rpcTrace,FAKE_SCENARIO:scenario,FAKE_WORKER_IDENTITY:JSON.stringify({workerId,runId,role,sessionId,...provenance})}})}\n`; await writeFile(launchManifestFile,launchText);
    const resultFile=path.join(runDir,"result.json"), processFile=path.join(runDir,"process.json"), authorizationFile=path.join(runDir,"authorization.json"), cancellationFile=path.join(runDir,"cancel-request.json"), configFile=path.join(runDir,"host.json");
    await writeFile(authorizationFile,`${JSON.stringify({version:2,workerId,runId,processNonce:"process-nonce",sandboxName:sandbox.sandboxName,creationNonce:sandbox.creationNonce})}\n`);
    const config={version:2,backend:"docker-sandbox",workerId,runId,role,sessionId,sessionFile,sessionDir,workerRoot,workspaceRoot,supervisionRoot:runDir,asyncJobRoot:path.join(workerRoot,"async-shell"),taskIds:["personal-test"],resultFile,settledFile,helloFile:path.join(runDir,"hello.json"),stateFile:path.join(runDir,"state.json"),processFile,processNonce:"process-nonce",hostConfigFile:configFile,cancellationFile,authorizationFile,launchManifestFile,launchManifestSha256:createHash("sha256").update(launchText).digest("hex"),prompt:"race probe",sandbox,sandboxShimPath:path.resolve("scripts/worker-sbx-rpc.mjs"),sbxPath:fakeSbx,runtimeProvenance:provenance,rpcArgs:["--session",sessionFile]}; await writeFile(configFile,`${JSON.stringify(config)}\n`);
    const hostStartedAt=Date.now(); const host=spawn(process.execPath,[path.resolve("scripts/worker-host.mjs"),configFile],{cwd:workspaceRoot,env:{...process.env,PI_WORKER_JOB_TOKEN:`job-${scenario}`,PI_WORKER_ID:workerId,PI_WORKER_RUN_ID:runId,PI_WORKER_RESULT_FILE:resultFile,PI_WORKER_WORKSPACE_ROOT:workspaceRoot,PI_WORKER_STATE_ROOT:workerRoot,PI_WORKER_SUPERVISION_ROOT:runDir,PI_WORKER_ASYNC_JOB_ROOT:path.join(workerRoot,"async-shell"),PI_WORKER_TASK_IDS:JSON.stringify(["personal-test"]),PI_WORKER_ROLE:role,PI_WORKER_BD_PATH:fakeBd,PI_WORKER_BEADS_ROUTE:JSON.stringify({prefix:"personal",path:beadsDir,databasePath:path.join(beadsDir,"db")}),BEADS_DIR:beadsDir,PI_WORKER_AUTHORIZATION_FILE:authorizationFile,PI_WORKER_PROCESS_NONCE:"process-nonce"},stdio:["ignore","pipe","pipe"]});
    if(scenario==="cancel" || scenario==="cancel-mutation" || scenario==="cancel-result"){ await waitForText(rpcTrace,scenario==="cancel-result"?"result-sent":"cancel-ready",15_000); await writeFile(cancellationFile,`${JSON.stringify({version:1,workerId,runId})}\n`); }
    const [code,,stderr]=await Promise.all([new Promise<number|null>((resolve,reject)=>{host.once("error",reject);host.once("exit",resolve)}),collectStream(host.stdout),collectStream(host.stderr)]); const hostElapsedMs=Date.now()-hostStartedAt;
    const rpc=await readFile(rpcTrace,"utf8"), sbx=await readFile(sbxTrace,"utf8"); assert.match(rpc,/eof/); assert.doesNotMatch(rpc,/signal:/); assert.equal((rpc.match(/^in:get_state:/gm) ?? []).length,scenario === "acp-legacy-state" ? 0 : 1,`${scenario} must use get_state only for startup identity`);
    if(scenario==="acp-legacy-state"){assert.notEqual(code,0);assert.match(rpc,/checked:acp-legacy-state-rejected:Host handler failed/);assert.equal(existsSync(resultFile),false,"attested ACP workers cannot omit delegate accounting through legacy state");}
    if(scenario==="active-delegate"){ assert.notEqual(code,0);assert.match(rpc,/checked:active-delegate-rejected:Host handler failed/);assert.equal(existsSync(resultFile),false,"the host refuses typed handoff while ACP delegation is active");}
    if(scenario==="unresolved-delegate"){assert.notEqual(code,0);assert.match(stderr,/settled with 1 unresolved ACP delegate ownership record\(s\) and no worker_result_submit/);assert.match(rpc,/checked:unresolved-delegate-settled/);assert.equal(existsSync(resultFile),false);assert.equal(existsSync(settledFile),false);assert.ok(hostElapsedMs>=4_500&&hostElapsedMs<20_000,`unresolved delegate grace was not bounded: ${hostElapsedMs}ms`);assert.doesNotMatch(sbx,/^stop /m);}
    if(scenario==="delegate-recovered"){assert.equal(code,0,stderr);assert.equal(JSON.parse(await readFile(resultFile,"utf8")).result.outcome,"completed");assert.equal(existsSync(settledFile),true);assert.match(rpc,/delegate-state:1:0:open:idle[\s\S]*delegate-state:2:1:open:active[\s\S]*delegate-state:3:0:submitting:active[\s\S]*delegate-state:4:0:accepted:idle[\s\S]*checked:delegate-recovered/);}
    if(scenario==="missing"){assert.notEqual(code,0);assert.match(stderr,/without worker_result_submit/);assert.doesNotMatch(sbx,/^stop /m);}
    if(scenario==="provider-error"){assert.notEqual(code,0);assert.match(stderr,/PRIMARY_PROVIDER_RUNTIME_FAILURE/);assert.doesNotMatch(stderr,/without worker_result_submit/);assert.doesNotMatch(sbx,/^stop /m);}
    if(scenario==="recovered-provider-error"){assert.notEqual(code,0);assert.match(stderr,/without worker_result_submit/);assert.doesNotMatch(stderr,/STALE_PROVIDER_RUNTIME_FAILURE/);assert.doesNotMatch(sbx,/^stop /m);}
    if(scenario==="latest-provider-error"){assert.notEqual(code,0);assert.match(stderr,/LATEST_PROVIDER_RUNTIME_FAILURE/);assert.doesNotMatch(stderr,/STALE_PROVIDER_RUNTIME_FAILURE/);assert.doesNotMatch(stderr,/without worker_result_submit/);assert.doesNotMatch(sbx,/^stop /m);}
    if(scenario==="review-missing"){assert.notEqual(code,0);assert.match(stderr,/without worker_result_submit/);assert.match(rpc,/review-missing-prompt:1/);assert.match(rpc,/review-missing-prompt:2/);assert.doesNotMatch(rpc,/review-missing-prompt:3/);assert.doesNotMatch(sbx,/^stop /m);}
    if(scenario==="review-repair"){assert.equal(code,0,stderr);assert.equal(JSON.parse(await readFile(resultFile,"utf8")).result.outcome,"approve");assert.match(rpc,/checked:review-repair/);}
    if(scenario==="delayed-settled"){assert.equal(code,0,stderr);assert.ok(rpc.indexOf("provisional-agent-end")>=0 && rpc.indexOf("provisional-agent-end")<rpc.indexOf("authoritative-agent-settled") && rpc.indexOf("authoritative-agent-settled")<rpc.indexOf("eof"),"agent_end must remain provisional until agent_settled");}
    if(scenario==="settled-before-state"){assert.equal(code,0,stderr);assert.ok(rpc.indexOf("authoritative-agent-settled-before-accepted-state")>=0 && rpc.indexOf("authoritative-agent-settled-before-accepted-state")<rpc.indexOf("accepted-state-after-agent-settled") && rpc.indexOf("accepted-state-after-agent-settled")<rpc.indexOf("eof"),"agent_settled must still wait for accepted typed state");}
    if(scenario==="ignore-eof"){assert.equal(existsSync(settledFile),true);assert.match(sbx,/^stop /m);assert.match(sbx,/stop:settled=yes/);assert.ok(rpc.indexOf("eof")>=0 && rpc.indexOf("eof")<rpc.indexOf("sbx-stop"));}
    if(scenario==="cancel" || scenario==="cancel-mutation" || scenario==="cancel-result"){assert.notEqual(code,0);assert.doesNotMatch(sbx,/^stop /m);if(scenario==="cancel-mutation")assert.match(rpc,/mutation-response:success/);assert.ok(rpc.indexOf("mutation-response:success")<rpc.indexOf("eof"));if(scenario==="cancel-result"){assert.equal(existsSync(resultFile),true);assert.equal(JSON.parse(await readFile(resultFile,"utf8")).result.outcome,"completed");}}
    if(scenario==="ordering"){assert.equal(code,0,stderr);for(const label of ["state-before-hello-rejected","mismatched-hello-rejected","duplicate-hello-rejected","state-additional-field-rejected","legacy-state-accepted","state-sequence-replay-rejected"])assert.match(rpc,new RegExp(`checked:${label}`));}
    if(scenario.startsWith("outcome-")){assert.equal(code,0,stderr);assert.equal(JSON.parse(await readFile(resultFile,"utf8")).result.outcome,scenario.slice(8));assert.match(rpc,new RegExp(`checked:${scenario}`));}
  });
});
async function waitForText(file:string,text:string,timeout:number){const start=Date.now();while(Date.now()-start<timeout){try{if((await readFile(file,"utf8")).includes(text))return;}catch{}await new Promise((resolve)=>setTimeout(resolve,20));}throw new Error(`Timed out waiting for ${text} in ${file}`);}

const capablePaths = [...extensionPaths, MANAGED_PERSONAL_AGY_ADAPTER_PATH];
const embeddedFields = { protocolVersion: 1, stagedLockSha256: "e".repeat(64), piRevision: revisions.pi, profileRevision: revisions.profile, piToolsRevision: revisions.piTools, piDocparserRevision: revisions.piDocparser, resourceManifestSha256: "c".repeat(64) };
const capableRuntimeJson = packagingEmbeddedRuntime({ ...embeddedFields, extensionPaths: capablePaths }, true);
function capableRelease(base: WorkerSandboxRelease, capabilities: unknown = { agy: packagingReleaseCapability() }): WorkerSandboxRelease {
  return { ...base, guest: { ...base.guest, extensionPaths: capablePaths, runtimeProvenanceSha256: createHash("sha256").update(capableRuntimeJson).digest("hex"), capabilities } } as WorkerSandboxRelease;
}
const planCapable = (workerRoot: string, codeRoot: string, value: WorkerSandboxRelease) => planWorkerSandbox({ workerId: "worker_20260101000000_aaaaaaaa", runId: "run_20260101000000_bbbbbbbb", creationNonce: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", workerRoot, codeRoot, mounts: [], release: value });

test("Sandbox planning carries the exact validated agy capability and refuses malformed capability releases", async () => temp(async (root) => {
  const workerRoot = path.join(root, "worker"); const codeRoot = path.join(root, "Code"); await mkdir(workerRoot); await mkdir(codeRoot);
  const legacy = planCapable(workerRoot, codeRoot, release);
  assert.equal(Object.hasOwn(legacy, "capabilities"), false, "capability-absent default release plans unchanged");
  const capable = planCapable(workerRoot, codeRoot, capableRelease(release));
  assert.deepEqual(capable.capabilities, { agy: packagingReleaseCapability() });
  assert.deepEqual(capable.extensionPaths, capablePaths);
  const { capabilityManifestSha256: _m, nativePackageLockSha256: _n, installedPackageLockSha256: _i, ...baseOnly } = packagingReleaseCapability();
  for (const [label, capabilities, error] of [
    ["base-only", { agy: baseOnly }, /three evidence digests/],
    ["wrong nested package", { agy: { ...packagingReleaseCapability(), nativePackages: ["bubblewrap"] } }, /nativePackages does not match/],
    ["extra capability", { agy: packagingReleaseCapability(), other: {} }, /exactly agy/]
  ] as const) assert.throws(() => planCapable(workerRoot, codeRoot, capableRelease(release, capabilities)), error, label);
  assert.throws(() => planCapable(workerRoot, codeRoot, { ...release, guest: { ...release.guest, extensionPaths: capablePaths } }), /without an exact agy capability record/, "adapter alone is not a capable release");
  assert.throws(() => assertWorkerSandboxReference({ ...capable, capabilities: { agy: { ...packagingReleaseCapability(), installedPackageLockSha256: "x" } } } as any), /SHA-256 digest/);
  assert.throws(() => assertWorkerSandboxReference({ ...capable, extensionPaths }), /adapter attested exactly once and last/);
  const reordered = { agy: Object.fromEntries(Object.entries(packagingReleaseCapability()).reverse()) };
  assert.throws(() => assertWorkerSandboxReference({ ...capable, capabilities: reordered as any }), /not the exact validated release record/);
}));

test("embedded runtime provenance must equal the existing fields plus exactly the BASE capability object", async () => temp(async (root) => {
  const workerRoot = path.join(root, "worker"); const codeRoot = path.join(root, "Code"); await mkdir(workerRoot); await mkdir(codeRoot);
  const legacy = planCapable(workerRoot, codeRoot, release);
  const capable = planCapable(workerRoot, codeRoot, capableRelease(release));
  assert.doesNotThrow(() => assertEmbeddedRuntimeProvenance(legacy, runtimeJson));
  assert.doesNotThrow(() => assertEmbeddedRuntimeProvenance(capable, capableRuntimeJson));
  assert.equal(JSON.stringify(expectedEmbeddedRuntimeProvenance(capable)), capableRuntimeJson, "byte-identical to the packaging's embedded text");
  const embedded = JSON.parse(capableRuntimeJson);
  const drift = (mutate: (value: any) => void) => { const value = structuredClone(embedded); mutate(value); return JSON.stringify(value); };
  for (const [label, text] of [
    ["capable image without capabilities", JSON.stringify({ ...embeddedFields, extensionPaths: capablePaths })],
    ["release evidence in the embedded record", drift((value) => { value.capabilities.agy = packagingReleaseCapability(); })],
    ["drifted nested package", drift((value) => { value.capabilities.agy.nativePackages.push("libsecret-tools"); })],
    ["drifted binary digest", drift((value) => { value.capabilities.agy.sha256 = "0".repeat(64); })],
    ["missing nested field", drift((value) => { delete value.capabilities.agy.requiredTools; })],
    ["extra capability", drift((value) => { value.capabilities.other = {}; })],
    ["reordered capability keys", drift((value) => { value.capabilities.agy = Object.fromEntries(Object.entries(value.capabilities.agy).reverse()); })],
    ["capability before extension paths", JSON.stringify({ ...embeddedFields, capabilities: embedded.capabilities, extensionPaths: capablePaths })],
    ["not JSON", "{"]
  ] as const) assert.throws(() => assertEmbeddedRuntimeProvenance(capable, text), /embedded runtime provenance/, label);
  assert.throws(() => assertEmbeddedRuntimeProvenance(legacy, packagingEmbeddedRuntime({ ...embeddedFields, extensionPaths }, true)), /does not match the approved release/, "legacy release cannot accept a capable image");
}));

test("Sandbox creation observes a packaging-shaped capable image and refuses embedded capability drift", async () => temp(async (root) => {
  const workerRoot = path.join(root, "worker"); const codeRoot = path.join(root, "Code"); await mkdir(workerRoot); await mkdir(codeRoot);
  const runtimeFile = path.join(root, "embedded-runtime.json"); const state = path.join(root, "state");
  const fake = path.join(root, "sbx"); await writeFile(fake, `#!/bin/sh
if [ "$1" = version ]; then printf 'sbx version v0.49.1 c5b19951af121b439800029695f88bf1139a0b0b\n'
elif [ "$1 $2" = "template load" ]; then :
elif [ "$1" = create ]; then printf '%s\n' "$3" > ${JSON.stringify(state)}
elif [ "$1" = inspect ]; then printf '{"name":"%s","id":"sandbox-id-1234","status":"running"}\n' "$2"
elif [ "$1" = exec ] && printf '%s\n' "$*" | grep -q PI_WORKER_RUNTIME_ROOT_V1; then printf 'PI_WORKER_RUNTIME_ROOT_V1\n'
elif [ "$1" = exec ]; then printf 'platform=${resolveWorkerSandboxPlatform()}\ncpu=1\nmemoryBytes=4294967296\nruntime=%s\nresource=%s\n' "$(cat ${JSON.stringify(runtimeFile)})" '${release.guest.resourceManifestSha256}'
elif [ "$1 $2" = "ls --json" ]; then if test -e ${JSON.stringify(state)}; then printf '[{"id":"sandbox-id-1234","name":"%s"}]\n' "$(cat ${JSON.stringify(state)})"; else printf '[]\n'; fi
elif [ "$1" = stop ]; then :
elif [ "$1" = rm ]; then rm -f ${JSON.stringify(state)}
else exit 64
fi
`); await chmod(fake, 0o755);
  const exact = capableRelease(await releaseWithExactKit(root));
  const planned = planCapable(workerRoot, codeRoot, exact);
  await writeFile(runtimeFile, capableRuntimeJson);
  const created = await createWorkerSandboxAsync(fake, planned);
  assert.deepEqual(created.capabilities, { agy: packagingReleaseCapability() }, "observation retains the exact release capability");
  assert.equal(created.observedRuntimeSha256, exact.guest.runtimeProvenanceSha256);
  assert.deepEqual(workerRuntimeProvenance(created).capabilities, { agy: packagingReleaseCapability() });
  await settleWorkerSandboxAsync(fake, created);
  const embedded = JSON.parse(capableRuntimeJson); embedded.capabilities.agy.requiredTools = ["agy"];
  await writeFile(runtimeFile, JSON.stringify(embedded));
  await assert.rejects(createWorkerSandboxAsync(fake, planned), /embedded runtime provenance does not match the approved release/);
  await writeFile(runtimeFile, JSON.stringify({ ...embeddedFields, extensionPaths: capablePaths }));
  await assert.rejects(createWorkerSandboxAsync(fake, planned), /embedded runtime provenance does not match the approved release/, "base-only drift: image without the capability");
}));

test("spawned supervisor requires exact capability echo in the runtime hello and refuses missing, extra, and drifted fields", async () => {
  const capability = packagingReleaseCapability();
  const cases = [
    { name: "capable", scenario: "outcome-completed", paths: capablePaths, config: { agy: capability }, hello: { agy: capability } },
    { name: "drift", scenario: "hello-rejected-drift", paths: capablePaths, config: { agy: capability }, hello: { agy: { ...capability, installedPackageLockSha256: "0".repeat(64) } } },
    { name: "missing", scenario: "hello-rejected-missing", paths: capablePaths, config: { agy: capability }, hello: undefined },
    { name: "extra", scenario: "hello-rejected-extra", paths: extensionPaths, config: undefined, hello: { agy: capability } },
    { name: "malformed config", scenario: "outcome-completed", paths: capablePaths, config: { agy: { ...capability, nativePackages: [] } }, hello: { agy: capability } }
  ];
  for (const entry of cases) await temp(async (root) => {
    const workerId = "worker_20260101000000_aaaaaaaa", runId = "run_20260101000000_bbbbbbbb", sessionId = `session-capability-${entry.name.replaceAll(" ", "-")}`;
    const workerRoot = path.join(root, "worker"), workspaceRoot = path.join(workerRoot, "workspace"), sessionDir = path.join(workerRoot, "session"), runDir = path.join(root, "supervision", runId);
    await mkdir(workspaceRoot, { recursive: true }); await mkdir(sessionDir, { recursive: true }); await mkdir(path.join(workerRoot, "async-shell")); await mkdir(runDir, { recursive: true });
    const sessionFile = path.join(sessionDir, "session.jsonl"); await writeFile(sessionFile, `${JSON.stringify({ type: "session", id: sessionId, cwd: workspaceRoot })}\n`);
    const rpcTrace = path.join(root, "rpc.trace"), fakeSbx = path.join(root, "sbx"), fakeRpc = path.resolve("tests/fixtures/worker-sandbox-rpc-fixture.mjs");
    await writeFile(fakeSbx, `#!/bin/sh\nif [ "$1" = exec ]; then while [ "$1" != env ]; do shift; done; shift; while echo "$1" | grep -q '='; do export "$1"; shift; done; shift; exec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeRpc)} "$@"; fi\nexit 0\n`); await chmod(fakeSbx, 0o755);
    const beadsDir = path.join(root, "beads"), fakeBd = path.join(root, "bd"); await mkdir(beadsDir); await writeFile(fakeBd, "#!/bin/sh\nprintf '[]'\n"); await chmod(fakeBd, 0o755);
    const base = { protocolVersion: 1, sandboxName: "pi-capability-case", creationNonce: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", piRevision: "1".repeat(40), profileRevision: "2".repeat(40), piToolsRevision: "3".repeat(40), piDocparserRevision: "4".repeat(40), stagedLockSha256: "e".repeat(64), resourceManifestSha256: "a".repeat(64), runtimeProvenanceSha256: "e".repeat(64), imageDigest: "b".repeat(64), kitSha256: "c".repeat(64), sbxVersion: "v0.49.1", sbxBuildCommit: "c5b19951af121b439800029695f88bf1139a0b0b", inspectEvidenceSha256: "f".repeat(64), sbxVersionEvidenceSha256: "9".repeat(64), extensionPaths: entry.paths, observedSandboxId: "sandbox-id-1234", observedRuntimeSha256: "d".repeat(64) };
    const configProvenance = { ...base, ...(entry.config ? { capabilities: entry.config } : {}) };
    const helloProvenance = { ...base, ...(entry.hello ? { capabilities: entry.hello } : {}) };
    const sandbox = { kind: "docker-sandbox", sandboxName: base.sandboxName, creationNonce: base.creationNonce, workingDirectory: workspaceRoot, workspaceRoot, rpcLauncher: "/opt/pi-worker/launch.mjs" };
    const launchManifestFile = path.join(runDir, "launch.json"), launchText = `${JSON.stringify({ version: 1, sbxPath: fakeSbx, sandbox, guestEnvironment: { FAKE_TRACE: rpcTrace, FAKE_SCENARIO: entry.scenario, FAKE_WORKER_IDENTITY: JSON.stringify({ workerId, runId, role: "work", sessionId, ...helloProvenance }) } })}\n`; await writeFile(launchManifestFile, launchText);
    const resultFile = path.join(runDir, "result.json"), settledFile = path.join(runDir, "settled.json"), helloFile = path.join(runDir, "hello.json"), authorizationFile = path.join(runDir, "authorization.json"), configFile = path.join(runDir, "host.json");
    await writeFile(authorizationFile, `${JSON.stringify({ version: 2, workerId, runId, processNonce: "process-nonce", sandboxName: sandbox.sandboxName, creationNonce: sandbox.creationNonce })}\n`);
    const config = { version: 2, backend: "docker-sandbox", workerId, runId, role: "work", sessionId, sessionFile, sessionDir, workerRoot, workspaceRoot, supervisionRoot: runDir, asyncJobRoot: path.join(workerRoot, "async-shell"), taskIds: ["personal-test"], resultFile, settledFile, helloFile, stateFile: path.join(runDir, "state.json"), processFile: path.join(runDir, "process.json"), processNonce: "process-nonce", hostConfigFile: configFile, cancellationFile: path.join(runDir, "cancel-request.json"), authorizationFile, launchManifestFile, launchManifestSha256: createHash("sha256").update(launchText).digest("hex"), prompt: "capability probe", sandbox, sandboxShimPath: path.resolve("scripts/worker-sbx-rpc.mjs"), sbxPath: fakeSbx, runtimeProvenance: configProvenance, rpcArgs: ["--session", sessionFile], timeoutMs: 15_000 };
    await writeFile(configFile, `${JSON.stringify(config)}\n`);
    const host = spawn(process.execPath, [path.resolve("scripts/worker-host.mjs"), configFile], { cwd: workspaceRoot, env: { ...process.env, PI_WORKER_JOB_TOKEN: `job-capability-${entry.name.replaceAll(" ", "-")}`, PI_WORKER_ID: workerId, PI_WORKER_RUN_ID: runId, PI_WORKER_RESULT_FILE: resultFile, PI_WORKER_WORKSPACE_ROOT: workspaceRoot, PI_WORKER_STATE_ROOT: workerRoot, PI_WORKER_SUPERVISION_ROOT: runDir, PI_WORKER_ASYNC_JOB_ROOT: path.join(workerRoot, "async-shell"), PI_WORKER_TASK_IDS: JSON.stringify(["personal-test"]), PI_WORKER_ROLE: "work", PI_WORKER_BD_PATH: fakeBd, PI_WORKER_BEADS_ROUTE: JSON.stringify({ prefix: "personal", path: beadsDir, databasePath: path.join(beadsDir, "db") }), BEADS_DIR: beadsDir, PI_WORKER_AUTHORIZATION_FILE: authorizationFile, PI_WORKER_PROCESS_NONCE: "process-nonce" }, stdio: ["ignore", "pipe", "pipe"] });
    const [code, , stderr] = await Promise.all([new Promise<number | null>((resolve, reject) => { host.once("error", reject); host.once("exit", resolve); }), collectStream(host.stdout), collectStream(host.stderr)]);
    const rpc = existsSync(rpcTrace) ? await readFile(rpcTrace, "utf8") : "";
    if (entry.name === "capable") {
      assert.equal(code, 0, `${stderr}\n${rpc}`); assert.equal(existsSync(settledFile), true);
      assert.deepEqual(JSON.parse(await readFile(helloFile, "utf8")).capabilities, { agy: capability }, "the exact validated capability is accepted and retained in the hello");
    } else if (entry.name === "malformed config") {
      assert.notEqual(code, 0); assert.match(stderr, /nativePackages does not match/); assert.equal(rpc, "", "a malformed configured capability never starts the guest");
    } else {
      assert.notEqual(code, 0, entry.name); assert.equal(existsSync(helloFile), false, entry.name); assert.equal(existsSync(resultFile), false, entry.name);
      // The guest only sees the generic host failure; the identical exact-capability case above is the control.
      assert.match(rpc, new RegExp(`checked:${entry.scenario}:Host handler failed`), `${entry.name}: ${stderr}`);
      assert.doesNotMatch(rpc, /in:prompt:/, `${entry.name} never receives a prompt`);
    }
  });
});

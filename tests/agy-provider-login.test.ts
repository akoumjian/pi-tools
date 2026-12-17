import { readAgyAccounts, readAgyLoginConfig, selectAgyAccount } from "../extensions/_shared/agy-accounts.js";
import { assertWorkerAgySession, bindWorkerAgySession } from "../extensions/worker/agy-primary-settings.js";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const entry = path.resolve("scripts/agy-provider-login.mjs");
const { sealAgyProviderLogin, waitForEnrollmentExit } = await import(pathToFileURL(entry).href) as {
  sealAgyProviderLogin(agentDir: string, work: string, agy: string, bwrap: string, name?: string): string;
  waitForEnrollmentExit(child: ChildProcess): Promise<[number | null, NodeJS.Signals | null]>;
};

async function fixture(root: string) {
  const work = path.join(root, "work");
  const agent = path.join(root, "agent");
  const home = path.join(work, "home");
  const keyring = path.join(home, ".local/share/keyrings");
  const cli = path.join(home, ".gemini/antigravity-cli");
  await mkdir(agent, { mode: 0o700 });
  await mkdir(keyring, { mode: 0o700, recursive: true });
  await mkdir(cli, { mode: 0o700, recursive: true });
  await writeFile(path.join(work, "unlock"), "synthetic-unlock", { mode: 0o400 });
  await writeFile(path.join(keyring, "login.keyring"), "synthetic-keyring", { mode: 0o400 });
  return { agent, work, cli };
}

test("official enrollment sealing publishes only a private reference and never replaces a login", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agy-enrollment-fixture-"));
  try {
    const { agent, work, cli } = await fixture(root);
    await chmod(agent, 0o775);
    const external = path.join(root, "not-in-profile");
    await writeFile(external, "synthetic-outside-fixture");
    await symlink(external, path.join(cli, "ignored-link"));
    await writeFile(path.join(cli, "state.json"), "{}", { mode: 0o400 });
    const source = sealAgyProviderLogin(agent, work, "/example/agy", "/example/bwrap");
    const config = path.join(agent, "agy-primary.json");
    assert.equal((await lstat(agent)).mode & 0o777, 0o775);
    assert.equal((await lstat(source)).mode & 0o777, 0o700);
    assert.equal((await lstat(config)).mode & 0o777, 0o600);
    assert.deepEqual(readAgyLoginConfig(config), { version: 1, agy: "/example/agy", bwrap: "/example/bwrap", credentialSource: source });
    assert.deepEqual(await readdir(path.join(source, "antigravity-cli")), ["state.json"]);
    assert.equal((await lstat(path.join(source, "keyring/login.keyring"))).mode & 0o777, 0o400);
    assert.throws(() => sealAgyProviderLogin(agent, work, "/example/agy", "/example/bwrap"), /not replaced/);
    assert.equal((await readdir(agent)).length, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("group write is allowed only on the Pi directory, not on enrollment inputs", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agy-enrollment-modes-"));
  try {
    const { agent, work, cli } = await fixture(root);
    await writeFile(path.join(cli, "state.json"), "{}", { mode: 0o400 });
    const seal = () => sealAgyProviderLogin(agent, work, "/example/agy", "/example/bwrap");
    await chmod(agent, 0o777);
    assert.throws(seal, /world write/);
    await chmod(agent, 0o775);
    await chmod(path.join(work, "unlock"), 0o620);
    assert.throws(seal, /private and canonical/);
    assert.deepEqual(await readdir(agent), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("enrollment waits for the reported init to exit after the launcher returns", { skip: process.platform !== "linux" }, async () => {
  const init = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
  const initExit = once(init, "exit");
  try {
    const launcher = spawn(process.execPath, ["-e", `const fs = require('node:fs');
      fs.writeSync(3, ${JSON.stringify(JSON.stringify({ "child-pid": init.pid }))}); fs.closeSync(3);
      const start = Buffer.alloc(6);
      process.exit(fs.readSync(4, start) === start.length && start.toString() === 'start\\n' ? 0 : 1);`], {
      stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
    });
    let settled = false;
    const handback = waitForEnrollmentExit(launcher).then(result => { settled = true; return result; });
    assert.deepEqual(await once(launcher, "exit"), [0, null]);
    await nextTurn(); // Let exit-only promise continuations settle before asserting.
    assert.equal(settled, false);
    init.stdin.end();
    assert.deepEqual(await handback, [0, null]);
    assert.deepEqual(await initExit, [0, null]);
  } finally {
    if (init.exitCode === null && init.signalCode === null) init.kill();
    await initExit;
  }
});

test("malformed enrollment startup info fails without starting the UI and reaps its launcher", { skip: process.platform !== "linux" }, async () => {
  const launcher = spawn(process.execPath, ["-e", `const fs = require('node:fs');
    fs.writeSync(3, 'not-json'); fs.closeSync(3);
    // Stand-in for an owned launcher awaiting admission. The helper must stop it.
    process.stdin.resume();`], { stdio: ["pipe", "ignore", "ignore", "pipe", "pipe"] });
  const exit = once(launcher, "exit");
  try {
    await assert.rejects(waitForEnrollmentExit(launcher), SyntaxError);
    assert.equal(launcher.signalCode, "SIGKILL");
  } finally {
    launcher.stdin?.end();
    await exit;
  }
});

test("empty CLI state and non-interactive invocation enroll nothing", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agy-enrollment-empty-"));
  try {
    const { agent, work } = await fixture(root);
    assert.throws(() => sealAgyProviderLogin(agent, work, "/example/agy", "/example/bwrap"), /did not save/);
    const child = spawnSync(process.execPath, [entry, agent], { encoding: "utf8", env: {}, timeout: 3000 });
    assert.equal(child.status, 1, child.stderr);
    assert.deepEqual(await readdir(agent), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});


test("a legacy login remains personal, adding work never redirects it, and logout is reversible", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agy-named-"));
  try {
    const { agent, work, cli } = await fixture(root);
    await writeFile(path.join(cli, "state.json"), "{}", { mode: 0o400 });
    const file = path.join(agent, "agy-primary.json");
    const old = { version: 1, agy: "/example/agy", credentialSource: "/synthetic/original" };
    await writeFile(file, JSON.stringify(old), { mode: 0o600 });
    assert.equal(readAgyAccounts(file).active, "personal");
    assert.equal(await readFile(file, "utf8"), JSON.stringify(old));
    const add = (name: string) => sealAgyProviderLogin(agent, work, "/example/agy", "/example/bwrap", name);
    for (const invalid of ["../work", "__proto__", "constructor", "foo@email.org", "", "a".repeat(33)]) assert.throws(() => add(invalid));
    const second = add("work");
    assert.deepEqual(readAgyLoginConfig(file), old);
    assert.throws(() => add("work"), /not replaced/);
    assert.throws(() => selectAgyAccount(file, "personal", "missing"));
    selectAgyAccount(file, "personal", "work");
    assert.equal(readAgyLoginConfig(file)?.credentialSource, second);
    assert.throws(() => selectAgyAccount(file, "personal", null), /another window/);
    selectAgyAccount(file, "work", null);
    assert.equal(readAgyLoginConfig(file), undefined);
    assert.deepEqual(Object.keys(readAgyAccounts(file).accounts), ["personal", "work"]);
    selectAgyAccount(file, null, "personal");
    assert.deepEqual(readAgyLoginConfig(file), old);
    assert.equal((await lstat(file)).mode & 0o777, 0o600);
    assert.doesNotMatch(await readFile(file, "utf8"), /synthetic-keyring|synthetic-unlock/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("worker sessions cannot silently cross agy enrollments", () => {
  bindWorkerAgySession("session", "first");
  assertWorkerAgySession("session", "first", "first");
  assert.throws(() => assertWorkerAgySession("session", "second"), /changed/);
  bindWorkerAgySession("session", "second");
  assert.throws(() => assertWorkerAgySession("session", "second", "first"), /original/);
  bindWorkerAgySession("session", undefined);
  assert.throws(() => assertWorkerAgySession("session", "second"), /changed/);
});

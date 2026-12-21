import path from "node:path";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { readAgyAccounts } from "../_shared/agy-accounts.js";
import type { WorkerAgyBinding } from "../_shared/agy-primary-route.js";
export { readAgyLoginConfig } from "../_shared/agy-accounts.js";
import { inspectManagedPersonalAgyLiveSource } from "./agy-personal.js";

export function workerAgyLogin(agentDir: string) {
  return workerAgyAccount(agentDir)?.source;
}

export function workerAgyAccount(agentDir: string) {
  const { active, accounts } = readAgyAccounts(path.join(agentDir, "agy-primary.json"));
  const config = active && accounts[active];
  if (!config) return undefined;
  if (path.dirname(config.credentialSource) !== realpathSync(agentDir) || !/^agy-login\.[a-zA-Z0-9]{6}$/.test(path.basename(config.credentialSource))) {
    throw new Error("Worker agy requires a dedicated /agy:login enrollment.");
  }
  return { active, source: inspectManagedPersonalAgyLiveSource(config.credentialSource) };
}

/** The whole guest root is mounted writable. Never attach a retained store to a
 * different route, session or trial, even before launching the guest adapter. */
export function checkWorkerAgyMount(root: string, sessionId: string, binding?: WorkerAgyBinding) {
  const store = path.join(root, "agy-sessions");
  const attrs = lstatSync(store, { throwIfNoEntry: false });
  if (!attrs) return; // A resume with missing state must also fail in the guest, never initialize.
  const safe = (dir: string) => {
    const stat = lstatSync(dir);
    return stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o777) === 0o700 && realpathSync(dir) === dir;
  };
  const exact = (dir: string, expected: string[]) => {
    if (!safe(dir)) return false;
    const names = readdirSync(dir).sort();
    return names.length === expected.length && names.every((name, index) => name === expected[index]);
  };
  if (!binding || binding.initial || !/^[a-f0-9]{64}$/.test(binding.identity) || !/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId) ||
      !exact(store, [".owners", binding.identity]) || !safe(path.join(store, ".owners")) ||
      !exact(path.join(store, binding.identity), [sessionId]) || !safe(path.join(store, binding.identity, sessionId))) {
    throw new Error("Cannot mount private agy state for this worker selection. Inspect previous actions and use a new worker.");
  }
}

// The host provider and worker extension can be loaded by separate Jiti instances.
// Only the enrollment fingerprint crosses that boundary, never login material.
const key = Symbol.for("@akoumjian/pi-tools/agy-session-enrollment/v1");
const bindings = ((globalThis as typeof globalThis & { [key]?: Map<string, string> })[key] ??= new Map<string, string>());

export function bindWorkerAgySession(sessionId: string, identity: string | undefined) {
  if (identity) bindings.set(sessionId, identity);
  else bindings.delete(sessionId);
}

export function assertWorkerAgySession(sessionId: string, identity: string, previous?: string) {
  if (bindings.get(sessionId) !== identity) throw new Error("The active agy account changed. Refresh the account in this Pi window before launching.");
  if (previous !== undefined && previous !== identity) throw new Error("Switch back to the original agy account before resuming this worker.");
}

import path from "node:path";
import { realpathSync } from "node:fs";
import { readAgyLoginConfig } from "../_shared/agy-accounts.js";
export { readAgyLoginConfig } from "../_shared/agy-accounts.js";
import { inspectManagedPersonalAgyLiveSource } from "./agy-personal.js";

export function workerAgyLogin(agentDir: string) {
  const config = readAgyLoginConfig(path.join(agentDir, "agy-primary.json"));
  if (!config) return undefined;
  if (path.dirname(config.credentialSource) !== realpathSync(agentDir) || !/^agy-login\.[a-zA-Z0-9]{6}$/.test(path.basename(config.credentialSource))) {
    throw new Error("Worker agy requires a dedicated /agy:login enrollment.");
  }
  return inspectManagedPersonalAgyLiveSource(config.credentialSource);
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

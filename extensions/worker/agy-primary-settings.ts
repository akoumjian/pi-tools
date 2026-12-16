import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { inspectManagedPersonalAgyLiveSource } from "./agy-personal.js";

/** Read only the operator's Pi login profile. Never take a path from a project or worker request. */
export function readAgyLoginConfig(configPath: string): { agy: string; bwrap?: string; credentialSource: string } | undefined {
  if (process.platform !== "linux") return undefined;
  let fd: number;
  try { fd = openSync(configPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.uid !== process.getuid?.() || file.nlink !== 1 || (file.mode & 0o077) !== 0 || file.size > 8192) {
      throw new Error("agy-primary.json must be an owner-only ordinary file on Linux.");
    }
    const config = JSON.parse(readFileSync(fd, "utf8"));
    if (config?.version !== 1 || typeof config.agy !== "string" || !path.isAbsolute(config.agy) ||
        typeof config.credentialSource !== "string" || !path.isAbsolute(config.credentialSource) ||
        (config.bwrap !== undefined && (typeof config.bwrap !== "string" || !path.isAbsolute(config.bwrap))) ||
        Object.keys(config).some(key => !["version", "agy", "credentialSource", "bwrap"].includes(key))) {
      throw new Error("agy-primary.json needs version 1 and exact absolute agy and dedicated credentialSource paths.");
    }
    return config;
  } finally { closeSync(fd); }
}

export function workerAgyLogin(agentDir: string) {
  const config = readAgyLoginConfig(path.join(agentDir, "agy-primary.json"));
  if (!config) return undefined;
  if (path.dirname(config.credentialSource) !== realpathSync(agentDir) || !/^agy-login\.[a-zA-Z0-9]{6}$/.test(path.basename(config.credentialSource))) {
    throw new Error("Worker agy requires a dedicated /agy:login enrollment.");
  }
  return inspectManagedPersonalAgyLiveSource(config.credentialSource);
}

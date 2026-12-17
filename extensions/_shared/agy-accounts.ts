import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

// Only references to independent stock CLI seals. No tokens, account identifiers or keyring contents.
export type AgyLogin = { version: 1; agy: string; bwrap?: string; credentialSource: string };
type Accounts = { version: 2; active: string | null; accounts: Record<string, AgyLogin> };
export const DEFAULT_AGY_ACCOUNT = "personal";

export function checkAccountName(name: string): void {
  if (typeof name !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(name) || Object.hasOwn(Object.prototype, name)) {
    throw new Error("Use a short lowercase account label, not an email or a path.");
  }
}

function validateLogin(value: unknown): asserts value is AgyLogin {
  const config = value as Partial<AgyLogin> | null;
  if (config?.version !== 1 || typeof config.agy !== "string" || !path.isAbsolute(config.agy) ||
      typeof config.credentialSource !== "string" || !path.isAbsolute(config.credentialSource) ||
      (config.bwrap !== undefined && (typeof config.bwrap !== "string" || !path.isAbsolute(config.bwrap))) ||
      Object.keys(config).some(key => !["version", "agy", "credentialSource", "bwrap"].includes(key))) {
    throw new Error("Invalid version 1 agy login reference.");
  }
}

export function readAgyAccounts(file: string): Accounts {
  const empty: Accounts = { version: 2, active: null, accounts: {} };
  if (process.platform !== "linux") return empty;
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > 65536) {
      throw new Error("agy-primary.json must be an owner-only, bounded ordinary file.");
    }
    const data = JSON.parse(readFileSync(fd, "utf8"));
    if (data?.version === 1) {
      validateLogin(data);
      return { version: 2, active: DEFAULT_AGY_ACCOUNT, accounts: { [DEFAULT_AGY_ACCOUNT]: data } };
    }
    if (data?.version !== 2 || Object.keys(data).sort().join() !== "accounts,active,version" ||
        !data.accounts || typeof data.accounts !== "object" || Array.isArray(data.accounts) ||
        (data.active !== null && (typeof data.active !== "string" || !Object.hasOwn(data.accounts, data.active)))) {
      throw new Error("Invalid agy account selection.");
    }
    for (const [name, login] of Object.entries(data.accounts)) {
      checkAccountName(name);
      validateLogin(login);
    }
    return data;
  } finally { closeSync(fd); }
}

export function readAgyLoginConfig(file: string): AgyLogin | undefined {
  const { active, accounts } = readAgyAccounts(file);
  return active === null ? undefined : accounts[active];
}

// Short synchronous critical section only. Never hold the lock across an interactive login.
function change(file: string, edit: (state: Accounts) => void): void {
  const dir = path.dirname(file), stat = lstatSync(dir);
  if (process.platform !== "linux" || !stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o002) || realpathSync(dir) !== dir) {
    throw new Error("Invalid Pi user directory.");
  }
  const lock = `${file}.lock`, temp = `${file}.${randomUUID()}`;
  closeSync(openSync(lock, "wx", 0o600));
  let committed = false;
  try {
    const state = readAgyAccounts(file);
    edit(state);
    const text = JSON.stringify(state, null, 2) + "\n";
    if (Buffer.byteLength(text) > 65536) throw new Error("Too many saved accounts.");
    writeFileSync(temp, text, { mode: 0o600, flag: "wx" });
    renameSync(temp, file);
    committed = true;
  } finally {
    // A cleanup error after publication must not make enrollment remove a now-referenced seal.
    if (!committed) { try { unlinkSync(temp); } catch { /* no staged reference */ } }
    try { unlinkSync(lock); } catch { /* leave stale lock fail-closed */ }
  }
}

export function addAgyAccount(file: string, name: string, login: AgyLogin): void {
  checkAccountName(name);
  validateLogin(login);
  change(file, state => {
    if (Object.hasOwn(state.accounts, name)) throw new Error("Existing agy configuration was not replaced.");
    if (!Object.keys(state.accounts).length) state.active = name;
    state.accounts[name] = login;
  });
}

export function selectAgyAccount(file: string, expected: string | null, name: string | null): void {
  if (name !== null) checkAccountName(name);
  change(file, state => {
    if (expected !== state.active) throw new Error("The active agy account changed in another window.");
    if (name !== null && !Object.hasOwn(state.accounts, name)) throw new Error("No such saved agy account.");
    state.active = name;
  });
}

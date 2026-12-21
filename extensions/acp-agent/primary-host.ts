import { geminiCombination, validateAgyPrimaryCombinations, withObservedWindow, type AgyPrimaryCombination } from "./primary-model.js";
import { checkAccountName, DEFAULT_AGY_ACCOUNT, readAgyAccounts, selectAgyAccount } from "../_shared/agy-accounts.js";
import { bindWorkerAgySession } from "../worker/agy-primary-settings.js";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { MANAGED_PERSONAL_AGY_SHA256 } from "../_shared/agy-personal-contract.js";
import { inspectManagedPersonalAgyLiveSource } from "../worker/agy-personal.js";
import { discoverLocalAgy, registerLocalAgyPrimary, type LocalPrimaryInput } from "./primary-local.js";

/** Opt-in host provider. Read operator settings from the Pi user directory, never a project config. */
export default async function hostAgyPrimary(api: ExtensionAPI): Promise<void> {
  if (process.env.PI_WORKER_HOST_RPC === "1") return;
  const agentDir = getAgentDir();
  const configPath = path.join(agentDir, "agy-primary.json");
  let update: ReturnType<typeof registerLocalAgyPrimary> | undefined;
  let enrolled: ReturnType<typeof sealedHost>;
  let sealRejected = false;
  let catalogUnavailable = false;
  let sessionEpoch = 0;
  let currentSessionId: string | undefined;
  function bind() {
    if (currentSessionId) bindWorkerAgySession(currentSessionId, enrolled?.identity);
  }
  function cacheFor(name: string) {
    return path.join(agentDir, name === DEFAULT_AGY_ACCOUNT ? "agy-models.json" : `agy-models.${name}.json`);
  }
  function onContextWindow(id: string, size: number) {
    if (enrolled) recordCatalogWindow(cacheFor(enrolled.name), enrolled.identity, id, size);
  }
  async function load(force: boolean, ctx?: ExtensionCommandContext, target?: string) {
    const epoch = sessionEpoch;
    const state = readAgyAccounts(configPath);
    if (!target && enrolled && enrolled.name !== state.active) throw new Error("Account changed in another window.");
    const name = target ?? state.active;
    if (!name) return false;
    const host = sealedHost(configPath, name);
    if (!host) throw new Error("Missing account.");
    const cache = cacheFor(name);
    const offline = process.env.PI_OFFLINE === "1" || process.argv.includes("--offline");
    let models = force ? undefined : readCatalog(cache, host.identity);
    const discovered = !models;
    if (!models) {
      if (!force && offline) { catalogUnavailable = true; throw new Error("No cached agy catalog in offline mode."); }
      ctx?.ui.notify("Checking available Gemini models with agy…", "info");
      try { models = await discoverLocalAgy(host.verify()); }
      catch (error) { catalogUnavailable = true; throw error; }
      host.verify();
      if (ctx && (epoch !== sessionEpoch || !ctx.isIdle())) throw new Error("Pi became busy during discovery.");
      // Discovery refreshes selectors, not model limits. Carry forward only fresh observations.
      const previous = readCatalog(cache, host.identity);
      models = models.map(model => {
        const old = previous?.find(item => item.id === model.id);
        return old?.windowObservedAt ? withObservedWindow(model, old.contextWindow, old.windowObservedAt) : model;
      });
    }
    const switching = target !== undefined && (target !== state.active || (!!enrolled && enrolled.identity !== host.identity));
    const publish = () => {
      if (epoch !== sessionEpoch || (ctx && !ctx.isIdle())) throw new Error("Pi became busy while closing the previous account.");
      host.verify();
      if (target && target !== state.active) selectAgyAccount(configPath, state.active, target);
      else host.input();
      enrolled = host;
      bind();
    };
    if (update) {
      const replace = switching || enrolled?.identity !== host.identity || enrolled?.name !== host.name;
      models = await update(models, replace ? host.input : undefined,
        switching ? ctx?.sessionManager.getSessionId() : undefined, publish);
    } else {
      publish();
      update = registerLocalAgyPrimary(api, host.input, models, ctx, onContextWindow, () => enrolled?.enrollment);
    }
    catalogUnavailable = false;
    sealRejected = false;
    if (discovered) {
      try { saveCatalog(cache, host.identity, models); }
      catch {
        const message = "Could not cache agy models. This session will use the verified catalog.";
        if (ctx?.hasUI) ctx.ui.notify(message, "warning"); else process.stderr.write(`${message}\n`);
      }
    }
    return true;
  }
  try { await load(false); }
  catch { sealRejected = !catalogUnavailable; }
  api.on("session_start", (_event, ctx) => {
    currentSessionId = ctx.sessionManager.getSessionId();
    bind();
    if (catalogUnavailable) {
      const text = "agy catalog unavailable. Run /agy:refresh while connected to discover your models.";
      if (ctx.hasUI) ctx.ui.notify(text, "warning"); else process.stderr.write(`${text}\n`);
    }
    if (!sealRejected) return;
    if (ctx.hasUI) ctx.ui.notify("Pi rejected the saved agy profile. Use /agy:login for recovery guidance.", "warning");
    else process.stderr.write("Warning: Pi rejected the saved agy profile. Check the selected model; Pi may use another available provider.\n");
  });
  let signingIn = false;
  api.on("session_shutdown", () => {
    sessionEpoch++;
    if (currentSessionId) bindWorkerAgySession(currentSessionId, undefined);
    currentSessionId = undefined;
  });
  api.registerCommand("agy:refresh", {
    description: "Refresh Gemini models and thinking levels from Antigravity without sending a prompt",
    async handler(_args, ctx) {
      if (!ctx.isIdle() || signingIn) return ctx.ui.notify("Wait until Pi is idle.", "warning");
      signingIn = true;
      try {
        ctx.ui.notify(await load(true, ctx) ? "agy models refreshed. Use /model → All or /scoped-models." : "Run /agy:login first.", "info");
      } catch { ctx.ui.notify("Could not refresh. Check /agy:accounts and connectivity. No prompt sent.", "error"); }
      finally { signingIn = false; }
    }
  });
  const commands = {
    accounts: "Manage saved Antigravity accounts",
    login: "Add a dedicated Antigravity login, or choose a saved account",
    switch: "Switch to a saved Antigravity account",
    logout: "Disconnect agy locally without deleting saved logins"
  } as const;
  type Action = keyof typeof commands;
  async function manage(action: Action, args: string, ctx: ExtensionCommandContext) {
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    if (!ctx.isIdle() || signingIn) return ctx.ui.notify("Wait until Pi is idle.", "warning");
    const epoch = sessionEpoch;
    signingIn = true;
    try {
      const state = readAgyAccounts(configPath);
      const names = Object.keys(state.accounts).sort();
      let name = args.trim();
      if (name) {
        try { checkAccountName(name); }
        catch { return ctx.ui.notify("Use a short lowercase label like personal or work (letters, digits, - and _).", "warning"); }
      }
      if (action === "accounts" && name) return ctx.ui.notify("Use /agy:switch <label> to select an account.", "warning");
      if (action === "accounts" || (action === "login" && !name && names.length)) {
        const add = "Add account…", logout = "Disconnect active account";
        const selected = await ctx.ui.select(`Antigravity · active: ${state.active ?? "none"}`, [...names, add, ...(state.active ? [logout] : [])]);
        if (!selected) return;
        if (selected === add) {
          name = (await ctx.ui.input("Account label", "personal or work"))?.trim() ?? "";
          if (!name) return;
          try { checkAccountName(name); }
          catch { return ctx.ui.notify("Invalid account label.", "warning"); }
          action = "login";
        } else if (selected === logout) { action = "logout"; name = ""; }
        else { action = "switch"; name = selected; }
      }
      if (action === "logout") {
        if (!state.active || (name && name !== state.active)) return ctx.ui.notify("That account is not active.", "info");
        if (!await ctx.ui.confirm(`Disconnect ${state.active} from Pi?`, "Saved logins are retained. This does not revoke Google access or stop running workers.")) return;
        if (sessionEpoch !== epoch || !ctx.isIdle()) return;
        const disconnect = () => {
          if (epoch !== sessionEpoch || !ctx.isIdle()) throw new Error("Pi became busy while disconnecting.");
          selectAgyAccount(configPath, state.active, null);
          enrolled = undefined;
          bind();
        };
        if (update) await update([], undefined, undefined, disconnect);
        else disconnect();
        ctx.ui.notify("agy disconnected. Use /agy:switch to reconnect a saved account.", "info");
        return;
      }
      if (action === "switch" && !name) {
        if (!names.length) return ctx.ui.notify("No saved accounts. Use /agy:login first.", "info");
        name = await ctx.ui.select(`Switch agy · active: ${state.active ?? "none"}`, names) ?? "";
        if (!name) return;
      }
      name ||= DEFAULT_AGY_ACCOUNT;
      const exists = Object.hasOwn(state.accounts, name);
      if (!exists && action === "switch") return ctx.ui.notify("Unknown account. Use /agy:accounts.", "warning");
      if (name === state.active && enrolled?.name === name) return ctx.ui.notify(`agy: ${name} is already active.`, "info");
      if (!exists && (name !== DEFAULT_AGY_ACCOUNT || names.length > 0)) {
        if (!await ctx.ui.confirm(`Add agy account ${name}?`, "Use an authorized account. Selected workers can read this login. A label does not enable Enterprise SSO or enforce billing limits.")) return;
      }
      if (sessionEpoch !== epoch || !ctx.isIdle()) return;
      if (!exists && !await runStockEnrollment(ctx, agentDir, name)) {
        ctx.ui.notify("agy sign-in stopped or did not complete. No existing configuration was replaced.", "warning");
        return;
      }
      if (sessionEpoch !== epoch || !ctx.isIdle()) return;
      const latest = readAgyAccounts(configPath);
      if (!Object.hasOwn(latest.accounts, name)) throw new Error("Account was not saved.");
      if (latest.active !== name || (enrolled && enrolled.name !== name)) {
        if (!await ctx.ui.confirm(`Switch agy to ${name}?`, "This changes the account for new workers and Pi sessions. The next agy turn can send this conversation to that account. Use a fresh session to keep histories separate.")) {
          if (!exists) ctx.ui.notify(`Saved ${name} without switching.`, "info");
          return;
        }
      }
      if (sessionEpoch !== epoch || !ctx.isIdle()) return;
      if (readAgyAccounts(configPath).active !== latest.active) return ctx.ui.notify("Account changed in another window. Reopen /agy:accounts.", "warning");
      await load(!exists, ctx, name);
      ctx.ui.notify(`agy: ${name} active. Use /model → All or /scoped-models.`, "info");
    } catch {
      ctx.ui.notify("Could not finish the agy account transition. Check /agy:accounts. If the previous session could not close cleanly, review its effects and switch in a fresh Pi session.", "error");
    } finally { signingIn = false; }
  }
  for (const action of Object.keys(commands) as Action[]) {
    api.registerCommand(`agy:${action}`, { description: commands[action], handler: (args, ctx) => manage(action, args, ctx) });
  }
}

async function runStockEnrollment(ctx: ExtensionCommandContext, agentDir: string, name: string): Promise<boolean> {
  return ctx.ui.custom<boolean>((tui, _theme, _keys, done) => {
    setImmediate(() => {
      void (async () => {
        let success = false;
        // In cooked mode the terminal sends these signals to Pi and its foreground child.
        // Keep Pi alive for teardown; the login process still receives the signals itself.
        const keepPiAlive = () => {};
        process.on("SIGINT", keepPiAlive);
        process.on("SIGQUIT", keepPiAlive);
        try {
          tui.stop();
          const entry = fileURLToPath(new URL("../../scripts/agy-provider-login.mjs", import.meta.url));
          const child = spawn(process.execPath, [entry, agentDir, "/usr/local/bin/agy", "/usr/bin/bwrap", name], {
            cwd: ctx.cwd, stdio: "inherit",
            env: { PATH: "/usr/bin:/bin", TERM: process.env.TERM ?? "xterm-256color" }
          });
          const [code] = await once(child, "exit");
          success = code === 0;
        } catch { /* Stock sign-in is not routed through the Pi transcript. */ }
        finally {
          try {
            tui.start();
            tui.requestRender(true);
          } catch { success = false; }
          finally {
            process.off("SIGINT", keepPiAlive);
            process.off("SIGQUIT", keepPiAlive);
            done(success);
          }
        }
      })();
    });
    return { render: () => [], invalidate() {} };
  }, { blocked: { kind: "auth", message: "Official Antigravity sign-in" } });
}

function sealedHost(configPath: string, name: string) {
  const config = readAgyAccounts(configPath).accounts[name];
  if (!config) return undefined;
  const agy = realpathSync(config.agy);
  const before = verifyStockAgy(agy);
  const bwrap = realpathSync(config.bwrap ?? "/usr/bin/bwrap");
  const launcher = lstatSync(bwrap);
  if (!launcher.isFile() || (launcher.mode & 0o7022) !== 0 || (launcher.uid !== 0 && launcher.uid !== process.getuid?.())) {
    throw new Error("Host Bubblewrap must be a trusted, non-setuid executable.");
  }
  const source = inspectManagedPersonalAgyLiveSource(config.credentialSource);
  const runtime: LocalPrimaryInput = {
    agy, bwrap, node: "/usr/bin/node",
    hostEnrollment: { agentDir: path.dirname(configPath), account: name, identity: source.identitySha256, seal: source.root },
    symlinks: { "/bin": "usr/bin", "/lib": "usr/lib", "/lib64": "usr/lib64", "/sbin": "usr/sbin" },
    login: { keyring: path.join(source.root, "keyring"), cliSeed: path.join(source.root, "antigravity-cli"),
      ...(path.dirname(source.root) === realpathSync(path.dirname(configPath)) && /^agy-login\.[a-zA-Z0-9]{6}$/.test(path.basename(source.root)) ? { enrolledRoot: source.root } : {}) }
  };
  const verify = () => {
    const now = lstatSync(agy);
    if (!now.isFile() || now.dev !== before.dev || now.ino !== before.ino || now.mode !== before.mode || now.size !== before.size || now.ctimeMs !== before.ctimeMs) {
      throw new Error("The verified agy executable changed; restart Pi to verify it again.");
    }
    const currentLauncher = lstatSync(bwrap);
    if (!currentLauncher.isFile() || currentLauncher.dev !== launcher.dev || currentLauncher.ino !== launcher.ino ||
        currentLauncher.mode !== launcher.mode || currentLauncher.ctimeMs !== launcher.ctimeMs) {
      throw new Error("The selected Bubblewrap executable changed; restart Pi to verify it again.");
    }
    if (readAgyAccounts(configPath).accounts[name]?.credentialSource !== config.credentialSource ||
        inspectManagedPersonalAgyLiveSource(source.root).identitySha256 !== source.identitySha256) {
      throw new Error("The dedicated agy source changed after admission; restart Pi to verify it again.");
    }
    return runtime;
  };
  const input = () => {
    if (readAgyAccounts(configPath).active !== name) throw new Error("agy account changed. Use /agy:accounts before continuing.");
    return verify();
  };
  return { name, verify, input, identity: source.identitySha256, enrollment: runtime.hostEnrollment };
}

function fresh(timestamp: number) {
  const age = Date.now() - timestamp;
  return Number.isSafeInteger(timestamp) && age >= 0 && age <= 86_400_000;
}

export function readCatalog(file: string, identity: string): AgyPrimaryCombination[] | undefined {
  return catalogSnapshot(file, identity)?.models;
}

function catalogSnapshot(file: string, identity: string): { at: number; models: AgyPrimaryCombination[] } | undefined {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || (stat.mode & 0o077) || stat.size > 32768) return;
    const saved = JSON.parse(readFileSync(file, "utf8"));
    if (saved.version !== 1 || saved.identity !== identity || saved.binary !== MANAGED_PERSONAL_AGY_SHA256 ||
        !fresh(saved.at) ||
        !Array.isArray(saved.models) || saved.models.length > 64) return;
    const models = saved.models.map(({ id, levels, window }: { id: string; levels: string[]; window?: { size: number; at: number } }) => {
      const model = geminiCombination(id, levels);
      return window && fresh(window.at) ? withObservedWindow(model, window.size, window.at) : model;
    });
    validateAgyPrimaryCombinations(models);
    return { at: saved.at, models };
  } catch { return undefined; }
}

export function recordCatalogWindow(file: string, identity: string, id: string, size: number) {
  // Do not revive a stale catalog or renew selector authority with a usage snapshot.
  const saved = catalogSnapshot(file, identity);
  const model = saved?.models.find(item => item.id === id);
  if (!saved || !model) return;
  const updated = withObservedWindow(model, size);
  if (updated !== model) saveCatalog(file, identity, saved.models.map(item => item === model ? updated : item), saved.at);
}

export function saveCatalog(file: string, identity: string, catalog: AgyPrimaryCombination[], at = Date.now()) {
  const temp = `${file}.${randomUUID()}`;
  const models = catalog.map(({ id, thoughtLevels, contextWindow, windowObservedAt }) => ({
    id, levels: Object.keys(thoughtLevels ?? {}),
    ...(windowObservedAt ? { window: { size: contextWindow, at: windowObservedAt } } : {})
  }));
  const text = JSON.stringify({ version: 1, identity, binary: MANAGED_PERSONAL_AGY_SHA256, at, models });
  if (Buffer.byteLength(text) > 32768) throw new Error("agy model catalog exceeds its cache limit.");
  try {
    writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
    renameSync(temp, file);
  } finally { rmSync(temp, { force: true }); }
}

function verifyStockAgy(file: string) {
  const stat = lstatSync(file);
  if (!stat.isFile() || (stat.mode & 0o7022) !== 0 || stat.size > 512 * 1024 * 1024 ||
      createHash("sha256").update(readFileSync(file)).digest("hex") !== MANAGED_PERSONAL_AGY_SHA256) {
    throw new Error("Host agy primary requires the pinned stock agy 1.5.25 executable.");
  }
  return stat;
}

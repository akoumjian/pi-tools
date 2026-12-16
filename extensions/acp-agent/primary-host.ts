import { geminiCombination, validateAgyPrimaryCombinations, type AgyPrimaryCombination } from "./primary-model.js";
import { readAgyLoginConfig } from "../worker/agy-primary-settings.js";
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
  const cache = path.join(agentDir, "agy-models.json");
  let sessionEpoch = 0;
  async function load(force: boolean, ctx?: ExtensionCommandContext) {
    const epoch = sessionEpoch;
    const host = enrolled ??= sealedHost(configPath);
    if (!host) return false;
    const offline = process.env.PI_OFFLINE === "1" || process.argv.includes("--offline");
    let models = force ? undefined : readCatalog(cache, host.identity);
    if (!models) {
      if (!force && offline) throw new Error("No cached agy catalog in offline mode.");
      ctx?.ui.notify("Checking available Gemini models with agy…", "info");
      models = await discoverLocalAgy(host.input());
      host.input(); // revalidate the same enrollment before publishing
      if (ctx && (epoch !== sessionEpoch || !ctx.isIdle())) throw new Error("Pi became busy during discovery.");
      try { saveCatalog(cache, host.identity, models); }
      catch {
        const message = "Could not cache agy models. This session will use the verified catalog.";
        if (ctx?.hasUI) ctx.ui.notify(message, "warning"); else process.stderr.write(`${message}\n`);
      }
    }
    if (update) update(models);
    else update = registerLocalAgyPrimary(api, host.input, models, ctx);
    catalogUnavailable = false;
    sealRejected = false;
    return true;
  }
  try { await load(false); }
  catch { if (enrolled) catalogUnavailable = true; else sealRejected = true; }
  api.on("session_start", (_event, ctx) => {
    if (catalogUnavailable) {
      const text = "agy catalog unavailable. Run /agy:refresh while connected to discover your models.";
      if (ctx.hasUI) ctx.ui.notify(text, "warning"); else process.stderr.write(`${text}\n`);
    }
    if (!sealRejected) return;
    if (ctx.hasUI) ctx.ui.notify("Pi rejected the saved agy profile. Use /agy:login for recovery guidance.", "warning");
    else process.stderr.write("Warning: Pi rejected the saved agy profile. Check the selected model; Pi may use another available provider.\n");
  });
  let signingIn = false;
  api.on("session_shutdown", () => { sessionEpoch++; });
  api.registerCommand("agy:refresh", {
    description: "Refresh Gemini models and thinking levels from Antigravity without sending a prompt",
    async handler(_args, ctx) {
      if (!ctx.isIdle() || signingIn) return ctx.ui.notify("Wait until Pi is idle.", "warning");
      signingIn = true;
      try {
        ctx.ui.notify(await load(true, ctx) ? "agy models refreshed. Use /model → All or /scoped-models." : "Run /agy:login first.", "info");
      } catch { ctx.ui.notify("agy discovery failed. Check connectivity and the saved enrollment. No prompt sent.", "error"); }
      finally { signingIn = false; }
    }
  });
  api.registerCommand("agy:login", {
    description: "Set up your agy provider using Antigravity's official sign-in",
    async handler(_args, ctx) {
      if (ctx.mode !== "tui" || !ctx.hasUI) return;
      if (update) {
        ctx.ui.notify("agy is already configured. Use /model to select it.", "info");
        return;
      }
      if (!ctx.isIdle() || signingIn) {
        ctx.ui.notify("Wait until Pi is idle before running /agy:login.", "warning");
        return;
      }
      const epoch = sessionEpoch;
      signingIn = true;
      try {
        // A valid seal may already exist if the terminal returned while Pi became busy.
        if (!lstatSync(configPath, { throwIfNoEntry: false }) && !await runStockEnrollment(ctx, agentDir)) {
          ctx.ui.notify("agy sign-in stopped or did not complete. No existing configuration was replaced.", "warning");
          return;
        }
        if (epoch !== sessionEpoch) return;
        if (!ctx.isIdle()) {
          ctx.ui.notify("When Pi is idle, run /agy:login again to load the saved configuration. Do not sign in again.", "info");
          return;
        }
        const registered = await load(true, ctx);
        sealRejected = false;
        ctx.ui.notify(registered ? "agy is ready. Use /model → All or /scoped-models to select it." : "Sign-in did not publish an agy configuration.", registered ? "info" : "warning");
      } catch {
        if (enrolled) {
          ctx.ui.notify("Login saved but model discovery failed. Retry /agy:refresh, not sign-in.", "warning");
          return;
        }
        sealRejected = true;
        ctx.ui.notify("Pi rejected the saved agy profile. Check that agy and Bubblewrap match the required versions and that agy-primary.json and its seal are private and intact. See the agy enrollment recovery instructions before retrying. Nothing was overwritten.", "error");
      } finally {
        signingIn = false;
      }
    }
  });
}

async function runStockEnrollment(ctx: ExtensionCommandContext, agentDir: string): Promise<boolean> {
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
          const child = spawn(process.execPath, [entry, agentDir], {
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

function sealedHost(configPath: string) {
  const config = readAgyLoginConfig(configPath);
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
    symlinks: { "/bin": "usr/bin", "/lib": "usr/lib", "/lib64": "usr/lib64", "/sbin": "usr/sbin" },
    login: { keyring: path.join(source.root, "keyring"), cliSeed: path.join(source.root, "antigravity-cli"),
      ...(path.dirname(source.root) === realpathSync(path.dirname(configPath)) && /^agy-login\.[a-zA-Z0-9]{6}$/.test(path.basename(source.root)) ? { enrolledRoot: source.root } : {}) }
  };
  const input = () => {
    const now = lstatSync(agy);
    if (!now.isFile() || now.dev !== before.dev || now.ino !== before.ino || now.mode !== before.mode || now.size !== before.size || now.ctimeMs !== before.ctimeMs) {
      throw new Error("The verified agy executable changed; restart Pi to verify it again.");
    }
    const currentLauncher = lstatSync(bwrap);
    if (!currentLauncher.isFile() || currentLauncher.dev !== launcher.dev || currentLauncher.ino !== launcher.ino ||
        currentLauncher.mode !== launcher.mode || currentLauncher.ctimeMs !== launcher.ctimeMs) {
      throw new Error("The selected Bubblewrap executable changed; restart Pi to verify it again.");
    }
    if (readAgyLoginConfig(configPath)?.credentialSource !== config.credentialSource ||
        inspectManagedPersonalAgyLiveSource(source.root).identitySha256 !== source.identitySha256) {
      throw new Error("The dedicated agy source changed after admission; restart Pi to verify it again.");
    }
    return runtime;
  };
  return { input, identity: source.identitySha256 };
}

export function readCatalog(file: string, identity: string): AgyPrimaryCombination[] | undefined {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || (stat.mode & 0o077) || stat.size > 32768) return;
    const saved = JSON.parse(readFileSync(file, "utf8"));
    if (saved.version !== 1 || saved.identity !== identity || saved.binary !== MANAGED_PERSONAL_AGY_SHA256 ||
        !Number.isSafeInteger(saved.at) || saved.at > Date.now() || Date.now() - saved.at > 86400000 ||
        !Array.isArray(saved.models) || saved.models.length > 64) return;
    const models = saved.models.map(({ id, levels }: { id: string; levels: string[] }) => geminiCombination(id, levels));
    validateAgyPrimaryCombinations(models);
    return models;
  } catch { return undefined; }
}

export function saveCatalog(file: string, identity: string, catalog: AgyPrimaryCombination[]) {
  const temp = `${file}.${randomUUID()}`;
  const models = catalog.map(({ id, thoughtLevels }) => ({ id, levels: Object.keys(thoughtLevels ?? {}) }));
  try {
    writeFileSync(temp, JSON.stringify({ version: 1, identity, binary: MANAGED_PERSONAL_AGY_SHA256, at: Date.now(), models }), { flag: "wx", mode: 0o600 });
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

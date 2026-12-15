import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MANAGED_PERSONAL_AGY_SHA256 } from "../_shared/agy-personal-contract.js";
import { inspectManagedPersonalAgyLiveSource } from "../worker/agy-personal.js";
import { registerLocalAgyPrimary, type LocalPrimaryInput } from "./primary-local.js";

/** Opt-in host provider. Read operator settings from the Pi user directory, never a project config. */
export default function hostAgyPrimary(api: ExtensionAPI): void {
  if (process.env.PI_WORKER_HOST_RPC === "1") return;
  const agentDir = getAgentDir();
  const configPath = path.join(agentDir, "agy-primary.json");
  let registered = false;
  let sealRejected = false;
  try { registered = registerSealedHostProvider(api, configPath); }
  catch { sealRejected = true; }
  api.on("session_start", (_event, ctx) => {
    if (!sealRejected) return;
    if (ctx.hasUI) ctx.ui.notify("Pi rejected the saved agy profile. Use /agy:login for recovery guidance.", "warning");
    else process.stderr.write("Warning: Pi rejected the saved agy profile. Check the selected model; Pi may use another available provider.\n");
  });
  let signingIn = false;
  let sessionEpoch = 0;
  api.on("session_shutdown", () => { sessionEpoch++; });
  api.registerCommand("agy:login", {
    description: "Set up your agy provider using Antigravity's official sign-in",
    async handler(_args, ctx) {
      if (ctx.mode !== "tui" || !ctx.hasUI) return;
      if (registered) {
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
        registered = registerSealedHostProvider(api, configPath, ctx);
        sealRejected = false;
        ctx.ui.notify(registered ? "agy is ready. Use /model to select it." : "Sign-in did not publish an agy configuration.", registered ? "info" : "warning");
      } catch {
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

function registerSealedHostProvider(api: ExtensionAPI, configPath: string, currentSession?: Pick<ExtensionContext, "cwd" | "sessionManager">): boolean {
  const file = lstatSync(configPath, { throwIfNoEntry: false });
  if (!file) return false;
  if (process.platform !== "linux" || !file.isFile() || file.uid !== process.getuid?.() || file.nlink !== 1 ||
      (file.mode & 0o077) !== 0 || file.size > 8192) throw new Error("agy-primary.json must be an owner-only ordinary file on Linux.");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  if (config?.version !== 1 || typeof config.agy !== "string" || !path.isAbsolute(config.agy) ||
      typeof config.credentialSource !== "string" || !path.isAbsolute(config.credentialSource) ||
      (config.bwrap !== undefined && (typeof config.bwrap !== "string" || !path.isAbsolute(config.bwrap))) ||
      Object.keys(config).some(key => !["version", "agy", "credentialSource", "bwrap"].includes(key))) {
    throw new Error("agy-primary.json needs version 1 and exact absolute agy and dedicated credentialSource paths.");
  }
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
    login: { keyring: path.join(source.root, "keyring"), cliSeed: path.join(source.root, "antigravity-cli") }
  };
  registerLocalAgyPrimary(api, () => {
    const now = lstatSync(agy);
    if (!now.isFile() || now.dev !== before.dev || now.ino !== before.ino || now.mode !== before.mode || now.size !== before.size || now.ctimeMs !== before.ctimeMs) {
      throw new Error("The verified agy executable changed; restart Pi to verify it again.");
    }
    const currentLauncher = lstatSync(bwrap);
    if (!currentLauncher.isFile() || currentLauncher.dev !== launcher.dev || currentLauncher.ino !== launcher.ino ||
        currentLauncher.mode !== launcher.mode || currentLauncher.ctimeMs !== launcher.ctimeMs) {
      throw new Error("The selected Bubblewrap executable changed; restart Pi to verify it again.");
    }
    if (inspectManagedPersonalAgyLiveSource(source.root).identitySha256 !== source.identitySha256) {
      throw new Error("The dedicated agy source changed after admission; restart Pi to verify it again.");
    }
    return runtime;
  }, currentSession);
  return true;
}

function verifyStockAgy(file: string) {
  const stat = lstatSync(file);
  if (!stat.isFile() || (stat.mode & 0o7022) !== 0 || stat.size > 512 * 1024 * 1024 ||
      createHash("sha256").update(readFileSync(file)).digest("hex") !== MANAGED_PERSONAL_AGY_SHA256) {
    throw new Error("Host agy primary requires the pinned stock agy 1.5.25 executable.");
  }
  return stat;
}

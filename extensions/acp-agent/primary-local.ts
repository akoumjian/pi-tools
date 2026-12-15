import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AGY_PRIMARY_LEVELS, AGY_PRIMARY_MODEL } from "../_shared/agy-primary-route.js";
import { prepareIsolatedAgyLaunch } from "./isolated-agy.js";
import { registerAgyPrimaryModel } from "./primary-model.js";
import { startLocalEgress } from "./agy-local-egress.mjs";

export type LocalPrimaryInput = {
  agy: string;
  bwrap: string;
  node: string;
  symlinks: Record<string, string>;
  /** Verified dedicated inputs. In workers these are the provisioned, guest-local paths. */
  login?: { keyring: string; cliSeed: string };
};

/** One Pi-owned ACP/runtime path; callers supply the already-admitted local inputs. */
export function registerLocalAgyPrimary(
  api: ExtensionAPI,
  input: () => LocalPrimaryInput,
  currentSession?: Pick<ExtensionContext, "cwd" | "sessionManager">
) {
  const workspaces = new Map<string, string>();
  api.on("session_start", (_event, ctx) => {
    workspaces.set(ctx.sessionManager.getSessionId(), ctx.cwd);
  });
  api.on("session_shutdown", (_event, ctx) => { workspaces.delete(ctx.sessionManager.getSessionId()); });
  const primary = registerAgyPrimaryModel(api, {
    combinations: [{ id: AGY_PRIMARY_MODEL, name: "agy · Gemini 4 Hydrogen", acpModel: AGY_PRIMARY_MODEL,
      thoughtLevels: AGY_PRIMARY_LEVELS, contextWindow: 65_536, maxTokens: 4096 }],
    tools: "active",
    projectSystemPrompt: true,
    startupTimeoutMs: 120_000,
    async launch(sessionId, bridge, projection) {
      const workspace = workspaces.get(sessionId);
      if (!workspace || !projection) throw new Error("The local agy runtime requires an active Pi session and its projected context.");
      const runtime = input();
      const egressRoot = runtime.login ? await mkdtemp(path.join(tmpdir(), "pi-agy-egress-")) : undefined;
      const socket = egressRoot ? path.join(egressRoot, "https.sock") : undefined;
      let stopEgress: (() => Promise<void>) | undefined;
      const releaseEgress = async () => {
        try { await stopEgress?.(); }
        finally { if (egressRoot) await rm(egressRoot, { recursive: true, force: true }); }
      };
      try {
        if (socket) stopEgress = await startLocalEgress(socket);
        const isolated = await prepareIsolatedAgyLaunch({
          config: { bwrapPath: runtime.bwrap, model: AGY_PRIMARY_MODEL, runtimeReadOnlyPaths: ["/usr"], symlinks: runtime.symlinks,
            ...(runtime.login ? { dedicatedKeyringDir: runtime.login.keyring } : {}) },
          agyCommand: runtime.agy, agyArgs: ["acp"], piWorkspace: workspace, nodePath: runtime.node,
          ...(bridge ? { serverName: bridge.mcpServer.name, bridgeToken: bridge.token, bridgeSocket: bridge.socketPath,
            proxyPath: fileURLToPath(new URL("./mcp-proxy.js", import.meta.url)) } : {}),
          catalog: [...projection.toolNames], processToken: randomBytes(32).toString("hex"), systemPrompt: projection.systemPrompt,
          ...(socket && runtime.login ? { localEgress: { socket, cliSeed: runtime.login.cliSeed,
            adapter: fileURLToPath(new URL("./agy-local-egress.mjs", import.meta.url)) } } : {})
        });
        return { command: isolated.command, args: isolated.args, env: isolated.env, cwd: isolated.hostCwd, sessionCwd: isolated.sessionCwd,
          async cleanup() { try { await releaseEgress(); } finally { await isolated.cleanup(); } } };
      } catch (error) {
        await releaseEgress();
        throw error;
      }
    }
  });
  // Enrollment can register the provider after this session's session_start event.
  if (currentSession) {
    const id = currentSession.sessionManager.getSessionId();
    workspaces.set(id, currentSession.cwd);
    primary.admitSession(id);
  }
  return primary;
}

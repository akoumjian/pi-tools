import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AGY_PRIMARY_PROVIDER } from "../_shared/agy-primary-route.js";
import { prepareIsolatedAgyLaunch } from "./isolated-agy.js";
import { discoverAgyCatalog, registerAgyPrimaryModel, agyPrimaryProviderConfig, withObservedWindow, type AgyPrimaryCombination, type AgyPrimaryOptions, type AgyPrimaryProjection } from "./primary-model.js";
import { startLocalEgress } from "./agy-local-egress.mjs";

export type LocalPrimaryInput = {
  agy: string;
  bwrap: string;
  node: string;
  symlinks: Record<string, string>;
  /** Verified dedicated inputs. In workers these are the provisioned, guest-local paths. */
  login?: { keyring: string; cliSeed: string; enrolledRoot?: string };
};

/** One Pi-owned ACP/runtime path; callers supply the already-admitted local inputs. */
export function registerLocalAgyPrimary(
  api: ExtensionAPI,
  input: () => LocalPrimaryInput,
  combinations: AgyPrimaryCombination[],
  currentSession?: Pick<ExtensionContext, "cwd" | "sessionManager">,
  onContextWindow?: AgyPrimaryOptions["onContextWindow"]
) {
  const workspaces = new Map<string, string>();
  api.on("session_start", (_event, ctx) => {
    workspaces.set(ctx.sessionManager.getSessionId(), ctx.cwd);
  });
  api.on("session_shutdown", (_event, ctx) => { workspaces.delete(ctx.sessionManager.getSessionId()); });
  const options: AgyPrimaryOptions = {
    combinations,
    onContextWindow,
    verifyEnrollment: () => { input(); },
    tools: "active",
    projectSystemPrompt: true,
    startupTimeoutMs: 120_000,
    async launch(sessionId, bridge, projection) {
      const workspace = workspaces.get(sessionId);
      if (!workspace || !projection) throw new Error("The local agy runtime requires an active Pi session and its projected context.");
      return launchLocal(input(), workspace, projection, bridge);
    }
  };
  const primary = registerAgyPrimaryModel(api, options);
  // Enrollment can register the provider after this session's session_start event.
  if (currentSession) {
    const id = currentSession.sessionManager.getSessionId();
    workspaces.set(id, currentSession.cwd);
    primary.admitSession(id);
  }
  return async (next: AgyPrimaryCombination[], replacement?: () => LocalPrimaryInput) => {
    if (replacement || !next.length) {
      await primary.dispose();
      if (replacement) input = replacement;
      for (const id of workspaces.keys()) primary.admitSession(id);
    }
    if (!next.length) {
      options.combinations = [];
      api.unregisterProvider(AGY_PRIMARY_PROVIDER);
      return [];
    }
    // /agy:refresh can outlive the disk catalog or follow a failed cache write. Carry
    // only window metadata from this enrollment, never selectors or removed models.
    if (!replacement) next = next.map(model => {
      const old = options.combinations.find(item => item.id === model.id);
      if (!old?.windowObservedAt || old.windowObservedAt <= (model.windowObservedAt ?? 0)) return model;
      return withObservedWindow(model, old.contextWindow, old.windowObservedAt);
    });
    const config = agyPrimaryProviderConfig({ ...options, combinations: next }, primary);
    api.registerProvider(AGY_PRIMARY_PROVIDER, config);
    options.combinations = next;
    return next;
  };
}

export async function discoverLocalAgy(input: LocalPrimaryInput) {
  const empty = await mkdtemp(path.join(tmpdir(), "pi-catalog-"));
  try {
    return await discoverAgyCatalog(await launchLocal(input, empty, { systemPrompt: "List available configuration only.", toolNames: [] }));
  } finally { await rm(empty, { recursive: true, force: true }); }
}

async function launchLocal(runtime: LocalPrimaryInput, workspace: string, projection: AgyPrimaryProjection,
  bridge?: Parameters<AgyPrimaryOptions["launch"]>[1]) {
  const egressRoot = runtime.login ? await mkdtemp(path.join(tmpdir(), "pi-agy-egress-")) : undefined;
  const socket = egressRoot ? path.join(egressRoot, "https.sock") : undefined;
  let stopEgress: (() => Promise<void>) | undefined;
  const releaseEgress = async () => {
    try { await stopEgress?.(); }
    finally { if (egressRoot) await rm(egressRoot, { recursive: true, force: true }); }
  };
  try {
    if (socket) stopEgress = await startLocalEgress(socket);
    // Only the packaged connector file crosses the boundary, never its installation directory.
    let proxyPath = fileURLToPath(new URL("./mcp-proxy.js", import.meta.url));
    if (bridge && egressRoot) {
      const staged = path.join(egressRoot, "mcp-proxy.js");
      await copyFile(proxyPath, staged);
      proxyPath = staged;
    }
    const isolated = await prepareIsolatedAgyLaunch({
      config: { bwrapPath: runtime.bwrap, runtimeReadOnlyPaths: ["/usr"], symlinks: runtime.symlinks,
        ...(runtime.login ? { dedicatedKeyringDir: runtime.login.keyring } : {}) },
      agyCommand: runtime.agy, agyArgs: ["acp"], piWorkspace: workspace, nodePath: runtime.node,
      ...(bridge ? { serverName: bridge.mcpServer.name, bridgeToken: bridge.token, bridgeSocket: bridge.socketPath,
        proxyPath } : {}),
      catalog: [...projection.toolNames], processToken: randomBytes(32).toString("hex"), systemPrompt: projection.systemPrompt,
      ...(socket && runtime.login ? { localEgress: { socket, cliSeed: runtime.login.cliSeed, enrolledRoot: runtime.login.enrolledRoot,
        adapter: fileURLToPath(new URL("./agy-local-egress.mjs", import.meta.url)) } } : {})
    });
    return { command: isolated.command, args: isolated.args, env: isolated.env, cwd: isolated.hostCwd, sessionCwd: isolated.sessionCwd,
      async cleanup() { try { await releaseEgress(); } finally { await isolated.cleanup(); } } };
  } catch (error) {
    await releaseEgress();
    throw error;
  }
}

import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AGY_PRIMARY_PROVIDER } from "../_shared/agy-primary-route.js";
import { prepareIsolatedAgyLaunch } from "./isolated-agy.js";
import { discoverAgyCatalog, registerAgyPrimaryModel, agyPrimaryProviderConfig, withObservedWindow, type AgyPrimaryCombination, type AgyPrimaryOptions, type AgyPrimaryProjection } from "./primary-model.js";
import { admissionTail, HostAgySession, type HostEnrollment } from "./primary-session.js";
import { startLocalEgress } from "./agy-local-egress.mjs";

export type LocalPrimaryInput = {
  agy: string;
  bwrap: string;
  node: string;
  symlinks: Record<string, string>;
  /** Verified dedicated inputs. In workers these are the provisioned, guest-local paths. */
  login?: { keyring: string; cliSeed: string; enrolledRoot?: string };
  hostEnrollment?: HostEnrollment;
};

/** One Pi-owned ACP/runtime path; callers supply the already-admitted local inputs. */
export function registerLocalAgyPrimary(
  api: ExtensionAPI,
  input: () => LocalPrimaryInput,
  combinations: AgyPrimaryCombination[],
  currentSession?: Pick<ExtensionContext, "cwd" | "sessionManager">,
  onContextWindow?: AgyPrimaryOptions["onContextWindow"],
  registeredHost?: () => HostEnrollment | undefined
) {
  const sessions = new Map<string, Pick<ExtensionContext, "cwd" | "sessionManager">>();
  let switchedSession: string | undefined;
  let workerHandoff: string | undefined;
  // One-shot, user-confirmed transitions only. A plain reload/resume, profile drift or a
  // failed ACP request is never evidence that the user wanted a new thread.
  const transitions = new Map<string, () => Promise<boolean>>();
  function transition(ctx: ExtensionContext) {
    const id = ctx.sessionManager.getSessionId(), leaf = ctx.sessionManager.getLeafId();
    transitions.set(id, async () => {
      const host = input().hostEnrollment;
      const branch = ctx.sessionManager.getBranch();
      if (!host || !ctx.hasUI || (leaf && !branch.some(entry => entry.id === leaf))) return false;
      return ctx.ui.confirm(`Start a new agy thread with ${host.account}?`,
        "Send this Pi branch as bounded reference history, not native continuation. Only proceed if this account may receive it and prior actions are resolved.");
    });
  }
  api.on("session_start", (event, ctx) => {
    sessions.set(ctx.sessionManager.getSessionId(), { cwd: ctx.cwd, sessionManager: ctx.sessionManager });
    if (event.reason === "fork") transition(ctx);
  });
  api.on("session_tree", (event, ctx) => {
    if (!event.fromExtension && event.oldLeafId !== event.newLeafId) transition(ctx);
  });
  api.on("model_select", (event, ctx) => {
    if (event.source !== "restore" && event.previousModel && event.model.provider === AGY_PRIMARY_PROVIDER) transition(ctx);
    else transitions.delete(ctx.sessionManager.getSessionId());
  });
  api.on("session_shutdown", (_event, ctx) => {
    sessions.delete(ctx.sessionManager.getSessionId()); transitions.clear(); switchedSession = undefined; workerHandoff = undefined;
  });
  const options: AgyPrimaryOptions = {
    combinations,
    onContextWindow,
    verifyEnrollment: () => { input(); },
    tools: "active",
    projectSystemPrompt: true,
    startupTimeoutMs: 120_000,
    takeHandoff(id) {
      const approve = transitions.get(id);
      transitions.delete(id);
      // A new work-worker request explicitly authorizes one bounded fork handoff.
      // A retained worker never gets that authority (including after a mismatch).
      if (workerHandoff === id) {
        workerHandoff = undefined;
        return async () => true;
      }
      return approve;
    },
    acquireSession(id) {
      // Use the registered seal snapshot for local initialization. The active-account check
      // runs separately before any launch and again just before dispatch.
      const host = registeredHost ? registeredHost() : input().hostEnrollment;
      const manager = sessions.get(id)?.sessionManager;
      if (host?.worker && !manager?.getSessionFile()) throw new Error("Managed agy needs its exact retained Pi session.");
      if (!host || !manager?.getSessionFile()) return; // discovery, dedicated trials and --no-session stay ephemeral
      const session = HostAgySession.acquire(host, manager, id === switchedSession);
      switchedSession = undefined;
      if (host.worker?.initial && host.worker.role === "work" && manager.getHeader()?.parentSession) workerHandoff = id;
      return session;
    },
    async launch(sessionId, bridge, projection, lease) {
      const workspace = sessions.get(sessionId)?.cwd;
      if (!workspace || !projection) throw new Error("The local agy runtime requires an active Pi session and its projected context.");
      return launchLocal(input(), workspace, projection, bridge, lease);
    }
  };
  const primary = registerAgyPrimaryModel(api, options);
  // Enrollment can register the provider after this session's session_start event.
  if (currentSession) {
    const id = currentSession.sessionManager.getSessionId();
    sessions.set(id, { cwd: currentSession.cwd, sessionManager: currentSession.sessionManager });
    primary.admitSession(id, admissionTail(currentSession.sessionManager));
  }
  return async (next: AgyPrimaryCombination[], replacement?: () => LocalPrimaryInput, confirmedSwitch?: string, publish?: () => void) => {
    if (replacement || !next.length) {
      try { await primary.dispose(); }
      finally { for (const [id, ctx] of sessions) primary.admitSession(id, admissionTail(ctx.sessionManager)); }
    }
    // No registry writes until the prior owner has detached. Publication and runtime
    // replacement happen in one synchronous section after the last await.
    publish?.();
    if (replacement || !next.length) {
      if (replacement) input = replacement;
      transitions.clear();
      switchedSession = confirmedSwitch;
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
  bridge?: Parameters<AgyPrimaryOptions["launch"]>[1], lease?: HostAgySession) {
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
      ...(socket && runtime.login ? { localEgress: { socket, cliSeed: runtime.login.cliSeed, enrolledRoot: runtime.login.enrolledRoot, lease,
        adapter: fileURLToPath(new URL("./agy-local-egress.mjs", import.meta.url)) } } : {})
    });
    return { command: isolated.command, args: isolated.args, env: isolated.env, cwd: isolated.hostCwd, sessionCwd: isolated.sessionCwd, syncFd: lease?.lockFd,
      async cleanup() { try { await releaseEgress(); } finally { await isolated.cleanup(); } } };
  } catch (error) {
    await releaseEgress();
    throw error;
  }
}

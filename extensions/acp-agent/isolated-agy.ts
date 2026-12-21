import { randomBytes } from "node:crypto";
import { HostAgySession } from "./primary-session.js";
import { constants } from "node:fs";
import { access, chmod, lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Host-only opt-in for stock `agy acp` and a private Pi MCP bridge. Bubblewrap owns workspace reachability,
 * independently of tool configuration. Default: no network and no inherited keyring or sign-in state.
 */
export type IsolatedAgyLaunchConfig = {
  /** Absolute path of the bubblewrap executable. Missing or unusable bubblewrap fails closed; there is no fallback. */
  bwrapPath: string;
  /**
   * Trusted, credential-free runtime files or directories bound read-only at the same paths, e.g. `/usr`.
   * A directory bind exposes its contents; supply only verified runtime inputs, not a general filesystem mount.
   */
  runtimeReadOnlyPaths: string[];
  /** Symlinks created inside the sandbox, e.g. `{ "/bin": "usr/bin", "/lib64": "usr/lib64" }`. */
  symlinks?: Record<string, string>;
  /** Optional pre-admitted, guest-local directory containing only the launcher inputs login.keyring and unlock.
   * For private offline qualification only. Never use a host login store or the worker workspace. */
  dedicatedKeyringDir?: string;
  /** Trial only: the trusted caller has verified it is executing inside the exact disposable Docker Sandbox.
   * Preserve that guest's network; never set this in a native host launcher. Omit for network isolation. */
  networkMode?: "personal-sandbox-trial" | "personal-host-demo";
  /** Exact guest-local CLI state from this trial's official sign-in. Never a home or .gemini root. */
  dedicatedCliStateDir?: string;
  /** Exact ACP model value to select and confirm before the first prompt. No fallback when it cannot be confirmed. */
  model?: string;
  /** Upper bound for ACP startup, model confirmation and MCP discovery before the first prompt. Default 120 s. */
  startupTimeoutMs?: number;
};

export type IsolatedAgyLaunch = {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  hostCwd: string;
  /** ACP session cwd as agy sees it inside the sandbox. */
  sessionCwd: string;
  agentName: string;
  catalog: string[];
  startupTimeoutMs: number;
  cleanup(): Promise<void>;
};

export const ISOLATED_AGY_SESSION_CWD = "/workspace";
const SANDBOX_HOME = "/home/agy";
const BRIDGE_DIR = "/run/pi-bridge";
const KEYRING_DIR = "/run/agy/keyring";
const PRIVATE_BUS = `<busconfig>
  <type>session</type><listen>unix:path=/run/agy/bus</listen><auth>EXTERNAL</auth>
  <policy context="default"><allow own="*"/><allow send_destination="*"/><allow receive_sender="*"/></policy>
</busconfig>\n`;
// Inside the disposable PID/mount namespace. Startup helpers must never write to ACP stdout, or log the unlock input.
const KEYRING_ENTRYPOINT = `set -eu
umask 077
fail() { printf '%s\\n' 'Dedicated agy keyring did not unlock; refusing to start.' >&2; exit 1; }
mkdir -p "$HOME/.local/share/keyrings" || fail
install -m 0600 /run/agy/keyring/login.keyring "$HOME/.local/share/keyrings/login.keyring" || fail
timeout 5s /usr/bin/gnome-keyring-daemon --unlock --components=secrets </run/agy/keyring/unlock >/dev/null 2>&1 || fail
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  reply=$(/usr/bin/dbus-send --session --print-reply --reply-timeout=500 --dest=org.freedesktop.secrets /org/freedesktop/secrets/collection/login org.freedesktop.DBus.Properties.Get string:org.freedesktop.Secret.Collection string:Locked 2>/dev/null) || reply=
  if printf '%s\\n' "$reply" | grep -Eq '^[[:space:]]*variant[[:space:]]+boolean[[:space:]]+false[[:space:]]*$'; then
    exec "$@"
  fi
  sleep 0.1
done
fail
`;
const DEFAULT_STARTUP_TIMEOUT_MS = 120_000;
const MAX_STARTUP_TIMEOUT_MS = 600_000;
const MAX_FUNCTION_NAME_LENGTH = 64;
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
// Sandbox mount points owned by the launcher. Runtime paths may not shadow them or be mounted inside the private ones.
const SANDBOX_MOUNTS = ["/home", "/run", "/tmp", "/proc", "/dev", ISOLATED_AGY_SESSION_CWD];
const SANDBOX_PRIVATE = ["/proc", "/dev", "/run", "/home", ISOLATED_AGY_SESSION_CWD];

/** The eager tool set and MCP function names must be representable; unsupported names fail before launch. */
export function validateIsolatedCatalog(serverName: string, catalog: string[]): void {
  if (catalog.length === 0) throw new Error("Isolated agy launch requires at least one exposed Pi tool.");
  for (const name of catalog) {
    if (!TOOL_NAME.test(name)) throw new Error(`Isolated agy launch cannot expose unsupported Pi tool name: ${JSON.stringify(name).slice(0, 80)}`);
    const exposed = `mcp_${serverName}_${name}`;
    if (exposed.length > MAX_FUNCTION_NAME_LENGTH) throw new Error(`Isolated agy launch cannot expose ${name}: ${exposed.length} characters exceeds the ${MAX_FUNCTION_NAME_LENGTH}-character function-name limit.`);
  }
  if (new Set(catalog).size !== catalog.length) throw new Error("Isolated agy launch received duplicate Pi tool names.");
}

/** Generated `mcp_config.json`: only the private stdio bridge, eager for exactly the exposed catalog, no `enabledTools`. */
export function isolatedMcpConfig(serverName: string, token: string, catalog: string[]): Record<string, unknown> {
  return {
    mcpServers: {
      [serverName]: {
        command: `${BRIDGE_DIR}/node`,
        args: [`${BRIDGE_DIR}/mcp-proxy.mjs`, "--socket", `${BRIDGE_DIR}/bridge.sock`, "--token", token],
        tools: Object.fromEntries(catalog.map((name) => [name, { eager: true }]))
      }
    }
  };
}

/** Stripped custom agent. No `tools` list; MCP inheritance applies only to the generated, isolated config. */
export function isolatedAgentDefinition(agentName: string, serverName: string | undefined, systemPrompt?: string): string {
  return [
    "---",
    `name: ${agentName}`,
    "description: Pi-hosted session limited to the private Pi MCP bridge.",
    "mainAgent: true",
    "subagent: false",
    "excludeDefaultComponents: true",
    "inheritCustomizations: true",
    `inheritMcp: ${serverName !== undefined}`,
    "commandExecutionPolicy: off",
    "---",
    ""
  ].join("\n") + (systemPrompt !== undefined ? `\n${systemPrompt}` : `\nUse only the tools of the \`${serverName}\` MCP server. Pi validates and approves every call.\n`);
}

export async function prepareIsolatedAgyLaunch(input: {
  config: IsolatedAgyLaunchConfig;
  agyCommand: string;
  agyArgs: string[];
  piWorkspace: string;
  serverName?: string;
  bridgeToken?: string;
  bridgeSocket?: string;
  proxyPath?: string;
  nodePath: string;
  catalog: string[];
  processToken: string;
  /** Explicit host demo only. Network remains unshared; the private socket is the sole egress. */
  localEgress?: { socket: string; adapter: string; cliSeed?: string; enrolledRoot?: string; lease?: HostAgySession };
  /** Full-profile host adapter only: Pi's final system message, already rendered for a regular provider. */
  systemPrompt?: string;
}): Promise<IsolatedAgyLaunch> {
  const { config } = input;
  if (process.platform !== "linux") throw new Error("Isolated agy launch is supported only on Linux.");
  if (input.agyArgs.length !== 1 || input.agyArgs[0] !== "acp") throw new Error("Isolated agy launch requires args exactly [\"acp\"]; the launcher adds the fixed flags.");
  const profile = input.systemPrompt !== undefined;
  const hasTools = input.catalog.length > 0;
  if (profile && (typeof input.systemPrompt !== "string" || Buffer.byteLength(input.systemPrompt) > 512 * 1024 || input.systemPrompt.includes("\0"))) {
    throw new Error("Pi system prompt does not fit the private agent definition.");
  }
  if (hasTools || !profile) {
    if (!input.serverName || !input.bridgeToken || !input.bridgeSocket || !input.proxyPath) throw new Error("Missing private Pi tool bridge.");
    validateIsolatedCatalog(input.serverName, input.catalog);
  } else if (input.serverName || input.bridgeToken || input.bridgeSocket || input.proxyPath) {
    throw new Error("A tool-free profile must not mount a Pi tool bridge.");
  }
  const startupTimeoutMs = config.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  if (!Number.isInteger(startupTimeoutMs) || startupTimeoutMs < 1 || startupTimeoutMs > MAX_STARTUP_TIMEOUT_MS) {
    throw new Error(`Isolated agy startupTimeoutMs must be an integer from 1 to ${MAX_STARTUP_TIMEOUT_MS}.`);
  }
  if ("auth" in config || "network" in config || "environment" in config) {
    throw new Error("Offline isolated agy does not accept auth, network or environment overrides.");
  }
  if (config.model !== undefined && (typeof config.model !== "string" || !config.model.trim())) throw new Error("Isolated agy model must be a non-empty string when set.");
  const trial = config.networkMode === "personal-sandbox-trial";
  const hostDemo = config.networkMode === "personal-host-demo";
  const sandboxNetwork = trial || hostDemo;
  if (config.networkMode !== undefined && !sandboxNetwork) throw new Error("Unknown isolated agy network mode.");
  if (trial && (!config.dedicatedKeyringDir || config.model !== "gemini-4-hydrogen" || input.catalog.length !== 1 || input.catalog[0] !== "read_many")) {
    throw new Error("Personal Sandbox network trial requires a dedicated keyring, exact Hydrogen, and only the Pi read_many tool.");
  }
  if (hostDemo && (!config.dedicatedKeyringDir || !config.dedicatedCliStateDir || config.model !== "gemini-4-hydrogen" || [...input.catalog].sort().join(",") !== "read_many,write_scratch")) {
    throw new Error("Personal host demo requires dedicated guest-local auth, exact Hydrogen, and only its two Pi scratch tools.");
  }
  if (config.dedicatedCliStateDir !== undefined && !sandboxNetwork) throw new Error("Dedicated agy CLI state is only allowed for the personal Sandbox trial.");
  const local = input.localEgress;
  if (profile && (sandboxNetwork || config.model !== undefined)) throw new Error("Profile models are selected through ACP only.");
  if (local && (sandboxNetwork || (!profile && config.model !== "gemini-4-hydrogen") || (!profile && [...input.catalog].sort().join(",") !== "read_many,write_scratch") ||
    !!local.cliSeed !== !!config.dedicatedKeyringDir)) throw new Error("Local agy requires the exact Hydrogen scratch catalog and paired read-only seed inputs, or no auth.");

  // Prerequisites fail closed before anything is spawned.
  await requireExecutableFile(config.bwrapPath, "bubblewrap");
  await requireExecutableFile(input.agyCommand, "agy");
  // Pi-owned connector files may sit behind a symlinked temp or install directory; bind their canonical targets.
  const nodePath = await requireExecutableFile(await canonicalOrSelf(input.nodePath), "node");
  const proxyPath = input.proxyPath && await requireCanonical(await canonicalOrSelf(input.proxyPath), "MCP proxy", "file");
  const bridgeSocket = input.bridgeSocket && await requireCanonical(await canonicalOrSelf(input.bridgeSocket), "bridge socket", "socket");
  const workspace = await canonicalOrSelf(input.piWorkspace);
  const home = await canonicalOrSelf(os.homedir());
  const tempRoot = await canonicalOrSelf(os.tmpdir());
  const bridgeDir = bridgeSocket ? path.dirname(bridgeSocket) : undefined;
  const bridgePaths = bridgeDir ? [bridgeDir] : [];
  // Runtime mounts must not contain or sit inside Pi, auth, or launcher-private paths.
  const noAncestor = [workspace, home, tempRoot, ...bridgePaths, ...SANDBOX_MOUNTS];
  const noDescendant = [workspace, home, ...bridgePaths, ...SANDBOX_PRIVATE];
  const keyring = config.dedicatedKeyringDir === undefined ? undefined : await requireCanonical(config.dedicatedKeyringDir, "dedicated keyring input directory", "directory");
  // Only a verified, paired enrollment may reside under the user's Pi directory.
  // Keep the home prohibition for every other input, including runtime mounts.
  const enrolled = local?.enrolledRoot;
  if (enrolled !== undefined && (!profile || !/^agy-login\.[a-zA-Z0-9]{6}$/.test(path.basename(enrolled)) ||
      keyring !== path.join(enrolled, "keyring") || local?.cliSeed !== path.join(enrolled, "antigravity-cli"))) {
    throw new Error("Invalid dedicated Pi enrollment paths.");
  }
  const blocksLogin = (candidate: string, inputPath: string) => {
    if (enrolled && (candidate === home || candidate === "/home") && candidate !== workspace) return false;
    return isWithin(inputPath, candidate);
  };
  if (keyring && (noAncestor.some((candidate) => isWithin(candidate, keyring)) || noDescendant.some((candidate) => blocksLogin(candidate, keyring)))) {
    throw new Error("Dedicated agy keyring input directory overlaps Pi or private runtime data.");
  }
  if (keyring) {
    await requireKeyringInput(keyring, "login.keyring", 1024 * 1024);
    await requireKeyringInput(keyring, "unlock", 4096);
    for (const program of ["dbus-run-session", "dbus-daemon", "gnome-keyring-daemon", "dbus-send"]) {
      await requireExecutableFile(`/usr/bin/${program}`, program);
    }
    noAncestor.push(keyring);
    noDescendant.push(keyring);
  }
  const cliState = config.dedicatedCliStateDir === undefined ? undefined : await requireCanonical(config.dedicatedCliStateDir, "dedicated CLI state", "directory");
  if (cliState) {
    if (path.basename(cliState) !== "antigravity-cli" || noAncestor.some((candidate) => isWithin(candidate, cliState)) || noDescendant.some((candidate) => isWithin(cliState, candidate))) {
      throw new Error("Dedicated agy CLI state must be the admitted antigravity-cli directory outside Pi and private runtime data.");
    }
    const attrs = await lstat(cliState);
    if (attrs.uid !== process.getuid?.() || (attrs.mode & 0o077) !== 0) throw new Error("Dedicated agy CLI state must be private to the selected guest user.");
    noAncestor.push(cliState);
    noDescendant.push(cliState);
  }
  const cliSeed = local?.cliSeed === undefined ? undefined : await requireCanonical(local.cliSeed, "local dedicated CLI seed", "directory");
  if (cliSeed) {
    const attrs = await lstat(cliSeed);
    if (path.basename(cliSeed) !== "antigravity-cli" || attrs.uid !== process.getuid?.() || (attrs.mode & 0o077) !== 0 ||
        noAncestor.some((candidate) => isWithin(candidate, cliSeed)) || noDescendant.some((candidate) => blocksLogin(candidate, cliSeed))) {
      throw new Error("Local agy CLI seed must be a private dedicated tree outside Pi and the bridge.");
    }
    noAncestor.push(cliSeed);
    noDescendant.push(cliSeed);
  }
  if (local?.lease && (!profile || !cliSeed || !keyring || !(local.lease instanceof HostAgySession))) throw new Error("Invalid durable agy launch.");
  // External dedicated seals already passed the stricter non-enrolled path exclusions above.
  const persisted = local?.lease?.authorizeMount(enrolled ?? (cliSeed && path.dirname(cliSeed)), keyring);
  const writableCli = persisted ?? cliState;
  const runtime: string[] = [];
  for (const entry of config.runtimeReadOnlyPaths) {
    const resolved = await requireCanonical(entry, "runtime path", "runtime");
    const blocked = noAncestor.find((candidate) => isWithin(candidate, resolved)) ?? noDescendant.find((candidate) => isWithin(resolved, candidate));
    if (blocked) throw new Error(`Isolated agy runtime path ${resolved} would expose or shadow ${blocked}.`);
    runtime.push(resolved);
  }
  for (const [label, candidate] of [["agy", input.agyCommand], ["node", nodePath], ["MCP proxy", proxyPath]] as const) {
    const blocked = candidate && noDescendant.filter((entry) => entry !== bridgeDir).find((entry) => isWithin(candidate, entry));
    if (blocked) throw new Error(`Isolated agy ${label} at ${candidate} must not live inside ${blocked}.`);
  }
  const symlinks = Object.entries(config.symlinks ?? {});
  for (const [link, target] of symlinks) {
    const valid = /^(\/[A-Za-z0-9_.-]+)+$/.test(link) && path.normalize(link) === link && typeof target === "string" &&
      /^[A-Za-z0-9_./-]+$/.test(target) && !target.split("/").includes("..") &&
      !SANDBOX_MOUNTS.includes(link) && !SANDBOX_PRIVATE.some((entry) => isWithin(link, entry));
    if (!valid) throw new Error(`Isolated agy symlink ${link} -> ${String(target)} is not allowed.`);
  }

  // Reuse the admitted guest's resolver and trust roots, not the whole of /etc or its environment.
  const networkMounts: string[] = [];
  if (sandboxNetwork) {
    for (const [destination, roots] of [
      ["/etc/resolv.conf", ["/etc", "/run/systemd/resolve"]],
      ["/etc/ssl/certs/ca-certificates.crt", ["/etc/ssl/certs"]]
    ] as const) {
      const source = await requireCanonical(await realpath(destination), "guest network runtime input", "file");
      if (!roots.some((root) => isWithin(source, root)) || [workspace, home, ...bridgePaths].some((root) => isWithin(source, root))) {
        throw new Error("Personal Sandbox network trial cannot use the guest network runtime input.");
      }
      networkMounts.push("--ro-bind", source, destination);
    }
  }

  if (local) {
    const socket = await requireCanonical(local.socket, "local egress socket", "socket");
    const adapter = await requireCanonical(local.adapter, "local egress adapter", "file");
    const ca = await requireCanonical(await realpath("/etc/ssl/certs/ca-certificates.crt"), "local CA bundle", "file");
    if (!isWithin(ca, "/etc/ssl/certs") || socket === bridgeSocket) throw new Error("Invalid local egress inputs.");
    networkMounts.push("--ro-bind", ca, "/etc/ssl/certs/ca-certificates.crt",
      "--ro-bind", socket, `${BRIDGE_DIR}/egress.sock`, "--ro-bind", adapter, `${BRIDGE_DIR}/egress.mjs`,
      "--setenv", "HTTPS_PROXY", "http://127.0.0.1:18443");
  }

  const root = await mkdtemp(path.join(os.tmpdir(), "pi-agy-"));
  try {
    await chmod(root, 0o700);
    const agentName = `pi-isolated-${randomBytes(6).toString("hex")}`;
    const configDir = path.join(root, "config");
    const sandboxWorkspace = path.join(root, "workspace");
    const agents = path.join(sandboxWorkspace, ".agents");
    await mkdir(configDir, { mode: 0o700 });
    await mkdir(path.join(agents, "agents"), { recursive: true, mode: 0o700 });
    if (hasTools) {
      await writeFile(path.join(configDir, "mcp_config.json"), `${JSON.stringify(isolatedMcpConfig(input.serverName!, input.bridgeToken!, input.catalog), null, 2)}\n`, { mode: 0o600, flag: "wx" });
    }
    await writeFile(path.join(agents, "agents", `${agentName}.md`), isolatedAgentDefinition(agentName, input.serverName, input.systemPrompt), { mode: 0o600, flag: "wx" });

    const keyringMounts = keyring ? await mountPrivateKeyring(root, keyring) : [];
    const agentCommand = [input.agyCommand, "acp", "--agent", agentName, "--sandbox", "--disable-telemetry", "--include-default-customizations=false"];
    const args = [
      "--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try",
      ...(sandboxNetwork ? [] : ["--unshare-net"]),
      "--die-with-parent", "--new-session", "--clearenv",
      ...(persisted ? ["--sync-fd", "4"] : []),
      "--setenv", "HOME", SANDBOX_HOME,
      "--setenv", "PATH", "/usr/local/bin:/usr/bin:/bin",
      "--setenv", "TMPDIR", "/tmp",
      "--setenv", "XDG_RUNTIME_DIR", "/run/agy",
      "--setenv", "PI_WORKER_JOB_TOKEN", input.processToken,
      "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", "/run", "--tmpfs", "/home",
      ...runtime.flatMap((entry) => ["--ro-bind", entry, entry]),
      ...symlinks.flatMap(([link, target]) => ["--symlink", target, link]),
      "--ro-bind", input.agyCommand, input.agyCommand,
      "--dir", "/run/agy",
      "--dir", `${SANDBOX_HOME}/.gemini`,
      ...(writableCli ? ["--bind", writableCli, `${SANDBOX_HOME}/.gemini/antigravity-cli`] : ["--dir", `${SANDBOX_HOME}/.gemini/antigravity-cli`]),
      "--ro-bind", configDir, `${SANDBOX_HOME}/.gemini/config`,
      ...(hasTools || local ? ["--ro-bind", nodePath, `${BRIDGE_DIR}/node`] : []),
      ...(hasTools ? ["--ro-bind", proxyPath!, `${BRIDGE_DIR}/mcp-proxy.mjs`, "--ro-bind", bridgeSocket!, `${BRIDGE_DIR}/bridge.sock`] : []),
      "--bind", sandboxWorkspace, ISOLATED_AGY_SESSION_CWD,
      "--ro-bind", agents, `${ISOLATED_AGY_SESSION_CWD}/.agents`,
      ...keyringMounts,
      ...networkMounts,
      ...(cliSeed && !persisted ? ["--ro-bind", cliSeed, "/run/agy/cli-seed"] : []),
      "--chdir", ISOLATED_AGY_SESSION_CWD,
      "--", ...(local ? [`${BRIDGE_DIR}/node`, `${BRIDGE_DIR}/egress.mjs`, "inside"] : []),
      ...(keyring ? ["/usr/bin/dbus-run-session", "--config-file", `${KEYRING_DIR}/bus.conf`, "--", "/bin/sh", "-c",
        (cliSeed && !persisted ? `umask 077\ncp -R --no-preserve=mode,ownership /run/agy/cli-seed/. "$HOME/.gemini/antigravity-cli" || exit 1\n` : "") + KEYRING_ENTRYPOINT,
        "agy-keyring"] : []),
      ...agentCommand
    ];
    let cleaned: Promise<void> | undefined;
    return {
      command: config.bwrapPath,
      args,
      env: { PATH: "/usr/bin:/bin", PI_WORKER_JOB_TOKEN: input.processToken },
      hostCwd: root,
      sessionCwd: ISOLATED_AGY_SESSION_CWD,
      agentName,
      catalog: [...input.catalog],
      startupTimeoutMs,
      cleanup: () => cleaned ??= rm(root, { recursive: true, force: true })
    };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

async function requireKeyringInput(dir: string, name: string, max: number): Promise<void> {
  const file = await requireCanonical(path.join(dir, name), "dedicated keyring input", "file");
  const attrs = await lstat(file);
  if (attrs.nlink !== 1 || attrs.size === 0 || attrs.size > max || (attrs.mode & 0o222) !== 0) {
    throw new Error(`Dedicated agy keyring ${name} must be a bounded, non-empty, read-only file with one link.`);
  }
  await access(file, constants.R_OK);
}

async function mountPrivateKeyring(root: string, input: string): Promise<string[]> {
  const identity = {
    passwd: `agy:x:${process.getuid!()}:${process.getgid!()}:Isolated agy:${SANDBOX_HOME}:/bin/sh\n`,
    group: `agy:x:${process.getgid!()}:\n`,
    "machine-id": `${randomBytes(16).toString("hex")}\n`
  };
  const args = ["--dir", KEYRING_DIR];
  for (const [name, contents] of Object.entries(identity)) {
    const file = path.join(root, name);
    await writeFile(file, contents, { mode: 0o600, flag: "wx" });
    args.push("--ro-bind", file, `/etc/${name}`);
  }
  const bus = path.join(root, "bus.conf");
  await writeFile(bus, PRIVATE_BUS, { mode: 0o600, flag: "wx" });
  // Pi never opens input contents. Mount only two files, not the input directory or a desktop bus.
  args.push("--ro-bind", bus, `${KEYRING_DIR}/bus.conf`);
  for (const name of ["login.keyring", "unlock"]) {
    args.push("--ro-bind", path.join(input, name), `${KEYRING_DIR}/${name}`);
  }
  return args;
}

/**
 * Select and confirm the exact configured model through ACP session config options. Missing selectors, unoffered
 * values and unconfirmed changes all fail before the first prompt; no other model is ever chosen.
 */
export async function confirmExactModel(
  initialOptions: unknown,
  model: string,
  setOption: (configId: string, value: string) => Promise<unknown>
): Promise<void> {
  let selector = modelSelector(initialOptions);
  if (selector.currentValue !== model) {
    if (!selectorValues(selector.options).includes(model)) throw new Error(`ACP agent does not offer the configured model ${model}; refusing to prompt with another model.`);
    const response = await setOption(selector.id, model);
    selector = modelSelector(isRecord(response) ? response.configOptions : undefined);
  }
  if (selector.currentValue !== model) throw new Error(`ACP agent did not confirm the configured model ${model}; refusing to prompt.`);
}

function modelSelector(options: unknown): { id: string; currentValue: unknown; options: unknown } {
  const selectors = Array.isArray(options)
    ? options.filter((option): option is Record<string, unknown> => isRecord(option) && option.category === "model" && option.type === "select" && typeof option.id === "string")
    : [];
  if (selectors.length !== 1) throw new Error("ACP agent did not expose exactly one model selector; the configured model cannot be verified.");
  const selector = selectors[0]!;
  return { id: selector.id as string, currentValue: selector.currentValue, options: selector.options };
}

function selectorValues(options: unknown): string[] {
  if (!Array.isArray(options)) return [];
  return options.flatMap((entry) => isRecord(entry) && Array.isArray(entry.options) ? entry.options : [entry])
    .flatMap((entry) => isRecord(entry) && typeof entry.value === "string" ? [entry.value] : []);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

async function requireExecutableFile(candidate: string, label: string): Promise<string> {
  const resolved = await requireCanonical(candidate, label, "file");
  try { await access(resolved, constants.X_OK); }
  catch { throw new Error(`Isolated agy launch requires an executable ${label} at ${candidate}; refusing to fall back.`); }
  return resolved;
}

async function requireCanonical(candidate: string, label: string, kind: "file" | "socket" | "directory" | "runtime"): Promise<string> {
  if (typeof candidate !== "string" || !path.isAbsolute(candidate) || path.normalize(candidate) !== candidate) {
    throw new Error(`Isolated agy ${label} must be an absolute normalized path: ${String(candidate).slice(0, 200)}`);
  }
  let stats;
  try { stats = await lstat(candidate); }
  catch { throw new Error(`Isolated agy launch requires ${label} at ${candidate}; it is missing. Refusing to fall back.`); }
  if (stats.isSymbolicLink() || await realpath(candidate) !== candidate) throw new Error(`Isolated agy ${label} must not be or traverse a symlink: ${candidate}`);
  const matches = kind === "socket" ? stats.isSocket() : kind === "directory" ? stats.isDirectory() : stats.isFile() || (kind === "runtime" && stats.isDirectory());
  if (!matches) throw new Error(`Isolated agy ${label} at ${candidate} must be ${kind === "runtime" ? "a regular file or directory" : `a ${kind}`}.`);
  return candidate;
}

async function canonicalOrSelf(value: string): Promise<string> {
  return realpath(value).catch(() => path.resolve(value));
}

function isWithin(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

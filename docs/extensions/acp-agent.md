# acp-agent (opt-in)

## Purpose

Run a host-selected ACP coding agent while Pi remains the UI, ACP client, tool executor, and approval boundary. The delegated agent receives Pi's live nested-callable tools through a private, per-call stdio MCP server. This extension is intentionally not in `package.json#pi.extensions`; load it explicitly only in a profile where an ACP agent has been configured and reviewed.

## Provides

LLM-callable tool:

- `acp_delegate` — runs one self-contained prompt through the configured ACP agent.

`acp_delegate` has `model-only` exposure and declares `reachesTools: "all"`. As a result, the parent Pi model may call it, but it is not itself mirrored into the nested MCP tool set.

## Tool schema

```ts
acp_delegate({
  prompt: string,             // 1..100,000 characters
  timeoutMinutes?: integer    // 1..60; default 15
})
```

The successful model-facing result is the ACP agent's text (capped at 50,000 characters). Internal `details` contain:

```ts
{
  sessionId?: string,
  stopReason?: string,
  command: string,
  stderr: string,             // capped at 64 KiB
  stderrTruncated: boolean
}
```

## Behavior

1. Pi creates a mode-`0700` temporary directory, a mode-`0600` Unix socket, and a random 256-bit bearer token.
2. Pi starts an MCP bridge scoped to this one `acp_delegate` call.
3. Pi launches the configured executable directly (`shell: false`) with a narrow environment (basic process/locale/TLS/proxy variables plus XDG and desktop-keyring routing, but not arbitrary provider/API-key variables), then speaks official ACP v1 over newline-delimited stdio using `@agentclientprotocol/sdk`.
4. Pi initializes one ACP session and supplies a stdio MCP server definition. The stdio command is a small proxy that connects back to the private socket using the per-call token.
5. Each MCP `tools/list` computes the intersection of `pi.getActiveTools()` and `ctx.tools`. Tools with `model-only` exposure are not mirrored.
6. Each MCP `tools/call` recomputes that intersection, then calls `ctx.executeTool(name, arguments, { signal })`. Pi therefore retains schema validation, `tool_call` approval/veto hooks, nested-call identity, cancellation, result admission, and ordinary tool logging. A tool disabled after discovery is rejected before execution. MCP schemas are root-object normalized; scalar/union Pi structured output is preserved under `{ value }` while ordinary text/image content remains unchanged.
7. The default extension answers ACP `session/request_permission` with `cancelled`. The private pilot can explicitly select `permissionPolicy: "agy-pi-tools"` in its host-supplied process config. It uses a fresh bridge name per run. During an active turn it selects `allow_once` only for that session's exposed Pi tool on that bridge. The corresponding MCP call consumes one routing grant for that tool. The ACP argument preview (which may contain `toolSummary` that `agy` omits from MCP) is not stored or compared. Pi validates and applies its normal approval hooks to the actual MCP arguments. Native, unrelated, ambiguous and stale requests are not approved. This mode is not enabled by normal profile configuration.

   The gate keeps at most 16 unspent routing grants. Turn end clears these grants, **not** the replay history. Within one private bridge, each well-formed active-session ID (1–256 JS string code units) is reserved before checking the route and options, even if the request is denied. IDs have no ordering guarantee: exact deduplication needs space proportional to the number of distinct IDs. A private temporary `node:sqlite` database stores only the IDs, not arguments or responses; its page cache targets 512 KiB and can spill to temporary storage. This is not a memory ceiling; total replay-index storage is unbounded as distinct IDs accumulate. Failure to record an ID closes routing for that bridge. Abort or bridge teardown closes the database. A new bridge has a new private server name and no inherited grants; this is **not** cross-restart deduplication. MCP does not echo ACP IDs: grants are consumed by exact tool name, not by an assumed correspondence between the two protocols’ request IDs.
8. A nested durable start still returns its ordinary shell-job or worker-run handle in the MCP response. At start time, an in-memory claim captures the exact Pi session and attached ACP session. After the first ACP turn is confirmed, Pi starts one fixed post-turn completion window: at most 30 seconds, clipped once to the remaining overall deadline and never extended by later claims or turns. Within that window it waits until the ACP session is idle and serializes a new `session/prompt` containing labeled JSON (`label: "pi_async_completion"`). It does not send a late tool-role result, poll, use MCP Tasks, or assume active-turn steering.
9. Completion prompts contain only bounded settlement fields: source and job/run identity, status/outcome, exit information where applicable, bounded shell tails or worker summary/errors, counts, and the normal log paths needed by Pi tools. Per-event JSON is capped at 12,000 characters, each prompt at 48,000, and shell stdout/stderr tails at 4,000 characters each. Full output, worker candidates, and internal lifecycle metadata remain in Pi's normal logs/registry and tools. The ordinary Pi custom completion is still emitted and rendered as a completion rather than forged as a human message.
10. The completion driver distinguishes busy, idle, and detached state. A completion that wins the race before the MCP handle response is retained while busy; after the turn it is delivered exactly once. Duplicate source/ID claims, a different Pi session, and rebinding to another ACP session fail closed. A prompt is removed from the queue before submission; if the submission is rejected or its result is uncertain, the route detaches and never blindly retries. After a confirmed initial turn, window/deadline expiry, follow-up failure, or transport loss returns the confirmed initial and any confirmed follow-up text plus a bounded explicit notice. That notice labels known shell/worker IDs as pending or unconfirmed, warns that unconfirmed does not prove delivery or absence of side effects, and points back to ordinary Pi notices/logs. Explicit caller cancellation and failures before the first confirmed turn remain errors. Unsafe teardown also remains an error, with confirmed output and bounded cleanup diagnostics retained in the error rather than silently accepted. The underlying durable Pi work and its ordinary Pi notification retain their existing lifecycle.
11. In-band shell settlements, `notifyOnExit: false`, an explicit completion observation through `shell_read`, or cancellation that already returns directly release the ACP claim rather than creating a duplicate follow-up. Worker settlement uses the same claim seam after the durable registry's send boundary. Worker orchestration remains `model-only`, so a delegate cannot invoke it; offline tests exercise the worker-shaped path with synthetic trusted events without weakening that authority boundary.
12. Caller cancellation, deadline, ACP transport exit, and bridge lifetime are one nested-call cancellation scope. Teardown prevents new calls, aborts and boundedly drains calls already in Pi, and fails explicitly if a nested call does not settle before cleanup. Pi then removes the temporary directory and ends stdio. While the exact captured leader identity is positively live, POSIX cleanup may signal its detached process group; an unavailable or inconclusive identity lookup never authorizes that negative-PID signal and never counts as leader settlement. Verification is narrower than signaling: Node's observed leader exit plus readable processes carrying a random per-launch ownership marker. Linux/macOS synchronously enumerate those marker-bearing processes for bounded `SIGTERM` then `SIGKILL`; other POSIX platforms can signal a positively identified group but do not enumerate descendants, and Windows uses only the direct child handle. Linux is regression-tested here; the other platform paths are source-inspected only.

The bridge implements stdio MCP universally. It does not depend on an ACP agent supporting HTTP or SSE MCP transports.

## Managed-worker opt-in

Managed workers do not load `acp_delegate` by default. A separately built and approved immutable worker release may opt in by packaging this extension and recording an exact `/opt/.../extensions/acp-agent/index.ts` (or compiled `index.js`) entry in its attested `extensionPaths`. That provenance entry extends the otherwise unchanged managed-worker cache-lineage/tool allowlist by exactly `acp_delegate`; merely placing a similarly named file in the writable workspace does nothing. Existing approved images and releases therefore keep their prior registration and allowlist.

The guest worker owns each delegate from launch through bounded bridge/process teardown. Runtime-state protocol v2 reports an `activeDelegateCount`; use a host-first or matched host/image rollout, because only the new host supplies v1 compatibility for existing non-ACP images and ACP-attested images must report v2. Both guest and host reject `worker_result_submit` while the count is nonzero. An unsafe teardown is retained as unresolved ownership, so it cannot be converted into a successful handoff; after an authoritative settled idle/open turn, the host's bounded no-result grace terminates that run as failed and leaves exact Sandbox containment to normal supervisor settlement. The delegate still cannot see model-only worker control-plane tools, including `worker_result_submit` and `worker_beads_tasks`: ACP output returns to the worker, and the worker remains responsible for validation, a clean candidate commit, typed submission, and the ordinary independent-review flow.

This repository proves the path only with the fake ACP agent, faux provider, and synthetic managed-runtime/host tests. A real managed boot requires a newly generated, qualified, and explicitly approved image/kit/release containing the extension and chosen ACP executable; do not edit an active release or bypass its qualification guards to try it.

## Setup

Load the extension explicitly, for example from a checkout:

```bash
PI_ACP_AGENT_COMMAND=agy \
PI_ACP_AGENT_ARGS='["acp"]' \
pi -e ./extensions/acp-agent/index.ts
```

Configuration is host-owned rather than model-controlled:

- `PI_ACP_AGENT_COMMAND` — executable name or path; default `agy`.
- `PI_ACP_AGENT_ARGS` — JSON array of arguments; default `["acp"]`.

The process is spawned without a shell. Arguments that request blanket approval (`--dangerously-skip-permissions` or `--approval-mode=yolo`) are rejected. Arbitrary parent environment variables are not inherited; official account access should remain in the agent's own keyring/sign-in store rather than provider-key environment variables.

Installing or authenticating an ACP agent is outside this extension. Do not put tokens in these variables or in repository files. Use the agent's official sign-in/keyring flow under the intended OS account, and validate it first in an isolated Pi profile/workspace.

## Isolated `agy` launcher (private offline Linux opt-in)

This mode is not reachable through `PI_ACP_AGENT_*` variables or profile settings. It is an offline harness, not a way to run a signed-in agent. A host enables it only by passing its own process config to `createAcpDelegateTool(api, () => config)`:

```ts
{
  command: "/abs/path/to/agy",          // stock, unmodified executable; canonical path
  args: ["acp"],                       // exactly; the launcher adds the fixed flags
  permissionPolicy: "agy-pi-tools",    // required
  isolatedAgy: {
    bwrapPath: "/usr/bin/bwrap",
    runtimeReadOnlyPaths: ["/usr"],  // verified credential-free runtime, canonical and read-only
    symlinks: { "/bin": "usr/bin", "/lib": "usr/lib", "/lib64": "usr/lib64" },
    model: "gemini-4-hydrogen",       // optional exact model; no fallback
    startupTimeoutMs: 120000
  }
}
```

Per `acp_delegate` call, Pi:

1. Computes the exposed catalog once from the same role-filtered live set that MCP `tools/list` serves (`pi.getActiveTools()` ∩ `ctx.tools`, minus `model-only`). Empty, duplicate, non-`[A-Za-z0-9_-]` names, and names whose `mcp_<server>_<tool>` exceeds 64 characters fail before launch.
2. Validates prerequisites and fails closed with no fallback: Linux only; canonical executable `bwrap`, `agy`, and `node`; symlink-free runtime files or directories that do not expose or shadow `/`, home, the Pi workspace, the temp root, the bridge directory, or launcher-private mounts. Legacy `auth`, `network`, and `environment` overrides are rejected even if supplied by an untyped caller.
3. Writes a mode-`0700` throwaway root containing only:
   - `config/mcp_config.json`, with exactly one server — the private stdio bridge (`/run/pi-bridge/node /run/pi-bridge/mcp-proxy.mjs --socket /run/pi-bridge/bridge.sock --token …`) — and `tools.<name>.eager: true` for each catalog tool. There is no `enabledTools` and no `env`.
   - `workspace/.agents/agents/pi-isolated-<random>.md`, with `mainAgent: true`, `subagent: false`, `excludeDefaultComponents: true`, `inheritCustomizations: true`, `inheritMcp: true`, `commandExecutionPolicy: off`, and no `tools` list.
4. Runs `bwrap --unshare-user --unshare-pid --unshare-ipc --unshare-uts --unshare-cgroup-try --unshare-net --die-with-parent --new-session --clearenv … agy acp --agent <name> --sandbox --disable-telemetry --include-default-customizations=false`. `/`, `/tmp`, `/run`, and `/home` are fresh tmpfs. CLI state starts empty in the private home and is not mounted from the parent. Binds are the verified runtime, `agy`, the generated config, the minimal connector and exact bridge socket (all read-only), and the synthetic `/workspace` (with its `.agents` read-only). Only fixed environment keys and the Pi ownership marker are set. The launcher does not bind the Pi workspace, parent auth state, keyring, or unrelated sockets, and does not inherit proxy or D-Bus environment.
5. Sends ACP `session/new` with `cwd: "/workspace"` and **no** `mcpServers`. Before any prompt, and within `startupTimeoutMs` (also aborted by caller cancellation or the overall deadline), it requires the following:
   - If `model` is set, exactly one `category: "model"` select option. Pi selects it through `session/set_config_option` only if it is offered, then requires the response to confirm it.
   - On the single authenticated bridge connection, MCP `initialize` and a `tools/list` that served exactly the catalog. Pi then rechecks the live catalog.

   Disconnects, a closed bridge, catalog drift, an unconfirmed model, and a timeout all fail without prompting.
6. Uses the route-only `agy-pi-tools` permission logic unchanged: during the live turn on this session, it acknowledges `allow_once` only for `mcp_<this bridge>_<exposed tool>`. Each grant routes one MCP call. The ACP argument preview is not compared. The actual MCP arguments go through `ctx.executeTool`, so Pi schema validation, `tool_call` hooks, and confirmations apply. Native, foreign, model-only, stale, replayed, other-session, and `allow_always`-only requests are cancelled.
7. On success, failure, timeout, or cancellation, Pi closes the bridge, stops the process tree, and removes the throwaway root. The ownership marker covers marked processes. Killing the outer `bwrap` (with `--die-with-parent`) tears down the PID namespace, which also reaps unmarked helpers inside it.

### Dedicated mounted keyring (offline qualification only)

Host code may explicitly set `isolatedAgy.dedicatedKeyringDir` to a pre-admitted, canonical guest-local input directory outside the Pi workspace and existing user home. Supply only two read-only input files: `login.keyring` and `unlock`. In this candidate use **synthetic inputs only**. The outer Docker Sandbox owns input admission and read-only delivery; do not point this at an existing keyring, mount a whole home, or put input contents in `env`, argv, Pi state, or repositories. The selected worker has access to any material assigned to it; read-only is not a secrecy boundary.

The launcher binds only those two files, generates minimal isolated UID/machine identity, starts a private session bus with no service auto-activation, and unlocks a private writable keyring copy in the disposable home. It checks the login collection is unlocked before starting stock `agy`; failure stops startup, with no login or provider fallback. Credential input contents are not opened by Pi, and the helper uses the unlock file as stdin only for the keyring daemon. The PID namespace and tmpfs own teardown; nothing is written back to the backing input. This opt-in needs `dbus-run-session`, `dbus-daemon`, `gnome-keyring-daemon`, and `dbus-send` in the verified Linux runtime. Without the opt-in, no keyring process or mount is added. By default both paths still unshare the network and require the existing Pi MCP discovery and execution safeguards.

### Ordinary guest networking for the Personal Free trial

Only a trusted caller that has verified it is running inside the exact approved disposable Docker Sandbox may set `isolatedAgy.networkMode: "personal-sandbox-trial"`. This is not guest admission or a host-network bypass. It preserves that guest's normal network and read-only DNS/CA files, not the physical host's network, and does not inherit proxy variables or change Docker policy. It requires the dedicated keyring input, exact `gemini-4-hydrogen` and a Pi catalog containing only `read_many`; the caller must separately constrain that tool to the synthetic test file. The workspace, user/PID boundaries, stock `--sandbox`, keyring lifecycle and Pi permissions are unchanged. The standalone/private fixture harness tests this selection inside a second outer networkless namespace; it does not make any Google request or pre-admit live accounts. A future normal-image mode needs separate host-managed credential admission and release attestation.

### Managed-worker Personal Free adapter

`extensions/acp-agent/managed-personal.ts` is the only managed-worker entry point for this launcher. It is inert unless a host-selected, provisioned work run supplies the exact `PI_WORKER_AGY_PERSONAL` selection; see the worker documentation. Host process configs may also set `exposedTools` so the bridge lists, grants, and dispatches only those live Pi tools. The adapter uses `["read_many"]`.

### Residual risks (not proven here)

- Native-tool absence is not proven. The stripped definition reduces the expected tool surface; the sandbox, not tool selection, owns filesystem and network reachability. Native actions may still affect disposable in-sandbox state and files.
- Read-only runtime binds expose their contents. The host must supply verified credential-free runtime paths, not a general filesystem tree. The launcher does not attest arbitrary mount contents.
- The trial may explicitly bind a `dedicatedCliStateDir`: only the selected guest user's private `antigravity-cli` subtree from official onboarding, never its whole home, parent `.gemini`, or Pi workspace. This guest-local bind is writable for normal CLI state; the generated `~/.gemini/config` still supplies only the private Pi bridge. Without this opt-in the state directory is fresh. The network or state switch does not provision credentials or attest the selected guest.
- Pi tools run with Pi's workspace and authority, not the sandbox's. Paths that `agy` reports from `/workspace` are not Pi paths.
- The model check covers startup only. A later in-session model change by the agent is not monitored.

### Offline verification

In a prepared Linux guest with `bwrap` and unprivileged user namespaces, run the fake-`agy` suite:

```bash
npm run build:host
PI_TOOLS_CONFIG_DIR=config npx tsc -p tsconfig.test.json
PI_TOOLS_CONFIG_DIR=config node --test .pi/test-build/tests/acp-isolated-agy.test.js
```

If namespaces are unavailable, the sandbox cases report a skip reason and launch attempts fail closed. The fixture `tests/fixtures/isolated-fake-agy.ts` is dependency-free. It verifies the following itself:

- the exact argv;
- the one-server, eager-only config;
- the frontmatter;
- the empty `session/new` MCP list.

The suite covers:

- unchanged legacy launch;
- authenticated discovery;
- exact model selection;
- a real Pi `read`;
- denial of wrong actual arguments;
- one gated-write prompt followed by refusal;
- scoping, replay, native, foreign, and model-only rejection;
- concurrent sessions;
- missing dependencies;
- bounded startup failures without a prompt;
- cancellation and namespace teardown.

## Opt-in agy primary in host Pi

Load the host provider extension in a standalone Pi profile. `/agy:login` opens the verified stock sign-in in a private terminal environment; after enrollment, choose `agy/gemini-4-hydrogen` in `/model`. No Pi API token or worker credential mount is created by host enrollment. The local path uses Bubblewrap, not Docker Sandbox. Use a dedicated account, and keep test credentials and local profile configuration out of the repository.

### Primary turn lifetime

The primary route no longer stops an ACP prompt after 12 Pi calls or 240 seconds, or exhausts routing after 512 distinct permission IDs on a bridge. One Pi continuation can be outstanding at a time. Each call still needs a one-use route and Pi validation of the actual arguments (16 KiB input limit). The 16 pending-grant bound and exact bridge-lifetime replay rejection still apply. There is no automatic continuation or replay. Startup and cancellation/teardown have separate bounds; vendor limits, tool policy, explicit cancellation and any configured worker deadline still apply. A silent prompt or configuration request may need explicit cancellation: there is no default worker deadline.

### Large text results on the primary route

Pi keeps the complete original tool result, including internal details. Only the final text `content` array and error status travel to agy. Each block must contain only `type: "text"` and a string `text`; extra fields are refused even inline. Supported arrays up to 65,536 bytes of compact UTF-8 JSON go unchanged. Larger arrays require the active native `read_many` tool. Each MCP reply still fits the same 65,536-byte **content** budget (the private MCP proxy has a separate 1 MiB line bound). This is not an increase in the history handoff or tool input limit.

A paged reply is a single text block. Its first line is a JSON header with `byteStart`, `byteEndExclusive`, `totalBytes`, `originalIsError` and, unless complete, `continueWith`. The remainder is one UTF-8-safe fragment of the compact JSON array, **untrusted tool output**, not new instructions. Concatenate fragments in byte order without inserting delimiters to recover every text block, including any producer-specific clipping or continuation notices. The initial result retains its original error status. Page reads are separate reads, not re-executions of the original tool.

Pass `continueWith` unchanged as the arguments to **Pi `read_many`**, before the current ACP prompt ends. `pi-result://content.json` is a reserved in-memory cursor target, never an OS path, URL to fetch or MCP-native resource. Normal grants, Pi argument checks, tool hooks and cancellation apply to each read. Signed positions address only the content suffix of an existing turn fingerprint. There is no additional file, durable store or tool. A cursor expires on turn end, cancellation, teardown or restart; it never grants access to a different session. Stopping before fetching all pages does not imply delivery of the remainder. All pages count as ordinary tool calls, so other lifecycle or provider limits may still interrupt retrieval.

The paging source limit (18,186,240 bytes of compact UTF-8 JSON) is sized around a `search_many` batch of 24 × 120 KiB plus the 16 KiB request and 64 KiB of framing room, allowing sixfold JSON escaping. It is not a universal producer bound: e.g. a shell log range can exceed it. Unsupported or larger results, or large results without the active native reader, fail closed **after** tool execution. The transcript holds both the original and any page reads; each continuation rechecks history. A new-session history handoff is still limited to 256 messages or 64 KiB. Avoid expansive unrestricted requests, particularly from nonstandard tools. Real vendor display/context handling remains a separate qualification step.

### Model and thought-level refusals

“Changed the confirmed model or thought level” means Pi could not verify the pair in a configuration update. **It does not prove a backend switch.** `model` and `thought_level` describe the SDK-decoded snapshot. `current-mismatch` and `not-offered` compare current and offered values with the confirmed selection. `missing` means no qualifying selector survived, not necessarily that agy omitted one. In ACP SDK 2.12.0, new-session, resume and setter responses reach Pi without the notification validator. An unchanged echo can lose both selectors if offer names are absent: notification validation skips malformed entries and can default a malformed list to empty. Categories can also be missing or defaulted; `prior-id-uncategorized` is only an ID match without a category. Never merge prior values into a partial update.

`channel=new` and `channel=resumed` identify how the channel was opened, not the turn number. Both use ordered SDK-validated notifications. Before dispatch, a snapshot must repeat the known model and thought selector IDs, choices (including order) and current values, except for an explicitly requested change. Only a transition to a **different requested model** can add, remove or rename its thought selector or change its choices and default. A thought-only change or an unchanged-model confirmation does not grant this exception. Discovery uses the same rule without prompting. Pi must still confirm the exact offered pair, or the verified absence of a thought selector. A new default is not a fallback.

A configuration announcement before a resume reply or announcing the requested selector change is provisional. Pi compares the SDK-decoded announcement and the reply by option count and order, IDs, types, categories, current values and ordered choices (including group IDs and boundaries). Required names must be strings, but their display text, descriptions, opaque metadata and unrecognized extension fields are not compared. Only the reply supplies configuration. A repeated announcement must agree on these fields. Conflicting intermediate steps and a frame count still pending at the check latch a refusal; a later matching announcement cannot repair it. This never permits history or tool replay.

Conflicts, duplicate IDs or dropped entries block dispatch; a later reply cannot erase them. Once Pi starts processing a prompt, updates instead must keep the confirmed pair current and offered. For example, simply reordering choices fails the stricter pre-dispatch comparison but is permitted in a prompt. These boundaries reflect **local processing order**, not when agy emitted the bytes. For an unusable channel, inspect effects and start a separate Pi session or new worker, not a replay.

`config-seen-during-confirm=yes` means Pi's lazy stream reader saw a same-session config update while confirming the pair. Neither value timestamps agy's write or identifies the offending update. Even `yes` can accompany genuine later drift. A notification following the response, even in the same stdout write, can be processed after dispatch. Treat a refused prompt as possibly dispatched unless explicitly reported unsent: inspect effects, retain dirty state and start a separate Pi session or new worker. Do not replay it.

### Native compaction notices

When Pi can append custom entries, the primary client advertises ACP v1 `session.compaction`. It records matching `compaction_update` and `compaction_summary_chunk` notifications as ordered informational patches in `agy-native-compaction-v1` entries, **not** messages, Pi compactions or recovery checkpoints. A session-scoped digest groups patches: the first patch fixes position; chunks append (initially in progress), updates replace supplied fields, omitted fields stay unchanged and `null` or an empty summary clears content. Non-text payloads and opaque metadata are omitted. Each batch is limited to 256 patches and 64 KiB, with at most 64 blocks per replacement and 8,192 code units per text field. `truncated` marks clipping or lost patches. `clipped` means a field exceeded its limit; later status patches can still be recorded. `exhausted` means the batch filled and subsequent patches are dropped until the next drain. Events are best-effort and buffered until the native prompt's terminal stop (not an intermediate Pi tool call), agent completion or shutdown. Treat them as sensitive and potentially incomplete. A decrease in reported occupancy is neither evidence of compaction nor billable usage. Actual stock notifications and checkpoint behavior still require qualification.

### Private worker session state

Only an enrolled `pi-login` primary uses the worker's existing private writable `guest/agy-sessions/<binding>/<Pi session ID>/` alongside `guest/session/`, outside `guest/workspace/`. The binding includes the account, enrollment identity, logical worker, role and exact model/thinking route. A new work worker can send its fork as a bounded reference-only handoff with the new task; it does not inherit the parent's native state. Each fresh Sandbox gets its own disposable provisioned login and keyring, separate from the retained CLI tree, which is seeded only with `settings.json`. No second Sandbox or credential writeback. The private tree stays with the logical worker until explicit discard; do not publish it or include it as review input. Guest administrators can read guest state: only use trusted inputs and projects.

The lease checks the caller-visible owner and the admitted role: UID 0 for a reviewer, UID 1000 for work and integration. Sandbox virtiofs can present the same private tree as owned by the calling UID. A different owner is not accepted or repaired.

Resume requires that exact worker session, matching tools and system instructions, a clean mirror boundary and a fresh orderly detach. Legacy workers without a binding, missing state, changed instructions, interrupted tools or a shutdown failure may prevent continuation. A settled typed result is **not** evidence of a successful native detach. Inspect prior effects and explicitly start a new worker if needed. Do not delete, migrate or replay state to force a resume. The host limits below on checkpoint durability, tool-call IDs and ambiguous turns apply to workers too.

**Even a pre-dispatch failure can end worker continuity.** For example, startup or selector verification may fail after Pi records the run's input. The previous native record can still be clean and detached, but that does not authorize sending prior-run instructions beyond its last synchronized mirror. Inspect prior effects and start a new worker rather than replaying the input or editing the state.

The supervisor can escalate to Sandbox stop after 5 seconds, while native shutdown allows 10 seconds for close and 30 seconds for exit. A slower shutdown can therefore leave an accepted result without a fresh detach. Real shutdown timing and fresh-Sandbox ownership still require qualification.

### Private host session state

For a saved host Pi session on Linux, agy owns its model context. Pi mirrors observable events, not hidden native context. Pi stores `agy-sessions/<enrollment identity>/<Pi session ID>/` under its user agent directory. Only `cli/` is mounted writable from that store. On creation only the enrollment's top-level `settings.json` is seeded if present, not conversation databases, brain, logs, caches or unknown files. The dedicated keyring is supplied afresh from the read-only enrollment. Treat all vendor-managed state as sensitive: it can include native conversation databases, tool output, private logs and sign-in state. Do not share, export or commit it. State is retained; there is no automatic pruning. Discovery, `--no-session`, and managed workers do not use this host store.

Pi takes an exclusive lock (`/usr/bin/flock`, also held by Bubblewrap via `--sync-fd`) for the Pi session, even across account labels. The `.owners/` binding prevents a newly active account in a different window from silently inheriting the old account's transcript. An explicit confirmed account switch can send Pi history to the selected account; start a fresh Pi session to separate histories.

**Do not share a Pi session between builds that reconstruct agy context from Pi history and builds that store native sessions for `session/resume`. Do not downgrade mid-session.** If an older client sends an input and crashes before recording a reply, the newer build may mistake it for unsent input. Start a separate Pi session when changing between these versions.

Before first use Pi writes `initialized` in `session.json`. It records a retry boundary only for the sole fresh input appended after Pi admission in a non-forked session. That lets a transient verification or startup failure be retried. Until first dispatch, Pi records a digest for each matching persisted failure entry that this lease observed before attempting dispatch. This distinguishes local refusals (including declined consent) from unverified agy errors without storing the error text. A refusal does not grant handoff consent. With earlier history, choose an explicit transition again and enter a **new** question; earlier inputs go only in the reference history. Navigating the tree does not make old text new: the question must be appended after admission or navigation. The marker covers this lease only: a bare CLI directory, a fork, or an interrupted pre-existing transcript is not evidence of undispatched input.

**Repeated refusals before dispatch** can fill the 8 KiB `session.json` record. The number of receipts that fit depends on the other metadata (118 in one test, not a fixed quota). If the next receipt cannot be written, Pi can no longer prove that failure was local. The initial error may say `Unsafe or inconsistent agy session storage. Check permissions and session identity.` even when permissions are correct. Later attempts may report an agy transcript “without its native binding”. Restarting or renewing consent cannot restore missing evidence. Failure before acquiring the lease or any failed metadata write (including the initial input marker) can also block recovery. Keep the state intact, inspect prior effects and explicitly start a separate Pi session. Do not delete state to bypass the check or replay the request automatically.

After a completed `turn_end`, `session.json` records the native ID, enrollment, account, model and thought level, hashes of instructions and tool catalog, and a Pi leaf and projection hash. Native `session/resume` requires that same enrollment, matching model and hashes, and a Pi branch extending that leaf. Only user and custom-message text **after** the last synchronized boundary is sent, in order, in one request. This can include input retained after a proven pre-dispatch refusal. Selection-only toggles aren't turns. The exact model and thought level are confirmed again before every prompt.

After restart Pi additionally requires orderly close (including `sessionCapabilities.close`, acknowledgement, EOF and normal exit) and a successful native `session/resume`. The previous detach record is invalidated before reopening the native state, even without a new prompt. The adapter checks content at the stdout frame boundary, drops visible out-of-window trailing content and rejects replay observed during resume. A successful resume does not prove that every native checkpoint was flushed or rule out rollback to an older checkpoint. No automatic replay or exactly-once guarantee. Missing state, unexpected history replay, failed resume, or drift without an explicit transition stop the turn for recovery rather than creating a replacement.

**Tool calls across restarts:** Pi does not automatically replay tool effects on native resume. The bridge tracks consumed ACP tool-call IDs only for its lifetime in a temporary SQLite database on disk. A new bridge after restart has a fresh ledger. If agy sends a previously used ID again, Pi may accept it as a **new** call subject to the full validation and approval policy. There is no cross-restart deduplication or exactly-once guarantee. Check prior effects before approving repeated actions.

**Late output:** Only a reused **durable** channel (host or enrolled worker) gets an extra selector confirmation to order earlier writes before the next prompt. Ephemeral sessions, including dedicated worker trials, can attribute separately delivered late content to a later prompt, even when a single large stdout write spans multiple OS reads. Ambiguous content spanning request windows can stop the turn, including at EOF. ACP v1 provides no prompt ID on ordinary updates: an agent that first emits stale content inside a later valid prompt cannot be distinguished from a conforming agent by timing alone.

If backpressure pauses stdout, the adapter classifies deferred bytes against the request window active when reading resumes, not when those bytes arrived. This does not reorder the durable selector confirmation. ACP SDK 2.12.0 normally drains the adapter eagerly into a separate unbounded queue, so the pause rarely engages and does not bound total memory use.

Only an explicit transition (confirmed account change, or a confirmed fork, tree navigation or provider/model change) can send a bounded, reference-only Pi handoff in a new native thread. It is not native continuation. The limits remain 256 messages / 64 KiB; no truncation or interpretation of checkpoint summaries as verified replacements. A missing or unresolved prior state cannot be recovered this way.

Pi persists a dirty marker **before** dispatch and does not clear it during a pending tool continuation. If a crash or cancellation leaves that marker, even a technically resumable native database cannot establish whether the user prompt or a tool already ran. Check the last turn's effects and start a new Pi session instead of replaying it. Close a competing Pi window before opening the same session here. A separate host launcher process group permits Pi to handle a terminal SIGHUP and close its thread; it does not protect against cgroup-wide termination. Orderly close can take up to 10 seconds for ACP close, 30 seconds for EOF and bounded teardown. Account transitions close the old runtime before changing the selected account. If close fails, check the prior effects and use a fresh session to change accounts.

**Known limits:** manual `/retry` markers and `!` / `!!` bash records can prevent proving a matching branch. No input is silently discarded to keep going. On the Pi fork with `pendingToolContinuation`, steering, worker completions, follow-ups and context-only notices arriving during a tool wait for native prompt completion. Use `triggerTurn: false` for context-only messages; omitted `triggerTurn` while streaming queues a trigger on this fork. Queued input is in memory until Pi delivers it. On interruption, inspect the unsent queue and the prior effects before clearing it; a crash can lose undelivered input. Older Pi runtimes without this hook cannot safely interleave such notices. Never resend the interrupted request or repeat a tool automatically. An enrollment change during a turn can likewise leave a completed response unsynchronized. Inspect effects before starting a separate session.

**Migration:** an older Pi file containing agy turns but no native binding is not an unused session. Start a new Pi session or explicitly fork a settled branch for bounded handoff. External dedicated credential sources remain subject to the original launcher exclusions and owner, seal and canonical-path checks. They are not granted the special Pi-directory path exception reserved for standard enrollments.

## Notes / gotchas

- Tool/RPC abort and whole-run cancellation have different guarantees. An abort delivered to the active `acp_delegate` call runs its bounded bridge/process teardown before that call settles. Whole-run cancellation revokes authority and closes RPC; exact Sandbox stop/removal is its containment boundary, and it does not claim to await guest ACP cleanup acknowledgement.
- `acp_delegate` waits for its initial ACP turn and then for already-claimed durable completions only within the single fixed 30-second maximum window described above. It does not keep every ACP session alive indefinitely. Set `notifyOnExit: false` for intentionally long-lived shell work that should return its handle without holding this bounded delegate open; its normal logs and explicit status/read tools remain available, but no ACP completion prompt is promised. The retained association is in memory and exact to that Pi+ACP session; it is not resumed after Pi restart, extension reload, ACP disconnect, or a new delegate call. A future main-agent mode can reuse the same session driver and MCP bridge with a different lifetime/authority policy, but this extension does not implement that mode.
- The MCP token is a session-scoping capability, not a sandbox boundary. The pilot's per-run name avoids collision with preconfigured servers; ACP does not provide independent route attestation from a compromised agent. Continue to run untrusted agents inside the normal managed worker/sandbox boundary.
- Process cleanup verifies only direct leader settlement observed by Node and readable Linux/macOS processes that retain Pi's random ownership marker. Once the leader exits (including during the `SIGTERM` phase), Pi no longer signals or verifies the numeric process group; unmarked or unreadable helpers can therefore escape even if they remain in the original group. Helpers that start another group/session or strip the marker are also outside the proof. The marker is random and reused only within one launch tree; scanning is synchronous and bounded by the platform process table. The bridge does not claim whole-tree containment.
- Pi advertises no ACP-client filesystem or terminal capability, and filesystem/shell work should return through MCP. This does **not** make agent-native actions Pi-governed: anything the ACP agent runtime auto-allows internally bypasses Pi hooks. Keep the agent's native-action policy explicit and sandboxed. Whether official `agy` can be configured to prefer MCP for every relevant action remains a live-trial qualification item, not a property proven by this offline bridge.
- Only final Pi tool content and structured content are converted to MCP tool results; Pi's internal `details` remain internal.
- The included offline tests use a fake ACP agent, benign helper subprocesses, the strict official MCP 1.26 client, and a real Pi `AgentSession` with a faux provider. They cover real `read`, discovery, nested dispatch/provenance, role-tool exclusion, dynamic disablement, a real `tool_call` veto, token isolation, immediate handles, fast/delayed and notify-off real-shell behavior, synthetic worker-shaped completions, the fixed window, busy serialization, exact-session independence, duplicate/rejected/uncertain/detached handling, preservation of confirmed turns, explicit cancellation, deadline/transport loss, leader-first and graceful helper reaping, socket removal, bridge teardown, opt-in managed registration/allowlisting, and guest-plus-host result-admission gating without credentials or inference.

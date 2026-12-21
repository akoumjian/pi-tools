import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";

const MAX_PENDING = 16;

/** ACP grants passage to a private Pi tool route, never approval of its arguments or execution. */
export function createPiToolPermission(
  serverName: string,
  activeNames: () => string[],
  signal: AbortSignal
) {
  let activeSession: string | undefined;
  const pending: string[] = [];
  const finishTurn = () => { activeSession = undefined; pending.length = 0; };

  // ACP IDs are opaque, not monotonic. Exact replay protection needs history for the
  // entire private bridge, including denied requests. Keep it off the JS heap in a
  // temporary, spillable database; the page-cache target is not an ID-count limit.
  let database: import("node:sqlite").DatabaseSync | undefined;
  let insert: import("node:sqlite").StatementSync | undefined;
  let closed = false;
  const close = () => {
    closed = true;
    finishTurn();
    insert = undefined;
    database?.close();
    database = undefined;
  };
  signal.addEventListener("abort", close, { once: true });
  function firstRequest(id: string): boolean {
    try {
      if (!insert) {
        const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
        database = new sqlite.DatabaseSync(""); // Private temporary database, deleted on close.
        database.exec("PRAGMA cache_size = -512; CREATE TABLE seen(id BLOB PRIMARY KEY) WITHOUT ROWID");
        insert = database.prepare("INSERT INTO seen VALUES (?) ON CONFLICT(id) DO NOTHING");
      }
      // Preserve exact JS string equality, including embedded NULs and unpaired surrogates.
      return insert.run(Buffer.from(id, "utf16le")).changes === 1;
    } catch {
      // Never reopen an empty index after a storage failure or spend outstanding grants.
      close();
      throw new Error("ACP tool routing closed: unable to track permission request IDs.");
    }
  }

  return {
    beginTurn(sessionId: string) {
      finishTurn();
      if (!closed && !signal.aborted) activeSession = sessionId;
    },
    finishTurn,
    acknowledge(params: RequestPermissionRequest): RequestPermissionResponse {
      const cancelled: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
      if (!activeSession || params.sessionId !== activeSession || signal.aborted) return cancelled;
      const { name, toolCallId } = params.toolCall;
      if (typeof toolCallId !== "string" || !toolCallId || toolCallId.length > 256 || !firstRequest(toolCallId)) return cancelled;
      const names = activeNames().filter((candidate) => `mcp_${serverName}_${candidate}` === name);
      if (names.length !== 1 || pending.length >= MAX_PENDING) return cancelled;
      const tool = names[0]!;
      const options = params.options.filter((option) => option.kind === "allow_once");
      const optionId = options.length === 1 ? options[0]?.optionId : undefined;
      if (!optionId || params.options.filter((option) => option.optionId === optionId).length !== 1) return cancelled;
      pending.push(tool);
      return { outcome: { outcome: "selected", optionId } };
    },
    consume(name: string): boolean {
      if (!activeSession || signal.aborted) return false;
      const index = pending.indexOf(name);
      if (index < 0) return false;
      pending.splice(index, 1);
      return true;
    }
  };
}

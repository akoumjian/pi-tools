import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";

const MAX_PENDING = 16;
const MAX_CALL_IDS = 512;

/** ACP grants passage to a private Pi tool route, never approval of its arguments or execution. */
export function createPiToolPermission(
  serverName: string,
  activeNames: () => string[],
  signal: AbortSignal
) {
  let activeSession: string | undefined;
  const seen = new Set<string>();
  const pending: string[] = [];
  const finishTurn = () => { activeSession = undefined; pending.length = 0; };
  signal.addEventListener("abort", finishTurn, { once: true });

  return {
    beginTurn(sessionId: string) {
      finishTurn();
      if (!signal.aborted) activeSession = sessionId;
    },
    finishTurn,
    acknowledge(params: RequestPermissionRequest): RequestPermissionResponse {
      const cancelled: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
      if (!activeSession || params.sessionId !== activeSession || signal.aborted) return cancelled;
      const { name, toolCallId } = params.toolCall;
      if (!toolCallId || toolCallId.length > 256 || seen.has(toolCallId) || seen.size >= MAX_CALL_IDS) return cancelled;
      seen.add(toolCallId);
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

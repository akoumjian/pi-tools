import { randomUUID } from "node:crypto";

type AcpDelegateActivityEntry = {
  sessionId: string;
  state: "active" | "unresolved";
};

type AcpDelegateActivityHolder = {
  version: 1;
  entries: Map<string, AcpDelegateActivityEntry>;
  listeners: Set<() => void>;
};

const HOLDER_KEY = Symbol.for("@akoumjian/pi-tools/acp-delegate-activity");

function holder(): AcpDelegateActivityHolder {
  const existing = Reflect.get(globalThis, HOLDER_KEY) as AcpDelegateActivityHolder | undefined;
  if (existing) {
    if (existing.version !== 1 || !(existing.entries instanceof Map) || !(existing.listeners instanceof Set)) {
      throw new Error("Incompatible ACP delegate activity holder.");
    }
    return existing;
  }
  const created: AcpDelegateActivityHolder = { version: 1, entries: new Map(), listeners: new Set() };
  Reflect.set(globalThis, HOLDER_KEY, created);
  return created;
}

export type AcpDelegateActivityHandle = {
  complete(): void;
  unresolved(): void;
};

export function beginAcpDelegateActivity(sessionId: string): AcpDelegateActivityHandle {
  if (!sessionId) throw new Error("ACP delegate activity requires an exact Pi session ID.");
  const state = holder();
  const token = randomUUID();
  state.entries.set(token, { sessionId, state: "active" });
  notify(state);
  let completed = false;
  return {
    complete() {
      if (completed) return;
      completed = true;
      state.entries.delete(token);
      notify(state);
    },
    unresolved() {
      if (completed) return;
      state.entries.set(token, { sessionId, state: "unresolved" });
      notify(state);
    }
  };
}

export function acpDelegateActivityStatus(sessionId?: string): { active: number; unresolved: number; total: number } {
  let active = 0;
  let unresolved = 0;
  for (const entry of holder().entries.values()) {
    if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
    if (entry.state === "active") active += 1;
    else unresolved += 1;
  }
  return { active, unresolved, total: active + unresolved };
}

export function subscribeAcpDelegateActivity(listener: () => void): () => void {
  const state = holder();
  state.listeners.add(listener);
  return () => state.listeners.delete(listener);
}

function notify(state: AcpDelegateActivityHolder): void {
  for (const listener of state.listeners) {
    try { listener(); } catch { /* Activity observers never own delegate lifecycle. */ }
  }
}

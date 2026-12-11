import { AsyncLocalStorage } from "node:async_hooks";

export type RoutedAsyncCompletionSource = "shell" | "worker";

export type RoutedAsyncCompletionRequest = {
  piSessionId: string;
  source: RoutedAsyncCompletionSource;
  id: string;
};

export type RoutedAsyncCompletionClaim = {
  complete(payload: Readonly<Record<string, unknown>>): boolean;
  release(): boolean;
};

export type AsyncCompletionOrigin = {
  claim(request: RoutedAsyncCompletionRequest): RoutedAsyncCompletionClaim | undefined;
};

// Pi loads each extension separately, so module-local storage does not span
// ACP's MCP dispatch and the receiving async-shell or worker extension.
const STORAGE_KEY = Symbol.for("@akoumjian/pi-tools/async-completion-origin/v1");

function originStorage(): AsyncLocalStorage<AsyncCompletionOrigin> {
  const existing: unknown = Reflect.get(globalThis, STORAGE_KEY);
  if (existing instanceof AsyncLocalStorage) return existing;
  if (existing !== undefined) throw new Error("Incompatible async completion origin storage.");
  const storage = new AsyncLocalStorage<AsyncCompletionOrigin>();
  Object.defineProperty(globalThis, STORAGE_KEY, { value: storage });
  return storage;
}

export function runWithAsyncCompletionOrigin<T>(origin: AsyncCompletionOrigin, callback: () => T): T {
  return originStorage().run(origin, callback);
}

export function claimRoutedAsyncCompletion(
  request: RoutedAsyncCompletionRequest
): RoutedAsyncCompletionClaim | undefined {
  return originStorage().getStore()?.claim(request);
}

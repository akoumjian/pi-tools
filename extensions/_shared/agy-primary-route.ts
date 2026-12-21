export const AGY_PRIMARY_PROVIDER = "agy";
export const AGY_PRIMARY_API = "agy-acp-primary";
export const AGY_CONTEXT_NOTICE = "agy manages its own context. Pi compaction is unavailable.";

export function isAgyPrimaryModel(model: { provider: string; api: string } | undefined): boolean {
  return model?.provider === AGY_PRIMARY_PROVIDER && model.api === AGY_PRIMARY_API;
}
export const AGY_PRIMARY_LEVELS = { minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh" } as const;
export const MANAGED_AGY_PRIMARY_ROUTE_ENV = "PI_WORKER_AGY_PRIMARY_ROUTE";
export const WORKER_AGY_SESSION_ENV = "PI_WORKER_AGY_SESSION";
/** Private launch manifest only. Identity binds the account, seal, route, role and logical worker. */
export type WorkerAgyBinding = { identity: string; initial: boolean };
export type WorkerAgySession = WorkerAgyBinding & { sessionId: string; sessionFile: string; workerId: string; runId: string; role: string; route: string };

/** ACP ids are data, never model aliases, command-line options or paths. */
export function isGeminiId(id: unknown): id is string {
  return typeof id === "string" && id.length <= 128 && /^gemini-[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(id);
}

export function assertManagedAgyPrimaryRoute(selection: string, role: string): void {
  const [ref, level, extra] = selection.split(":");
  if (!["work", "review", "integration"].includes(role) || !ref?.startsWith(`${AGY_PRIMARY_PROVIDER}/`) ||
      !isGeminiId(ref.slice(AGY_PRIMARY_PROVIDER.length + 1)) || !level || extra !== undefined || (level !== "off" && !Object.hasOwn(AGY_PRIMARY_LEVELS, level))) {
    throw new Error("agy primary requires an exact Gemini model, thinking level and supported worker role.");
  }
}

/** The launch manifest is not an offer. Match the account's registered Pi model before mounting anything. */
export function offersAgyRoute(models: readonly { provider: string; id: string; api: string; reasoning: boolean; thinkingLevelMap?: object }[], selection: string): boolean {
  const [ref, level] = selection.split(":");
  const model = models.find(item => isAgyPrimaryModel(item) && `${item.provider}/${item.id}` === ref);
  if (!model || !level) return false;
  if (!model.reasoning) return level === "off";
  return !!model.thinkingLevelMap && Object.hasOwn(model.thinkingLevelMap, level) && Reflect.get(model.thinkingLevelMap, level) === level;
}

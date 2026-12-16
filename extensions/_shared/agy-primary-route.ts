import { MANAGED_PERSONAL_AGY_MODEL } from "./agy-personal-contract.js";

export const AGY_PRIMARY_PROVIDER = "agy";
export const AGY_PRIMARY_API = "agy-acp-primary";

export function isAgyPrimaryModel(model: { provider: string; api: string } | undefined): boolean {
  return model?.provider === AGY_PRIMARY_PROVIDER && model.api === AGY_PRIMARY_API;
}
export const AGY_PRIMARY_MODEL = MANAGED_PERSONAL_AGY_MODEL;
export const AGY_PRIMARY_LEVELS = { low: "low", medium: "medium", high: "high", xhigh: "xhigh" } as const;
export const MANAGED_AGY_PRIMARY_ROUTE_ENV = "PI_WORKER_AGY_PRIMARY_ROUTE";

export function assertManagedAgyPrimaryRoute(selection: string, role: string): void {
  const prefix = `${AGY_PRIMARY_PROVIDER}/${AGY_PRIMARY_MODEL}:`;
  if (!["work", "review", "integration"].includes(role) || !selection.startsWith(prefix) || !Object.hasOwn(AGY_PRIMARY_LEVELS, selection.slice(prefix.length))) {
    throw new Error("agy primary requires an exact Hydrogen thinking level and a supported worker role.");
  }
}

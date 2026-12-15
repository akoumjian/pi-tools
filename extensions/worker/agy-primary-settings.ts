import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import path from "node:path";
import { MANAGED_PERSONAL_AGY_LIVE_MODE } from "../_shared/agy-personal-contract.js";
import { assertManagedAgyPrimaryRoute } from "../_shared/agy-primary-route.js";
import type { ManagedPersonalAgyLiveTrialSelection } from "./agy-personal.js";

type WorkIdentity = Pick<ManagedPersonalAgyLiveTrialSelection, "workerId" | "runId"> & { modelSelection: string; role: string };

/** Operator-owned input; user/model tool arguments never supply mount sources. */
export function readAgyPrimarySandboxSelection(agentDir: string, input: WorkIdentity): ManagedPersonalAgyLiveTrialSelection {
  assertManagedAgyPrimaryRoute(input.modelSelection, input.role);
  const configPath = path.join(agentDir, "agy-sandbox.json");
  let fd: number;
  try { fd = openSync(configPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("agy primary Sandbox requires an operator-owned agy-sandbox.json.");
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.size > 8192) {
      throw new Error("agy-sandbox.json must be an owner-only, bounded ordinary file.");
    }
    const config = JSON.parse(readFileSync(fd, "utf8"));
    if (config?.version !== 1 || Object.keys(config).some(key => !["version", "credentialSource", "readFixture"].includes(key))) {
      throw new Error("Invalid agy-sandbox.json schema version or fields.");
    }
    // The existing host admission revalidates the dedicated paths and bounded file manifest before mounting.
    return { version: 1, mode: MANAGED_PERSONAL_AGY_LIVE_MODE, workerId: input.workerId, runId: input.runId,
      liveTrial: { account: "dedicated-test-account", egress: "sandbox-guest-network" },
      credentialSource: config.credentialSource, readFixture: config.readFixture };
  } finally { closeSync(fd); }
}

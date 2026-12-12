#!/usr/bin/env node
import { spawn } from "node:child_process";

const bdPath = process.argv[2];
const processToken = process.argv[3];
if (!bdPath || !processToken || typeof process.send !== "function") {
  throw new Error("Usage: worker-route-supervisor.mjs <bd-path> <process-token> with IPC");
}

let routeCompleted = false;
let parentRequestedExit = false;
process.on("SIGTERM", () => {});

const route = spawn(bdPath, ["where", "--json"], {
  cwd: process.cwd(),
  env: { ...process.env, PI_WORKER_JOB_TOKEN: processToken, BD_DISABLE_EVENT_FLUSH: "1" },
  stdio: ["ignore", "pipe", "pipe"]
});
route.stdout.pipe(process.stdout, { end: false });
route.stderr.pipe(process.stderr, { end: false });

function reportRouteComplete(message) {
  if (routeCompleted) return;
  routeCompleted = true;
  try { process.send({ type: "route-complete", ...message }); } catch {}
}

route.once("error", (error) => reportRouteComplete({ code: null, signal: null, error: error.message }));
route.once("close", (code, signal) => reportRouteComplete({ code, signal }));

process.on("message", (message) => {
  if (!message || typeof message !== "object") return;
  if (message.type === "signal" && (message.signal === "SIGTERM" || message.signal === "SIGKILL")) {
    process.kill(0, message.signal);
    return;
  }
  if (message.type === "exit" && routeCompleted) {
    parentRequestedExit = true;
    process.exitCode = 0;
    process.disconnect();
  }
});

process.once("disconnect", () => {
  if (parentRequestedExit) return;
  try { process.kill(0, "SIGKILL"); } catch { process.exit(1); }
});

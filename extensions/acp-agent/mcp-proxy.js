#!/usr/bin/env node
import net from "node:net";

const MAX_LINE_BYTES = 1_048_576;
const args = parseArgs(process.argv.slice(2));
const socket = net.createConnection(args.socket);
let stdinBuffer = "";
let socketBuffer = "";
let closed = false;

const fail = (message) => {
  if (closed) return;
  closed = true;
  process.stderr.write(`pi-acp MCP proxy: ${message}\n`);
  socket.destroy();
  process.exitCode = 1;
};

socket.setEncoding("utf8");
socket.once("connect", () => socket.write(`${JSON.stringify({ auth: args.token })}\n`));
socket.on("data", (chunk) => {
  socketBuffer += chunk;
  if (Buffer.byteLength(socketBuffer) > MAX_LINE_BYTES) return fail("bridge response exceeded the line limit");
  let newline;
  while ((newline = socketBuffer.indexOf("\n")) >= 0) {
    const line = socketBuffer.slice(0, newline);
    socketBuffer = socketBuffer.slice(newline + 1);
    if (line) process.stdout.write(`${line}\n`);
  }
});
socket.once("error", (error) => fail(error.message));
socket.once("close", () => {
  if (!closed) {
    closed = true;
    process.exitCode = 0;
  }
});

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdinBuffer += chunk;
  if (Buffer.byteLength(stdinBuffer) > MAX_LINE_BYTES) return fail("MCP request exceeded the line limit");
  let newline;
  while ((newline = stdinBuffer.indexOf("\n")) >= 0) {
    const line = stdinBuffer.slice(0, newline);
    stdinBuffer = stdinBuffer.slice(newline + 1);
    if (line) socket.write(`${line}\n`);
  }
});
process.stdin.once("end", () => socket.end());
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => socket.destroy());

function parseArgs(values) {
  let socketPath;
  let token;
  for (let index = 0; index < values.length; index += 2) {
    const key = values[index];
    const value = values[index + 1];
    if (!value) throw new Error(`Missing value for ${key ?? "argument"}`);
    if (key === "--socket") socketPath = value;
    else if (key === "--token") token = value;
    else throw new Error(`Unknown argument: ${key}`);
  }
  if (!socketPath || !token) throw new Error("Usage: mcp-proxy.js --socket PATH --token TOKEN");
  return { socket: socketPath, token };
}

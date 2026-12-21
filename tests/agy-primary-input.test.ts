import assert from "node:assert/strict";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { primaryInput } from "../extensions/acp-agent/primary-model.js";

function messageChunk(text: string) {
  return Buffer.from(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "one",
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } }));
}
const chunk = messageChunk("héllo");
const response = Buffer.from('{"jsonrpc":"2.0","id":1,"result":{"stopReason":"end_turn"}}\n');

test("normal EOF followed by close preserves all queued frames for a slow reader", async () => {
  const stdout = new PassThrough();
  const reader = primaryInput(stdout, { window: { id: 1 } }).getReader();
  const frames = [chunk, messageChunk(" world")].map(part => Buffer.concat([part, Buffer.from("\n")]));
  frames.push(response);
  const closed = once(stdout, "close");
  stdout.end(Buffer.concat(frames));
  // Let both end and close fire before consuming even the first queued frame.
  await closed;
  for (const frame of frames) assert.deepEqual(await reader.read(), { done: false, value: frame });
  assert.deepEqual(await reader.read(), { done: true, value: undefined });
  await reader.closed;
});

test("unterminated stale content at EOF errors once instead of throwing in the parent", async () => {
  const stdout = new PassThrough();
  const gate = { window: { id: 1 } };
  const reader = primaryInput(stdout, gate).getReader();
  stdout.write(Buffer.concat([response, chunk]));
  assert.deepEqual((await reader.read()).value, response);
  gate.window = { id: 2 };
  const closed = once(stdout, "close");
  stdout.end();
  await assert.rejects(reader.read(), /Ambiguous agy content/);
  await closed;
  assert.doesNotThrow(() => stdout.emit("error", new Error("late pipe error")));
});

test("fragments, invalid JSON and a valid final frame without LF reach the SDK in order", async () => {
  const stdout = new PassThrough();
  const reader = primaryInput(stdout, { window: { id: 1 } }).getReader();
  const invalid = Buffer.from("not json\n");
  const bytes = Buffer.concat([chunk, Buffer.from("\r\n"), invalid, chunk]);
  for (const byte of bytes) stdout.write(Buffer.of(byte));
  stdout.end();
  assert.deepEqual((await reader.read()).value, Buffer.concat([chunk, Buffer.from("\r\n")]));
  assert.deepEqual((await reader.read()).value, invalid);
  assert.deepEqual((await reader.read()).value, chunk);
  assert.equal((await reader.read()).done, true);
});

for (const event of ["cancel", "error", "close"]) {
  test(`partial frame: ${event} followed by EOF cannot terminate the stream twice`, async () => {
    const stdout = new PassThrough();
    const reader = primaryInput(stdout, { window: { id: 1 } }).getReader();
    stdout.write(chunk.subarray(0, 11));
    const pending = reader.read();
    if (event === "cancel") {
      await reader.cancel();
      assert.equal((await pending).done, true);
    } else {
      if (event === "error") stdout.emit("error", new Error("pipe failed"));
      else stdout.destroy();
      await assert.rejects(pending, /pipe failed|closed before EOF/);
    }
    assert.doesNotThrow(() => {
      stdout.emit("end");
      stdout.emit("error", new Error("late pipe error"));
      stdout.emit("close");
    });
    assert.equal(stdout.destroyed, true);
  });
}

test("pipe pressure pauses between raw reads without losing later valid content", async () => {
  const stdout = new PassThrough({ highWaterMark: 8 });
  const reader = primaryInput(stdout, { window: { id: 1 } }).getReader();
  const frame = Buffer.concat([chunk, Buffer.from("\n")]);
  stdout.write(frame);
  assert.equal(stdout.isPaused(), true);
  stdout.end(frame);
  assert.deepEqual((await reader.read()).value, frame);
  assert.deepEqual((await reader.read()).value, frame);
  assert.equal((await reader.read()).done, true);
});

import assert from "node:assert/strict";
import test from "node:test";
import type { ToolCall } from "@earendil-works/pi-ai";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { isResultPage, MAX_RESULT_BYTES, resultPageReader, ToolResultPages } from "../extensions/_shared/tool-result-pages.js";

function setup() {
  const events = createEventBus();
  const read = resultPageReader({ events });
  const session = "fixture-session";
  const model = "fixture-model";
  const id = "agy-read-fixture";
  const call: ToolCall = { id, name: "read_many", type: "toolCall", arguments: {} };
  const content = JSON.stringify([{ type: "text", text: `header:\n${"🔑\t\"\\\0".repeat(80_000)}` }, { type: "text", text: "tail" }]);
  const history = [JSON.stringify(["toolResult", "PRIVATE_CALL_ID", "shell_read", true, JSON.parse(content)])];
  function turn(sessionId = session) {
    const controller = new AbortController();
    const pages = new ToolResultPages(events, sessionId, model, controller.signal, history, () => call);
    return { controller, pages };
  }
  return { session, model, id, call, content, read, turn };
}

test("page responses stay bounded for escaped content over the MCP line limit without copying private call metadata", () => {
  const { session, model, id, call, content, read, turn } = setup();
  const { controller, pages } = turn();
  assert.ok(Buffer.byteLength(content) > 1_048_576);
  let page = pages.first(content, true)!;
  let bytes = 0;
  const parts: string[] = [];
  for (;;) {
    assert.ok(Buffer.byteLength(JSON.stringify([{ type: "text", text: page.text }])) <= MAX_RESULT_BYTES);
    assert.equal(page.byteStart, bytes);
    const body = page.text.slice(page.text.indexOf("\n") + 1);
    assert.ok(body.length > 0 && Buffer.from(body).toString("utf8") === body);
    parts.push(body);
    bytes += Buffer.byteLength(body);
    assert.equal(page.byteEndExclusive, bytes);
    if (!page.continuation) break;
    const file = page.continuation;
    call.arguments = { files: [file] };
    page = read(session, model, id, file)!;
  }
  assert.equal(bytes, Buffer.byteLength(content));
  assert.equal(parts.join(""), content);
  controller.abort();
});

test("result page cursors require a matching live session, admitted pending call and exact signed position", () => {
  const { session, model, id, call, content, read, turn } = setup();
  const { controller, pages } = turn();
  assert.equal(pages.first("different", true), undefined, "refuse unexpected history shape");
  const file = pages.first(content, true)!.continuation!;
  assert.ok(isResultPage(file));
  assert.equal(read(session, model, id, file), undefined, "different arguments");
  call.arguments = { files: [file] };
  assert.ok(read(session, model, id, file));
  assert.equal(read("fork", model, id, file), undefined);
  // Same bus, model, pending call and history; neither live session may use the other's cursor.
  const fork = turn("fork");
  const foreign = fork.pages.first(content, true)!.continuation!;
  assert.equal(read("fork", model, id, file), undefined);
  call.arguments = { files: [foreign] };
  assert.ok(read("fork", model, id, foreign));
  assert.equal(read(session, model, id, foreign), undefined);
  fork.controller.abort();
  call.arguments = { files: [file] };
  assert.ok(read(session, model, id, file));
  assert.equal(read(session, "other", id, file), undefined);
  assert.equal(read(session, model, `${id}/1`, file), undefined);
  call.name = "other";
  assert.equal(read(session, model, id, file), undefined);
  call.name = "read_many";
  for (const fake of [
    { ...file, path: "fixture.txt" }, { ...file, cursor: "malformed" }, { ...file, cursor: file.cursor.replace("[0,", "[1,") },
    { ...file, cursor: file.cursor + "." }, { ...file, cursor: file.cursor.replace(/\..+$/, "." + "a".repeat(43)) }
  ]) {
    assert.ok(isResultPage(fake));
    call.arguments = { files: [fake] };
    assert.equal(read(session, model, id, fake), undefined);
  }
  call.arguments = { files: [file] };
  controller.abort();
  assert.equal(read(session, model, id, file), undefined);
  assert.equal(pages.first(content, true), undefined);
  const fresh = turn();
  assert.ok(fresh.pages.first(content, true));
  assert.equal(read(session, model, id, file), undefined, "prior turn cursor is not reusable");
  fresh.controller.abort();
});

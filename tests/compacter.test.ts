import assert from "node:assert/strict";
import test from "node:test";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import compacterExtension, {
  buildCompacterTranscript,
  chunkTexts,
  classifyAnthropicFailure,
  createSummarizationBudget,
  parseCompacterCommandArgs
} from "../extensions/compacter/index.js";

test("/compacter explains agy context ownership even with a different summary model", async () => {
  let run!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
  compacterExtension({
    on() {},
    registerCommand(_name: string, command: { handler: typeof run }) { run = command.handler; }
  } as unknown as ExtensionAPI);
  const notices: string[] = [];
  const ctx = {
    model: { provider: "agy", api: "agy-acp-primary" },
    ui: { notify(message: string) { notices.push(message); } },
    compact() { assert.fail("unexpected compaction"); }
  } as unknown as ExtensionCommandContext;
  await run("--model alt/other", ctx);
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /agy manages its own context/);
});

test("parseCompacterCommandArgs treats empty args as manual compaction", () => {
  assert.deepEqual(parseCompacterCommandArgs(""), { action: "run" });
});

test("parseCompacterCommandArgs supports model override and trailing instructions", () => {
  assert.deepEqual(parseCompacterCommandArgs("--model anthropic/claude-sonnet-4-6 focus on decisions"), {
    action: "run",
    model: "anthropic/claude-sonnet-4-6",
    instructions: "focus on decisions"
  });
  assert.deepEqual(parseCompacterCommandArgs("--model=anthropic/claude-opus-4-7 -- focus on errors"), {
    action: "run",
    model: "anthropic/claude-opus-4-7",
    instructions: "focus on errors"
  });
});

test("parseCompacterCommandArgs supports explicit management subcommands", () => {
  assert.deepEqual(parseCompacterCommandArgs("status"), { action: "status" });
  assert.deepEqual(parseCompacterCommandArgs("on"), { action: "on" });
  assert.deepEqual(parseCompacterCommandArgs("off"), { action: "off" });
  assert.deepEqual(parseCompacterCommandArgs("toggle"), { action: "toggle" });
  assert.throws(() => parseCompacterCommandArgs("status now"), /does not accept extra arguments/);
});

test("chunkTexts splits oversized text and keeps chunks within the token budget", () => {
  const chunks = chunkTexts(["a".repeat(100), "b".repeat(100), "c".repeat(100)], 25, "item");
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => chunk.tokens <= 35));
});

test("createSummarizationBudget leaves input budget below model context", () => {
  const budget = createSummarizationBudget({ contextWindow: 200_000, maxTokens: 16_384 }, 16_384);
  assert.equal(budget.finalMaxTokens, 13_107);
  assert.equal(budget.intermediateMaxTokens, 4_096);
  assert.equal(budget.chunkInputTokens, 40_000);
});

test("compacter builds a normalized transcript that preserves system and user payloads", () => {
  const transcript = buildCompacterTranscript("COMPACTION_PAYLOAD_SENTINEL");
  assert.match(getCurrentSystemPrompt(transcript.messages), /context summarization assistant/);
  assert.equal(transcript.messages[1]?.role, "user");
  assert.match(JSON.stringify(transcript.messages[1]), /COMPACTION_PAYLOAD_SENTINEL/);
  assert.equal("systemPrompt" in transcript, false);
});

test("classifyAnthropicFailure distinguishes 429 usage limits from overloads", () => {
  assert.equal(
    classifyAnthropicFailure('429 {"error":{"type":"rate_limit_error","message":"usage limit exceeded"}}'),
    "Anthropic usage or quota limit (HTTP 429, not a server-busy 529)"
  );
  assert.equal(
    classifyAnthropicFailure('529 {"error":{"type":"overloaded_error","message":"Overloaded"}}'),
    "Anthropic temporary overload (normally HTTP 529)"
  );
  assert.equal(classifyAnthropicFailure("plain error"), undefined);
});

import assert from "node:assert/strict";
import path from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI, type ExtensionUIContext, type ProviderConfig } from "@earendil-works/pi-coding-agent";

/** A real Pi session with an interrupted native run. Senders use its bound extension API, not a mock queue. */
export async function heldNativeQueue(cwd: string) {
  const settings = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const runtime = await ModelRuntime.create({ modelsPath: null, authPath: path.join(cwd, "unused-auth"), refreshOnCreate: false });
  let api!: ExtensionAPI;
  let calls = 0;
  const config: ProviderConfig & { pendingToolContinuation(): undefined } = {
    name: "Synthetic interrupted provider", baseUrl: "https://unused.invalid", apiKey: "fixture", api: "openai-completions",
    models: [{ id: "fixture", name: "fixture", reasoning: false, input: ["text"], contextWindow: 32_000, maxTokens: 256, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    pendingToolContinuation() { return undefined; },
    streamSimple(model) {
      calls++;
      api.sendMessage({ customType: "prior", content: "held context", display: false }, { triggerTurn: false });
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "error", reason: "error", error: {
        role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [], stopReason: "error", errorMessage: "interrupted fixture", timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
      } });
      return stream;
    }
  };
  runtime.registerProvider("fixture", config);
  const loader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager: settings, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [{ name: "sender", factory(extension) { api = extension; } }] });
  await loader.reload();
  const { session } = await createAgentSession({ cwd, agentDir: cwd, settingsManager: settings, modelRuntime: runtime, resourceLoader: loader, sessionManager: SessionManager.inMemory(cwd), model: runtime.getModel("fixture", "fixture")!, tools: [] });
  await session.bindExtensions({ mode: "json", uiContext: { notify() {} } as unknown as ExtensionUIContext });
  await session.prompt("start");
  assert.equal(session.pendingMessageCount, 1);
  function verify(customType: string, input: unknown) {
    assert.equal(calls, 1);
    assert.equal(session.isIdle, true);
    assert.equal(session.messages.some(message => message.role === "custom"), false);
    assert.equal(session.pendingMessageCount, 2);
    const [prior, late] = session.agent.peekQueuedMessages();
    assert.ok(prior?.role === "custom" && prior.customType === "prior");
    assert.ok(late?.role === "custom" && late.customType === customType);
    const { role, timestamp, ...queued } = late;
    assert.ok(timestamp);
    assert.deepEqual(queued, input);
  }
  return { send: api.sendMessage, session, verify };
}

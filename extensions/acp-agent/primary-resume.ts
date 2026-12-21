import { methods, type ActiveSessionMessage, type ClientContext, type ContentBlock, type ResumeSessionResponse, type SessionNotification } from "@agentclientprotocol/sdk";

/** One typed notification path for both ACP channels. Do not also attach the SDK's
 * ActiveSession queue: that would replay setter-time updates into the next prompt. */
export class PrimaryChannel {
  private readonly pending: ActiveSessionMessage[] = [];
  private waiting?: (event: ActiveSessionMessage) => void;
  private prompting = false;
  private invalid = false;
  private agent?: ClientContext;
  newSessionResponse!: ResumeSessionResponse;

  constructor(readonly sessionId: string, readonly kind: "new" | "resumed" = "resumed") {}

  static async create(agent: ClientContext, cwd: string, signal: AbortSignal) {
    const response = await agent.request(methods.agent.session.new, { cwd, mcpServers: [] },
      { cancellationSignal: signal, stopWaitingOnCancel: true });
    if (!response || typeof response.sessionId !== "string" || !response.sessionId) throw new Error("Invalid agy session identity; no prompt sent.");
    const channel = new PrimaryChannel(response.sessionId, "new");
    channel.newSessionResponse = response;
    channel.agent = agent;
    return channel;
  }

  get inPrompt() { return this.prompting; }

  async attach(agent: ClientContext, cwd: string, signal: AbortSignal, recovery = "a separate Pi session") {
    try {
      this.newSessionResponse = await agent.request(methods.agent.session.resume, { sessionId: this.sessionId, cwd, mcpServers: [] },
        { cancellationSignal: signal, stopWaitingOnCancel: true });
    } catch {
      // Even an unknown ID cannot prove the outcome of earlier turns.
      throw new Error(`agy refused native session restore. Check prior effects; start ${recovery} for recovery. No prompt sent.`);
    }
    if (this.invalid || !this.newSessionResponse || ("sessionId" in this.newSessionResponse && this.newSessionResponse.sessionId !== this.sessionId)) {
      throw new Error("Unexpected agy replay or restore response; no prompt sent.");
    }
    this.agent = agent;
  }

  notify(notification: SessionNotification) {
    if (notification.sessionId !== this.sessionId) return;
    const update = notification.update;
    if (!this.prompting) {
      // session/resume, unlike session/load, MUST NOT replay historical content.
      // Config (including a pre-reply announcement) must have gone through
      // the synchronous boundary guard. Refuse if it reaches this replay path.
      if (!this.agent && ["user_message_chunk", "agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "config_option_update"].includes(update.sessionUpdate)) this.invalid = true;
      return;
    }
    this.push({ kind: "session_update", notification, update });
  }

  checkReady() {
    if (this.invalid || !this.agent || this.prompting) throw new Error("Invalid agy session channel; no prompt sent.");
    return this.agent;
  }

  prompt(prompt: ContentBlock[]) {
    const agent = this.checkReady();
    const dispatched = agent.request(methods.agent.session.prompt, { sessionId: this.sessionId, prompt });
    this.prompting = true;
    return dispatched.then(response => {
      this.push({ kind: "stop", response, stopReason: response.stopReason });
      return response;
    }).finally(() => { this.prompting = false; });
  }

  private push(event: ActiveSessionMessage) {
    const waiting = this.waiting;
    this.waiting = undefined;
    if (waiting) waiting(event);
    else this.pending.push(event);
  }

  nextUpdate(): Promise<ActiveSessionMessage> {
    const event = this.pending.shift();
    return event ? Promise.resolve(event) : new Promise(resolve => { this.waiting = resolve; });
  }

  dispose() {
    this.agent = undefined;
    this.pending.length = 0;
    this.waiting = undefined;
  }
}

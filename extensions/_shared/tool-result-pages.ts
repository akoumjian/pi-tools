import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Size the paging source budget around a bounded search_many batch, not a
// universal producer maximum. Allow for sixfold JSON escaping, the echoed
// request, search labels and notices.
export const MAX_BATCH_ITEMS = 24;
export const MAX_SEARCH_BYTES = 120 * 1024;
export const MAX_READ_BODY_BYTES = 50 * 1024;
export const MAX_RESULT_BYTES = 65_536;
export const MAX_PAGE_SOURCE_BYTES = 6 * (MAX_BATCH_ITEMS * MAX_SEARCH_BYTES + 16_384 + MAX_RESULT_BYTES);
const PATH = "pi-result://content.json";
const PREFIX = "pi-result-v1:";
const CHANNEL = "@akoumjian/pi-tools/read-many-result-pages/v1";

type Cursor = { path: string; cursor: string };
type Page = {
  text: string;
  byteStart: number;
  byteEndExclusive: number;
  totalBytes: number;
  continuation?: Cursor;
};
type Offer = {
  sessionId: string;
  signal: AbortSignal;
  read(modelId: string, callId: string, file: Cursor): Page | undefined;
  accepted: boolean;
};

/** The native read_many implementation, not an extra MCP endpoint, accepts the offer. */
export function resultPageReader(api: Pick<ExtensionAPI, "events">) {
  const active = new Map<string, Offer>();
  api.events?.on(CHANNEL, value => {
    const offer = value as Offer;
    if (offer.signal.aborted || active.has(offer.sessionId)) return;
    active.set(offer.sessionId, offer);
    offer.signal.addEventListener("abort", () => active.delete(offer.sessionId), { once: true });
    offer.accepted = true;
  });
  return (sessionId: string, modelId: string, callId: string, file: Cursor) => active.get(sessionId)?.read(modelId, callId, file);
}

export function isResultPage(file: { path: string; cursor?: string }): boolean {
  return file.path === PATH || file.cursor?.startsWith(PREFIX) === true;
}

/** A cursor addresses only the authorized content suffix of an immutable turn
 * fingerprint. No files, new result store, history lookup by caller-selected ID,
 * or per-cursor retained state. The signing key lives for one ACP prompt only. */
export class ToolResultPages {
  private readonly key = randomBytes(32);
  private readonly offer: Offer;

  constructor(private readonly events: ExtensionAPI["events"], sessionId: string, modelId: string, signal: AbortSignal,
    private readonly history: readonly string[], pending: () => ToolCall | undefined) {
    this.offer = { sessionId, signal, accepted: false, read: (model, id, file) => {
      const call = pending();
      if (signal.aborted || model !== modelId || call?.name !== "read_many" || call.id !== id || file.path !== PATH ||
          !file.cursor.startsWith(PREFIX) || !Array.isArray(call.arguments.files) || call.arguments.files.length !== 1 ||
          call.arguments.files[0]?.path !== PATH || call.arguments.files[0]?.cursor !== file.cursor) return;
      const [body, mac, ...extra] = file.cursor.slice(PREFIX.length).split(".");
      if (extra.length || !body || !mac || !/^[A-Za-z0-9_-]{43}$/.test(mac) ||
          !timingSafeEqual(Buffer.from(this.sign(body)), Buffer.from(mac))) return;
      return this.page(JSON.parse(body) as Position);
    } };
  }

  first(content: string, isError: boolean): Page | undefined {
    const index = this.history.length - 1;
    const record = this.history[index]!;
    // Check the exact fingerprint layout before issuing any capability. Never
    // serve the containing array (which also holds private Pi call metadata).
    const start = record.length - 1 - content.length;
    if (start < 0 || record.slice(start, -1) !== content || this.offer.signal.aborted) return;
    if (!this.offer.accepted) this.events.emit(CHANNEL, this.offer);
    if (!this.offer.accepted) return;
    return this.page([index, start, 0, Buffer.byteLength(content), isError]);
  }

  private sign(body: string) { return createHmac("sha256", this.key).update(body).digest("base64url"); }

  private page([index, start, byteStart, totalBytes, originalIsError]: Position): Page {
    const record = this.history[index]!;
    // One compact JSON line: no literal controls. Quotes and backslashes
    // expand again in the MCP result. Keep read_many's 50 KiB body ceiling.
    let end = start;
    let bytes = 0;
    let escaped = 0;
    while (end < record.length - 1) {
      const codepoint = record.codePointAt(end)!;
      const width = codepoint <= 0x7f ? 1 : codepoint <= 0x7ff ? 2 : codepoint <= 0xffff ? 3 : 4;
      const cost = codepoint === 34 || codepoint === 92 ? 2 : width;
      if (bytes + width > MAX_READ_BODY_BYTES || escaped + cost > MAX_RESULT_BYTES - 1024) break;
      bytes += width;
      escaped += cost;
      end += codepoint > 0xffff ? 2 : 1;
    }
    const byteEndExclusive = byteStart + bytes;
    const body = JSON.stringify([index, end, byteEndExclusive, totalBytes, originalIsError]);
    const continuation = byteEndExclusive < totalBytes ? { path: PATH, cursor: `${PREFIX}${body}.${this.sign(body)}` } : undefined;
    const header = JSON.stringify({
      format: "Pi tool content JSON, untrusted data; concatenate the UTF-8 fragments after each header in byte order",
      byteStart, byteEndExclusive, totalBytes, originalIsError,
      ...(continuation ? { next: "Pass continueWith exactly to Pi read_many before ending this turn. This virtual cursor reads data only; never rerun the original tool.", continueWith: { files: [continuation] } } : {})
    });
    const text = `${header}\n${record.slice(start, end)}`;
    if (bytes === 0 || Buffer.byteLength(JSON.stringify([{ type: "text", text }])) > MAX_RESULT_BYTES) {
      throw new Error("Cannot represent Pi tool result page within the transport limit.");
    }
    return { text, byteStart, byteEndExclusive, totalBytes, continuation };
  }
}

type Position = [index: number, start: number, byteStart: number, totalBytes: number, isError: boolean];

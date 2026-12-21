import type { ContentBlock, SessionNotification } from "@agentclientprotocol/sdk";
import { hashProjection } from "./primary-session.js";

// Stable ACP v1, SDK 2.12.0. Preserve ordered patches, not a reconstructed
// summary. Only Pi custom entries (not custom messages) may carry this data.
export const AGY_COMPACTION_ENTRY = "agy-native-compaction-v1";
const MAX_BYTES = 64 * 1024;
const MAX_PATCHES = 256;

/** Bounded display projection per Pi turn. Never store binary content, resource
 * bodies or opaque metadata. Null, omission, replacement and append stay distinct. */
export class NativeCompactions {
  private patches: object[] = [];
  private remaining = MAX_BYTES - 128;
  private clipped = false;
  private exhausted = false;

  observe({ sessionId, update }: SessionNotification) {
    if (this.exhausted || (update.sessionUpdate !== "compaction_update" && update.sessionUpdate !== "compaction_summary_chunk")) return;
    if (this.patches.length >= MAX_PATCHES) {
      this.exhausted = true;
      return;
    }
    if (update.compactionId.length > 4096 || sessionId.length > 4096) {
      this.clipped = true;
      return;
    }
    // IDs are scoped to a native thread. No native session identifier in the transcript.
    const id = hashProjection([sessionId, update.compactionId]);
    const text = (value: string) => {
      if (value.length <= 8192) return value;
      this.clipped = true;
      return value.slice(0, 8192);
    };
    const block = (value: ContentBlock) => value.type === "text" ? { text: text(value.text) } : { omitted: value.type };
    const meta = update._meta === undefined ? undefined : update._meta === null ? null : "omitted";
    const patch = update.sessionUpdate === "compaction_summary_chunk"
      ? { id, append: block(update.content), chunkMetadata: meta }
      : { id, status: text(update.status), error: update.error == null ? update.error : text(update.error), metadata: meta,
        summary: update.summary == null ? update.summary : update.summary.slice(0, 64).map(block) };
    if (update.sessionUpdate === "compaction_update" && (update.summary?.length ?? 0) > 64) this.clipped = true;
    this.remaining -= Buffer.byteLength(JSON.stringify(patch)) + 1;
    if (this.remaining < 0) this.exhausted = true;
    else this.patches.push(patch);
  }

  drain() {
    if (!this.patches.length && !this.clipped && !this.exhausted) return;
    const result = { informational: true, patches: this.patches, truncated: this.clipped || this.exhausted,
      ...(this.clipped && { clipped: true }), ...(this.exhausted && { exhausted: true }) };
    this.patches = [];
    this.remaining = MAX_BYTES - 128;
    this.clipped = false;
    this.exhausted = false;
    return result;
  }
}

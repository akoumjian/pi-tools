# native-tools

## Purpose

Replace Pi's stock single-file `read` / `grep` / `find` / `write` / `edit` tools with batch-native equivalents and steer the agent to use them. The batch tools dramatically cut tool-call chatter on multi-file workflows and integrate with [`mutation-review`](mutation-review.md) and [`async-shell`](async-shell.md) for the rest of the workflow surface.

The extension also enforces strict replacement: when active, the stock tools are removed from the active tool list and re-enabling them fails loudly. The disabled `bash` tool is left registered as a hard-fail with a message pointing at `shell_start`.

## Provides

LLM-callable tools:

- `read_many({ files: [{ path, offset?, limit? } | { path, cursor }, ...] })`
- `search_many({ searches: [{ kind, pattern?, path?, glob?, context?, maxResults?, ignoreCase?, literal? }, ...] })`
- `write_many({ writes: [{ path, content }, ...] })`
- `edit_many({ files: [{ path, edits: [{ oldText, newText }, ...] }, ...] })`
- `bash` (disabled stub) — always throws and redirects to `shell_start`.

Command:

- `/native:status` — reports active default tools, replacement state, and any banned stock tools still active.

Side effects:

- Strict-replacement policy enforcement at session start and on each `before_agent_start`. Banned stock tools (`bash`, `read`, `edit`, `write`) are removed and required replacements added; re-enabling a banned tool fails loudly.
- Slim system-prompt steering toward batch-native usage, including search/read distinction, edit/write distinction, async-shell log-path handling, and web/document retrieval workflows.
- Defensive renderers that produce compact `⎿ ...` summaries and a `⎿ error: ...` row on tool errors.

## Tool schemas

### read_many

```ts
read_many({
  files: [
    {
      path: string,                 // relative to active cwd or absolute
      offset?: number,              // 1-indexed line
      limit?: number                // max lines from offset
    } | {
      path: string,
      cursor: string                // opaque oversized-line continuation
    },
    ...
  ]                                // 1..24 items
})
```

- Reads UTF-8 text plus byte-detected JPEG, PNG, GIF, WebP, and BMP images. File extensions do not control detection.
- Use `offset`/`limit` to read precise text ranges. Text results are bounded to 2,000 lines and 50 KiB per file, share an approximately 50 KiB batch body budget fairly, and enforce a 128 KiB final provider-visible text ceiling.
- Follow the returned `truncation.continuation` object exactly. Normal pagination returns `{ path, offset, limit? }`; a single line that exceeds its allocation returns opaque `{ path, cursor }` pages at valid UTF-8 boundaries. Cursors are tied to the resolved path and source contents and fail if the source changes.
- `offset`/`limit` and `cursor` are mutually exclusive. Image items reject all three parameters.
- On the agy primary route a paged Pi tool result can also supply a `continueWith` object. Send it unchanged to `read_many` before that turn ends. The `pi-result://content.json` path and `pi-result-v1:` cursor prefix are reserved globally for the in-memory page reader, never opened from the filesystem. Only the exact single-item request in the originating live agy turn can succeed. The JSON header and fragment format are described in [Large text results](acp-agent.md#large-text-results-on-the-primary-route).
- Images are processed by the host's built-in read pipeline, auto-resized to at most 2000x2000 and below the 4.5 MB per-image base64 inline limit, and attached directly to the current model with no extra completion.
- One call may contain at most 20 images and 18 MiB of aggregate base64 image data; split larger sets into smaller batches.
- A text-only active model, missing model, limit violation, processing failure, or unsupported binary causes a loud batch error rather than silently omitting pixels. Use `document_parse` for PDFs, Office files, spreadsheets, OCR, and other document formats.

### search_many

```ts
search_many({
  searches: [
    {
      kind: "content" | "files",     // required
      pattern?: string,                // required when kind="content"
      path?: string,                   // default "."
      glob?: string,                   // rg --glob, e.g. "*.ts", "!dist/**"
      context?: number,                // 0..10, content only, default 0
      maxResults?: number,             // 1..1000, default 100
      ignoreCase?: boolean,            // content only
      literal?: boolean                // content only; rg --fixed-strings
    },
    ...
  ]                                  // 1..24 items
})
```

Backed by one absolute `rg` executable resolved from the trusted process `PATH`. Caller-controlled patterns, globs, and paths are passed only in explicit data positions; ambient ripgrep configuration is disabled and removed from the child environment. See the deep-dive in the README and the [example section below](#search_many-examples).

### write_many

```ts
write_many({
  writes: [
    { path: string, content: string },
    ...
  ]                                  // 1..24 items
})
```

- Creates or completely overwrites each file. Parent directories are created.
- Best for new files or wholesale rewrites. For surgical changes, prefer `edit_many`.
- Triggers `mutation-review` (when configured) before writes apply.

### edit_many

```ts
edit_many({
  files: [
    {
      path: string,
      edits: [
        { oldText: string, newText: string },
        ...                          // 1..50 edits per file
      ]
    },
    ...
  ]                                  // 1..24 files
})
```

- Each `oldText` must occur exactly once in the original file and must not overlap another replacement in the same file. Pre-validates before writing.
- Replacements are applied against the original file contents, not after earlier replacements.
- Triggers `mutation-review` (when configured) before edits apply.

## Model-facing steering

The slim prompt removes Pi's default `Available tools`/`Guidelines` prose and injects compact guidance instead:

- Use `search_many` for discovery and `read_many` directly for known paths/ranges.
- Batch independent `search_many`, `read_many`, and `shell_start` work into one call where possible.
- Use `edit_many` for precise existing-file edits and `write_many` for new files or complete overwrites.
- Treat async-shell completion notices and `shell_start` results as compact status plus log paths; use `shell_read` tail mode for recent output, `shell_read` range mode for exact lines/continuation, and `search_many`/`read_many` on `stdout_log`/`stderr_log` for targeted file inspection.
- Use `searxng_search` → `web_fetch_many` → `read_many`/`document_parse` for online and document research.

## Behavior

### read_many

- UTF-8 text returns complete lines when they fit. Per-file line/byte limits and deterministic fair batch allocation produce exact line continuations; allocation unused by smaller files is redistributed in input order.
- When the next line cannot fit, `read_many` returns a UTF-8-safe byte page with `partialLine: true` and an opaque cursor. Completing that line switches back to a line continuation when more lines remain. Preview entries are capped at 500 characters.
- Provider-visible text is checked after headers and continuation notices are formatted and fails loudly above 128 KiB; there is no unbounded-read flag.
- Supported images are detected from file bytes, not suffixes, then passed through the exported built-in read image pipeline. Input summaries and image attachments preserve request order; provider-visible content is one ordered text summary followed by ordered image blocks.
- Text-only batches retain one text content block. Mixed/image batches add one image content block per image; no hidden vision model or secondary completion is used.
- Image `offset`/`limit`, more than 20 images, more than 18 MiB aggregate base64 image data, unsupported binary data, image-processing omission, and non-vision models fail the entire batch. Independent siblings are awaited, but no partial success result is delivered.

### search_many

- Resolves one executable `rg` path for the batch, then builds each argv with `--no-config --color never --no-messages`. The spawned environment also omits `RIPGREP_CONFIG_PATH`, so repository, user, or inherited config cannot add preprocessors or other options.
- Caller globs use one `--glob=<glob>` argument. For `kind: "files"`, the path follows `--files --`; for `kind: "content"`, the pattern follows `--regexp` and the path follows a separate `--` option terminator. Leading-dash patterns and paths therefore remain data rather than ripgrep options.
- Requested `--ignore-case`, `--fixed-strings`, and bounded `--context` behavior is unchanged. The public tool schema and output contracts are unchanged.
- Spawns the resolved `rg` executable with the active cwd, captures up to 120 KB of stdout per search; on overflow `rg` is `SIGTERM`'d and the result is marked truncated. Stderr is capped at 16 KB. After completion, the per-search output is further trimmed to `maxResults` lines.
- Child sessions that expose `search_many` reuse this same hardened implementation. Managed worker RPC does not expose `search_many`; manually invoking `rg` through worker shell is outside this tool boundary.
- Exits other than 0 (match) or 1 (no match) throw with the captured stderr.

### write_many / edit_many

- Each target is processed under `withFileMutationQueue` (a Pi core helper that serializes mutations to the same resolved file); distinct targets may run concurrently.
- All four tools honor the parent agent's abort signal. Reads stop cooperatively and an owned `rg` child is terminated. Mutations check again after acquiring their file queue and immediately before each write, but never attempt to interrupt a write syscall already in progress.
- Batch mutations start independent file operations together and are not transactional across files. On interruption, writes already in progress are allowed to settle while entries that have not reached their commit point stop; this can leave a documented partial application. The tool waits for every started commit to settle before returning, so inspect the named files before retrying an interrupted batch.
- `write_many` writes the new contents and reports byte/line counts.
- `edit_many` runs each replacement on the original file content (snapshot), validates exact-once occurrences and non-overlap, applies them, and reports per-edit line ranges in the diff.
- When `mutation-review` is configured and reviews the call, the result may include a `mutationReview` block describing which mutations were blocked, plus a pending review id. Use `apply_reviewed_mutation` to apply a previously-blocked mutation after acknowledgement.

## Strict replacement

At `session_start` and on each `before_agent_start`, the extension reconciles the active tool list:

- Removes banned stock tools (`bash`, `read`, `edit`, `write`).
- Adds required replacements (`shell_start`/`shell_status`/`shell_read`/`shell_cancel`, `read_many`, `search_many`, `write_many`, `edit_many`).
- Optionally activates `web_fetch_many` when present.

If a profile or extension re-adds a banned stock tool, strict mode reports the conflict via `/native:status` and a one-shot session warning.

## Result shapes

```ts
// read_many
{
  details: {
    files: [
      {
        kind: "text", mode: "lines",
        path, resolvedPath, offset, requestedLimit?,
        truncation: {
          truncated, truncatedBy: "lines" | "bytes" | null,
          totalLines, outputLines, totalBytes, outputBytes,
          partialLine: false,
          continuation?: { path, offset, limit? }
        },
        previewLines: string[]
      } | {
        kind: "text", mode: "bytes",
        path, resolvedPath, byteStart, byteEndExclusive,
        truncation: {
          truncated, truncatedBy: "lines" | "bytes" | null,
          totalLines, outputLines, totalBytes, outputBytes,
          partialLine: true,
          continuation?: { path, cursor } | { path, offset, limit? }
        },
        previewLines: string[]
      } | {
        kind: "image",
        path, resolvedPath,
        inputMimeType: "image/jpeg" | "image/png" | "image/gif" | "image/webp" | "image/bmp",
        mimeType, originalBytes, attachmentCount: 1,
        previewLines: string[]
      }, ...
    ]
  }
}

// search_many
{
  details: {
    searches: [
      {
        kind, path, resolvedPath, pattern?, glob?,
        context, maxResults, outputLines, truncated,
        exitCode, signal?, previewLines: string[]
      }, ...
    ]
  }
}

// write_many
{
  details: {
    files: [{ id, scopedId?, path, resolvedPath, bytes, lines }, ...],
    mutationReview?: { pendingId, blocked: [{ id, path, kind }], summary }
  }
}

// edit_many
{
  details: {
    files: [{ id, scopedId?, path, resolvedPath, replacements, ranges: [{ startLine, endLine }, ...], bytesBefore, bytesAfter }, ...],
    mutationReview?: { pendingId, blocked: [{ id, path, kind }], summary }
  }
}
```

## TUI rendering

- `⏺ Read(<files>) …` / `⏺ Search(<patterns>) …` / `⏺ Write(<files>) …` / `⏺ Edit(<files>) …` call rows.
- `⎿ Read <span>` (images render as `<path> [image]`) / `⎿ <N> matches across <M> searches` / `⎿ Wrote <files>` / `⎿ Updated <files> with N edit(s)` result rows.
- Mutation-review partial blocks render as a separate `skipped <id> blocked by mutation review: <one-line reason>` row.
- All renderers go through a shared error helper that produces `⎿ error: <one-line summary>` on tool failure.

## search_many examples

```ts
// File discovery
search_many({ searches: [
  { kind: "files", path: ".", glob: "*.ts", maxResults: 200 }
] })

// Symbol references
search_many({ searches: [
  { kind: "content", pattern: "evaluateAsyncShellStart", path: "extensions", glob: "*.ts", context: 2, maxResults: 80 }
] })

// Multiple independent searches in one call
search_many({ searches: [
  { kind: "files", path: "extensions", glob: "*.ts" },
  { kind: "content", pattern: "registerCommandWithAliases", path: "extensions", glob: "*.ts", maxResults: 50 },
  { kind: "content", pattern: "renderToolResult", path: "tests", glob: "*.test.ts", maxResults: 50 }
] })
```

## Setup

None. The extension is automatic at load. Run `/native:status` to confirm strict replacement is in effect and required tools are active.

## Notes

- `read_many`, `search_many`, `write_many`, `edit_many` are designed to encourage batching. Active-tool prompt steering tells the agent to prefer one call with a list over multiple single-item calls.
- When a supported custom base system prompt is active, the adapter appends the structured active-tool snippets and guidelines that the core custom-prompt branch omits while preserving the assembled prompt as an opaque prefix.
- For repository-scale discovery, `search_many` is the right entry point; `read_many` should be reserved for reading specific ranges discovered via search.
- Tests cover bounded line continuations, oversized UTF-8 lines, stale cursors, fair allocation, preview/final serialization ceilings, schemas, strict replacement, custom-prompt guidance, single/multiple/mixed images, ordering, MIME/fidelity, resizing, temporary drag/drop-style paths, image and binary errors, provider serialization, renderers, and integration with `mutation-review` (`tests/native-tools.test.ts`, `tests/tool-output.test.ts`, `tests/provider-context-review.test.ts`).

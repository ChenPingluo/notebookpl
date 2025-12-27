// EditorState: holds Typst text + version, emits minimal deltas for downstream incremental render/sync/AI.
// Pure TypeScript, framework-agnostic, no DOM/UI.

export type TextChange = {
  // Replace text in [from, to) with `insert`.
  // Caller computes ranges to avoid costly diffing on hot path.
  from: number;
  to: number;
  insert: string;
};

export type EditorDelta = {
  from: number;
  to: number;
  insert: string;
  removedLength: number;
  version: number;
};

export class EditorState {
  // Piece-table style: original + added buffers with spans, to avoid O(n) copies on mid-document edits.
  private readonly original: string;
  private readonly added: string[] = [];
  private addedTotal = 0; // maintain total length to avoid recomputing
  private readonly addedOffsets: number[] = []; // cumulative end offsets for added chunks
  private readonly spans: Span[]; // ordered spans referencing original/added buffers
  private version: number;
  private lastDelta: EditorDelta | null = null;
  private cachedText: { version: number; value: string } | null = null;

  constructor(initialText: string) {
    this.original = initialText;
    this.added = [];
    // Start with a single span over the original buffer.
    this.spans = initialText.length > 0 ? [{ buf: "original", start: 0, len: initialText.length }] : [];
    this.version = 0;
  }

  /** Current full text snapshot (computed lazily; O(spans) join, not stored). */
  getText(): string {
    return this.joinSpans();
  }

  /**
   * Read a substring without rebuilding the whole document.
   * Useful for renderers that only need a window of text.
   */
  readRange(start: number, length: number): string {
    const docLen = this.length();
    if (start < 0 || length < 0 || start + length > docLen) {
      throw new RangeError(`Invalid range [${start}, ${start + length}) for length ${docLen}`);
    }
    if (length === 0) return "";
    let cursor = 0;
    let remaining = length;
    let neededFrom = start;
    const parts: string[] = [];
    for (const span of this.spans) {
      if (remaining === 0) break;
      if (cursor + span.len <= neededFrom) {
        cursor += span.len;
        continue;
      }
      const spanOffset = neededFrom - cursor;
      const take = Math.min(span.len - spanOffset, remaining);
      parts.push(this.sliceSpan(span, spanOffset, take));
      remaining -= take;
      cursor += span.len;
      neededFrom = cursor; // move window forward
    }
    return parts.join("");
  }

  /** Current version (monotonic). */
  getVersion(): number {
    return this.version;
  }

  /** Last applied delta (useful for incremental consumers). */
  getLastDelta(): EditorDelta | null {
    return this.lastDelta;
  }

  /**
   * Apply a change with minimal copying:
   * - Splits spans at boundaries.
   * - Inserts a new span pointing to appended text in `added`.
   * - Avoids rebuilding the full string unless caller requests getText().
   */
  applyChange(change: TextChange): EditorDelta {
    const { from, to, insert } = change;
    const docLen = this.length();
    if (from < 0 || to < from || to > docLen) {
      throw new RangeError(`Invalid range [${from}, ${to}) for length ${docLen}`);
    }

    // Fast path: pure append to end.
    if (from === docLen && to === docLen) {
      if (insert.length > 0) {
        this.added.push(insert);
        this.addedTotal += insert.length;
        this.addedOffsets.push(this.addedTotal);
        this.spans.push({ buf: "added", start: this.addedTotal - insert.length, len: insert.length });
      }
    } else {
      this.applySplice(from, to, insert);
    }

    this.version += 1;
    this.cachedText = null; // invalidate full-text cache
    const delta: EditorDelta = {
      from,
      to,
      insert,
      removedLength: to - from,
      version: this.version,
    };
    this.lastDelta = delta;
    return delta;
  }

  /**
   * Apply an already-known delta (e.g., remote op) without recomputing it.
   * Assumes delta matches current text; caller ensures ordering.
   */
  applyDelta(delta: EditorDelta): EditorDelta {
    return this.applyChange({
      from: delta.from,
      to: delta.to,
      insert: delta.insert,
    });
  }

  private length(): number {
    let n = 0;
    for (const s of this.spans) n += s.len;
    return n;
  }

  private joinSpans(): string {
    if (this.cachedText && this.cachedText.version === this.version) {
      return this.cachedText.value;
    }
    if (this.spans.length === 0) return "";
    const parts: string[] = [];
    for (const span of this.spans) {
      if (span.len === 0) continue;
      if (span.buf === "original") {
        parts.push(this.original.slice(span.start, span.start + span.len));
      } else {
        parts.push(this.sliceAdded(span.start, span.len));
      }
    }
    const full = parts.join("");
    this.cachedText = { version: this.version, value: full };
    return full;
  }

  // Extract a substring from the concatenated added buffer using prefix offsets; avoids scanning all chunks.
  private sliceAdded(start: number, len: number): string {
    if (len === 0) return "";
    let remaining = len;
    let offset = start;
    let chunkIdx = this.lowerBoundAdded(offset);
    const parts: string[] = [];
    while (remaining > 0 && chunkIdx < this.added.length) {
      const chunk = this.added[chunkIdx];
      const chunkStart = chunkIdx === 0 ? 0 : this.addedOffsets[chunkIdx - 1];
      const within = offset - chunkStart;
      const take = Math.min(remaining, chunk.length - within);
      parts.push(chunk.slice(within, within + take));
      remaining -= take;
      offset = this.addedOffsets[chunkIdx];
      chunkIdx += 1;
    }
    return parts.join("");
  }

  private sliceSpan(span: Span, offset: number, len: number): string {
    if (len === 0) return "";
    if (span.buf === "original") {
      return this.original.slice(span.start + offset, span.start + offset + len);
    }
    return this.sliceAdded(span.start + offset, len);
  }

  // Find first added chunk whose cumulative offset > target.
  private lowerBoundAdded(target: number): number {
    let lo = 0;
    let hi = this.addedOffsets.length - 1;
    let ans = this.addedOffsets.length;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.addedOffsets[mid] > target) {
        ans = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    return ans === this.addedOffsets.length ? this.addedOffsets.length - 1 : ans;
  }

  private applySplice(from: number, to: number, insert: string): void {
    const newSpans: Span[] = [];
    let cursor = 0;

    // Append spans before [from, to)
    for (const span of this.spans) {
      const spanEnd = cursor + span.len;
      if (spanEnd <= from) {
        newSpans.push(span);
        cursor = spanEnd;
        continue;
      }
      // Span overlaps with target range
      if (cursor < from) {
        // keep prefix
        const keepLen = from - cursor;
        newSpans.push({ ...span, len: keepLen });
      }
      // Skip the removal range portion
      if (spanEnd > to) {
        // suffix after removal
        const suffixLen = spanEnd - to;
        newSpans.push({ ...span, start: span.start + (span.len - suffixLen), len: suffixLen });
      }
      cursor = spanEnd;
    }

    // Insert new text as a span in added buffer
    if (insert.length > 0) {
      const addedOffset = this.addedTotal;
      this.added.push(insert);
      this.addedTotal += insert.length;
      this.addedOffsets.push(this.addedTotal);
      newSpans.push({ buf: "added", start: addedOffset, len: insert.length });
    }

    // After removal, append any spans that were beyond `to`
    // The above loop already handled suffix; no extra needed.
    this.spans.length = 0;
    // Merge adjacent spans from same buffer to keep span list compact.
    for (const span of newSpans) {
      const last = this.spans[this.spans.length - 1];
      if (last && last.buf === span.buf && last.start + last.len === span.start) {
        last.len += span.len;
      } else if (span.len > 0) {
        this.spans.push({ ...span });
      }
    }
  }
}

type Span = {
  buf: "original" | "added";
  start: number; // offset within respective buffer-space (added buffer uses concatenated length)
  len: number;
};

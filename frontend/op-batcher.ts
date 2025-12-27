import { EditorDelta } from "../editor-state";

// Batches deltas for a note with time/size caps to reduce WS chatter.
export class OpBatcher {
  private readonly maxBatchBytes: number;
  private readonly maxDelayMs: number;
  private readonly maxItems: number;
  private queue: EditorDelta[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly onFlush: (batch: EditorDelta[]) => void;
  private queuedBytes = 0;

  constructor(opts: { maxBatchBytes: number; maxDelayMs: number; maxItems?: number; onFlush: (batch: EditorDelta[]) => void }) {
    this.maxBatchBytes = opts.maxBatchBytes;
    this.maxDelayMs = opts.maxDelayMs;
    this.maxItems = opts.maxItems ?? 128;
    this.onFlush = opts.onFlush;
  }

  add(delta: EditorDelta): void {
    this.queue.push(delta);
    this.queuedBytes += delta.insert.length + 16; // rough estimate

    if (this.queue.length >= this.maxItems || this.queuedBytes >= this.maxBatchBytes) {
      this.flush();
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.maxDelayMs);
    }
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.queue.length === 0) return;
    const batch = this.queue;
    this.queue = [];
    this.queuedBytes = 0;
    this.onFlush(batch);
  }
}

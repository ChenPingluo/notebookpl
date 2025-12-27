import { EditorState, TextChange, EditorDelta } from "../editor-state";
import { OpBatcher } from "./op-batcher";
import { NoteSocket } from "./note-socket";
import { PresenceMsg, TextUpdateMsg } from "./ws-protocol";

// Controller glues EditorState + OpBatcher + NoteSocket.
// Framework-agnostic: consumers wire UI and workers externally.
export class EditorController {
  private readonly state: EditorState;
  private readonly batcher: OpBatcher;
  private readonly socket: NoteSocket;
  private readonly noteId: string;
  private rev: number;
  private readonly onCompileUpdate?: (payload: { rev: number; svg: string }) => void;

  constructor(opts: {
    noteId: string;
    initialText: string;
    initialRev: number;
    socketUrl: string;
    batchBytes?: number;
    batchDelayMs?: number;
    onCompileUpdate?: (payload: { rev: number; etag: string; url: string; kind: string }) => void;
  }) {
    this.noteId = opts.noteId;
    this.state = new EditorState(opts.initialText);
    this.rev = opts.initialRev;
    this.onCompileUpdate = opts.onCompileUpdate;
    this.batcher = new OpBatcher({
      maxBatchBytes: opts.batchBytes ?? 8 * 1024,
      maxDelayMs: opts.batchDelayMs ?? 60,
      onFlush: (batch) => this.flushBatch(batch),
    });
    this.socket = new NoteSocket(opts.socketUrl, {
      onAck: (msg) => {
        if (!msg.noteId || msg.noteId === this.noteId) {
          this.rev = msg.rev;
        }
      },
      onCompileUpdate: (msg) => {
        if (!msg.noteId || msg.noteId === this.noteId) {
          console.debug("onCompileUpdate set svg");
          this.onCompileUpdate?.({ rev: msg.rev, svg: msg.svg });
        }
      },
      onError: () => {},
    });
  }

  getText(): string {
    return this.state.getText();
  }

  getVersion(): number {
    return this.state.getVersion();
  }

  applyLocalChange(change: TextChange): EditorDelta {
    const delta = this.state.applyChange(change);
    this.batcher.add(delta);
    return delta;
  }

  // Send raw ops (insert/delete) as expected by backend.
  notifyTextUpdate(ops: unknown[]): void {
    const msg: TextUpdateMsg = {
      type: "text-update",
      noteId: this.noteId,
      rev: this.rev,
      ops,
      ts: Date.now(),
    };
    this.socket.send(msg);
  }

  // Send full text replacement (simpler path).
  notifyFullText(text: string): void {
    const msg: TextUpdateMsg = {
      type: "text-update",
      noteId: this.noteId,
      rev: this.rev,
      text,
      ts: Date.now(),
    };
    this.socket.send(msg);
  }

  applyRemoteDelta(delta: EditorDelta, serverRev?: number): void {
    // Drop stale remote updates if rev provided is behind.
    if (serverRev !== undefined && serverRev <= this.rev) {
      return;
    }
    this.state.applyDelta(delta);
    if (serverRev !== undefined) {
      this.rev = serverRev;
    }
  }

  sendPresence(payload: Omit<PresenceMsg, "type" | "noteId">): void {
    this.socket.send({ type: "presence", noteId: this.noteId, ...payload });
  }

  private flushBatch(batch: EditorDelta[]): void {
    if (batch.length === 0) return;
    // For now, convert deltas to simple insert/delete ops for backend.
    const ops = batch.flatMap((d) => {
      const deletions = d.removedLength > 0 ? [{ type: "delete", pos: d.from, len: d.removedLength }] : [];
      const insertions = d.insert.length > 0 ? [{ type: "insert", pos: d.from, text: d.insert }] : [];
      return [...deletions, ...insertions];
    });
    if (ops.length > 0) {
      this.notifyTextUpdate(ops);
    }
  }
}

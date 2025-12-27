// Lightweight micro-benchmark helpers (manual run: `node frontend/bench-editor-state.ts` with ts-node/register).
// Measures EditorState applyChange latency on large text and OpBatcher behavior.
import { performance } from "perf_hooks";
import { EditorState } from "../editor-state";
import { OpBatcher } from "./op-batcher";

function benchEditorState() {
  const size = 100_000; // 10^5 chars
  const text = "a".repeat(size);
  const state = new EditorState(text);

  const start = performance.now();
  // Mid-document insertion to stress span splitting
  state.applyChange({ from: size / 2, to: size / 2, insert: "hello" });
  const mid = performance.now();
  // Tail append
  state.applyChange({ from: state.getText().length, to: state.getText().length, insert: "tail" });
  const end = performance.now();

  console.log({
    midInsertMs: mid - start,
    tailAppendMs: end - mid,
    version: state.getVersion(),
    length: state.getText().length,
  });
}

function benchBatcher() {
  let flushes = 0;
  const batcher = new OpBatcher({
    maxBatchBytes: 1024,
    maxDelayMs: 10,
    onFlush: (batch) => {
      flushes += 1;
      // avoid cost inside handler
    },
  });
  const deltas = 1000;
  const start = performance.now();
  for (let i = 0; i < deltas; i++) {
    batcher.add({ from: i, to: i, insert: "x", removedLength: 0, version: i + 1 });
  }
  batcher.flush();
  const end = performance.now();
  console.log({ deltas, flushes, totalMs: end - start });
}

if (require.main === module) {
  benchEditorState();
  benchBatcher();
}

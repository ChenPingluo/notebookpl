import React, { useEffect, useRef } from "react";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, ViewUpdate } from "@codemirror/view";
import { history, historyKeymap } from "@codemirror/commands";
import { indentOnInput } from "@codemirror/language";
import { defaultKeymap } from "@codemirror/commands";

type EditorProps = {
  controller: { notifyTextUpdate?: (ops: any) => void; notifyFullText?: (text: string) => void };
};

// Helper to convert CodeMirror changes to backend ops
function changesToOps(update: ViewUpdate) {
  const ops: any[] = [];
  if (!update.changes.empty) {
    update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      const deleteLen = toA - fromA;
      if (deleteLen > 0) {
        ops.push({ type: "delete", pos: fromA, len: deleteLen });
      }
      const text = inserted.toString();
      if (text.length > 0) {
        ops.push({ type: "insert", pos: fromA, text });
      }
    });
  }
  return ops;
}

export const Editor: React.FC<EditorProps> = ({ controller }) => {
  const editorRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);

  useEffect(() => {
    if (!editorRef.current) return;

    const updateListener = EditorView.updateListener.of((update) => {
      if (update.docChanged) {
        // Send full text to keep backend in sync (simpler, avoids desync).
        const fullText = update.state.doc.toString();
        controller.notifyFullText?.(fullText);
        // If you prefer delta ops, uncomment:
        // const ops = changesToOps(update);
        // if (ops.length > 0) controller.notifyTextUpdate?.(ops);
      }
    });

    const state = EditorState.create({
      doc: "",
      extensions: [
        lineNumbers(),
        history(),
        indentOnInput(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        updateListener,
        EditorView.lineWrapping,
        EditorView.theme({
          "&": { height: "100%" },
          ".cm-scroller": { fontFamily: "monospace", fontSize: "14px" },
        }),
      ],
    });

    const view = new EditorView({
      state,
      parent: editorRef.current,
    });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [controller]);

  return <div ref={editorRef} style={{ height: "100%" }} />;
};

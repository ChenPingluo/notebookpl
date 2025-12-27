import React, { useEffect, useState } from "react";
import "./App.css";
import { EditorController } from "../editor-controller";
import { Preview } from "./components/Preview";
import { Editor } from "./components/Editor";

export default function App() {
  const [svg, setSvg] = useState<string | null>(null);
  const [controller, setController] = useState<EditorController | null>(null);

  useEffect(() => {
    const noteId = "demo-note";
    const proto = window.location.protocol === "https:" ? "wss" : "ws";
    const host = window.location.hostname;
    const wsUrl = `${proto}://${host}:3000/ws/notes/${noteId}`;

    const controller = new EditorController({
      noteId,
      initialText: "",
      initialRev: 0,
      socketUrl: wsUrl,
      onCompileUpdate: ({ svg }) => setSvg(svg),
    });
    setController(controller);

    return () => {
      setController(null);
      // Note: current controller has no close method; add when available.
    };
  }, []);

  return (
    <div className="app-shell">
      <div className="pane editor">
        {controller && <Editor controller={controller} />}
      </div>
      <div className="pane preview">
        <Preview svgContent={svg} />
      </div>
    </div>
  );
}

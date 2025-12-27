import React from "react";
import "../App.css"; // uses the preview styles defined in App.css

type PreviewProps = {
  svgContent: string | null;
};

// Renders compiled Typst SVG. Uses innerHTML; assumes trusted backend output.
export function Preview({ svgContent }: PreviewProps) {
  return (
    <div className="preview-pane">
      <div className="preview-paper">
        {svgContent ? (
          <div className="preview-svg" dangerouslySetInnerHTML={{ __html: svgContent }} />
        ) : (
          <div className="preview-empty">Waiting for preview…</div>
        )}
      </div>
    </div>
  );
}

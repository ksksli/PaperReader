import React from "react";
import { createRoot } from "react-dom/client";
import { ShellApp } from "../shell/AppShell";
// CSS is compiled from theme.css by the build script (Tailwind v4 + HeroUI).
// workspace.css owns the new tokens and layout; PDF.js keeps its text geometry.

const container = document.getElementById("root");
if (!container) throw new Error("#root missing");

createRoot(container).render(
  <React.StrictMode>
    <ShellApp />
  </React.StrictMode>,
);

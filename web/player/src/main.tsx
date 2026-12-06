import "@fontsource-variable/bricolage-grotesque";
import "@fontsource-variable/dm-sans";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/components.css";
import "./styles/library.css";
import "./styles/stage.css";
import "./styles/room.css";
import "./styles/editor.css";
import "./styles/scoring.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { PlayerController } from "./app/controller";
import { App } from "./ui/App";

const controller = new PlayerController();
controller.start();

// A handle for the end-to-end tests and for poking around in the browser console.
declare global {
  interface Window {
    __karaoke?: { controller: PlayerController };
  }
}
window.__karaoke = { controller };

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App controller={controller} />
  </StrictMode>,
);

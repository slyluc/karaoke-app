import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createApp } from "./app";
import { AppView } from "./ui/AppView";
import { AppContext } from "./ui/context";
import "./styles.css";

// Built once, outside React: the hub connection and the microphone must never be tied to
// a component's lifetime (or doubled by a re-render).
const app = createApp();

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <AppContext.Provider value={app}>
      <AppView />
    </AppContext.Provider>
  </StrictMode>,
);

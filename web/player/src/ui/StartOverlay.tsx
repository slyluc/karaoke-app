import { TvControl } from "./TvControl";
import { useState } from "react";
import { useApp, useController } from "./context";

/**
 * The first thing on screen. Browsers keep audio locked until someone clicks or presses a
 * key, so the app asks for exactly one click, here, and starts the sound from it.
 */
export function StartOverlay() {
  const controller = useController();
  const hubStatus = useApp((s) => s.hubStatus);
  const restoring = useApp((s) => s.playback.trackId !== null);
  const [busy, setBusy] = useState(false);

  const start = async () => {
    setBusy(true);
    await controller.startAudio();
    setBusy(false);
  };

  return (
    <div className="overlay" data-testid="start-overlay">
      <div className="overlay__card">
        <div className="wordmark" aria-hidden="true">
          Karaoke
        </div>
        <h1 className="visually-hidden">Karaoke</h1>
        <p className="overlay__lede">
          This screen plays the music and shows the lyrics. Put it on the TV, turn the speakers up, then press Start.
        </p>
        <button type="button" className="btn btn--primary btn--large" onClick={() => void start()} disabled={busy} autoFocus data-testid="start-button">
          Start
        </button>
        <TvControl />
        <p className="overlay__status">
          <span className={`status-dot status-dot--${hubStatus === "open" ? "ok" : hubStatus === "closed" ? "bad" : "busy"}`} aria-hidden="true" />
          {hubStatus === "open"
            ? restoring
              ? "Connected. The song from before is being put back on stage."
              : "Connected and ready."
            : hubStatus === "closed"
              ? "Not connected to the karaoke app. Check that it is running."
              : "Connecting to the karaoke app…"}
        </p>
      </div>
    </div>
  );
}

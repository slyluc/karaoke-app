import { useEffect, useRef, useState, type ReactNode } from "react";
import { lyricsBadge } from "../../lib/messages";
import { Icon } from "../Icon";
import { useApp } from "../context";
import { ControlBar } from "./ControlBar";
import { StageClock } from "./StageClock";

interface StageViewProps {
  onLibrary: () => void;
  mixerOpen: boolean;
  onToggleMixer: () => void;
  /** What fills the middle of the stage once a song is loaded (the lyrics). */
  children?: ReactNode;
  /** Extra buttons for the control bar. */
  controlsTrailing?: ReactNode;
  controlsTransport?: ReactNode;
  /** Top-right corner (microphone chips). */
  corner?: ReactNode;
}

const HIDE_CONTROLS_AFTER_MS = 3500;

/** The karaoke screen: what the room looks at while someone sings. */
export function StageView({ onLibrary, mixerOpen, onToggleMixer, children, controlsTrailing, controlsTransport, corner }: StageViewProps) {
  const playback = useApp((s) => s.playback);
  const { track, status } = playback;
  const root = useRef<HTMLDivElement>(null);
  const [quiet, setQuiet] = useState(false);

  // While a song plays and nobody touches the mouse, the controls step back so only the lyrics remain.
  useEffect(() => {
    if (status !== "playing" || mixerOpen) {
      setQuiet(false);
      return;
    }
    let timer = setTimeout(() => setQuiet(true), HIDE_CONTROLS_AFTER_MS);
    const wake = () => {
      setQuiet(false);
      clearTimeout(timer);
      timer = setTimeout(() => setQuiet(true), HIDE_CONTROLS_AFTER_MS);
    };
    window.addEventListener("pointermove", wake);
    window.addEventListener("pointerdown", wake);
    window.addEventListener("keydown", wake);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pointermove", wake);
      window.removeEventListener("pointerdown", wake);
      window.removeEventListener("keydown", wake);
    };
  }, [status, mixerOpen]);

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void document.documentElement.requestFullscreen().catch(() => undefined);
  };

  const badge = track ? lyricsBadge(track.lyrics.status) : null;

  return (
    <div
      ref={root}
      className={`stage${quiet ? " stage--quiet" : ""}${mixerOpen ? " stage--with-sheet" : ""}`}
      data-testid="stage"
      data-status={status}
      data-track-id={playback.trackId ?? ""}
    >
      <div className="stage__backdrop" aria-hidden="true" />

      <header className="stage__top">
        <div className="stage__song">
          <div className="stage__title" data-testid="stage-title">
            {track ? track.title : status === "loading" ? "Getting the song ready…" : ""}
          </div>
          <div className="stage__artist" data-testid="stage-artist">
            {track?.artist ?? ""}
            {playback.requestedBy ? <span className="stage__requested"> · sung by {playback.requestedBy}</span> : null}
          </div>
          {badge ? (
            <span className={`badge${track?.lyrics.status === "needs_review" ? " badge--warn" : ""}`} data-testid="stage-lyrics-badge">
              {badge}
            </span>
          ) : null}
        </div>
        <div className="stage__corner">
          {status !== "loading" ? <StageClock /> : null}
          {corner}
        </div>
      </header>

      <main className="stage__center">
        {status === "loading" ? (
          <div className="stage__loading" role="status" data-testid="stage-loading">
            <div className="stage__loading-label">Getting the song ready</div>
            <div className="progress" style={{ "--progress": playback.loadProgress } as React.CSSProperties}>
              <div className="progress__fill" />
            </div>
          </div>
        ) : (
          children
        )}
      </main>

      <footer className="stage__bottom">
        <ControlBar
          leading={
            <button type="button" className="btn btn--small" onClick={onLibrary} data-testid="to-library">
              <Icon name="library" /> Songs
            </button>
          }
          extraTransport={controlsTransport}
          trailing={
            <>
              {controlsTrailing}
              <button
                type="button"
                className={`icon-btn${mixerOpen ? " icon-btn--active" : ""}`}
                onClick={onToggleMixer}
                aria-label="Mixer"
                aria-pressed={mixerOpen}
                title="Mixer (M)"
                data-testid="toggle-mixer"
              >
                <Icon name="sliders" />
              </button>
              <button type="button" className="icon-btn" onClick={toggleFullscreen} aria-label="Full screen" title="Full screen (F)">
                <Icon name="fullscreen" />
              </button>
            </>
          }
        />
      </footer>
    </div>
  );
}

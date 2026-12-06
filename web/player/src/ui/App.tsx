import { useEffect, useState } from "react";
import { JoinCard } from "./join/JoinCard";
import { JoinOverlay } from "./join/JoinOverlay";
import { QueuePanel } from "./queue/QueuePanel";
import { UpNextCard } from "./stage/UpNextCard";
import type { PlayerController } from "../app/controller";
import { ControllerContext, useApp, useController } from "./context";
import { EditorScreen } from "./editor/EditorScreen";
import { useShortcuts } from "./hooks";
import { Icon } from "./Icon";
import { LibraryView } from "./library/LibraryView";
import { MixerPanel } from "./mixer/MixerPanel";
import { GuardStatus } from "./mixer/GuardStatus";
import { VoicesSection } from "./mixer/VoicesSection";
import { MicChips } from "./stage/MicChips";
import { ResultsCard, ScoringSection } from "./stage/Scoring";
import { OFFSET_STEP_MS } from "../lyrics/view";
import { LyricStage } from "./stage/LyricStage";
import { OffsetControl } from "./stage/OffsetControl";
import { StageView } from "./stage/StageView";
import { StartOverlay } from "./StartOverlay";
import { TvControl } from "./TvControl";
import { Toasts } from "./Toasts";

export function App({ controller }: { controller: PlayerController }) {
  return (
    <ControllerContext.Provider value={controller}>
      <Shell />
    </ControllerContext.Provider>
  );
}

type View = "library" | "stage";

function Shell() {
  const controller = useController();
  const hubFatal = useApp((s) => s.hubFatal);
  const audioStarted = useApp((s) => s.audio.started);
  const trackId = useApp((s) => s.playback.trackId);
  const editing = useApp((s) => s.editor !== null);

  const [view, setView] = useState<View>("library");
  const [mixerOpen, setMixerOpen] = useState(false);
  const [joinOpen, setJoinOpen] = useState(false);

  // A song going on stage brings the stage forward; an empty stage sends us back to the songs.
  useEffect(() => {
    setView(trackId ? "stage" : "library");
  }, [trackId]);

  useShortcuts((event) => {
    // The lyric editor has its own keyboard (Space taps, arrows nudge): nothing here may fire under it.
    if (editing) return false;
    switch (event.key) {
      case "e":
      case "E":
        if (view !== "stage" || !trackId) return false;
        void controller.editor.open(trackId);
        return true;
      case " ":
        controller.playback.toggle();
        return true;
      case "ArrowLeft":
        controller.playback.seekBy(-5);
        return true;
      case "ArrowRight":
        controller.playback.seekBy(5);
        return true;
      case "m":
      case "M":
        setMixerOpen((open) => !open);
        return true;
      case "l":
      case "L":
        setView((current) => (current === "stage" || !trackId ? "library" : "stage"));
        return true;
      case "f":
      case "F":
        if (document.fullscreenElement) void document.exitFullscreen();
        else void document.documentElement.requestFullscreen().catch(() => undefined);
        return true;
      case "n":
      case "N":
        controller.queue.next();
        return true;
      case "q":
      case "Q":
        setJoinOpen((open) => !open);
        return true;
      case "[":
        controller.playback.nudgeOffset(-OFFSET_STEP_MS);
        return true;
      case "]":
        controller.playback.nudgeOffset(OFFSET_STEP_MS);
        return true;
      case "Escape":
        if (mixerOpen) {
          setMixerOpen(false);
          return true;
        }
        return false;
      default:
        return false;
    }
  });

  return (
    <>
      {editing ? (
        <EditorScreen />
      ) : view === "stage" && trackId ? (
        <StageView
          onLibrary={() => setView("library")}
          onEditLyrics={() => void controller.editor.open(trackId)}
          mixerOpen={mixerOpen}
          onToggleMixer={() => setMixerOpen((open) => !open)}
          controlsTransport={<NextButton />}
          controlsTrailing={
            <>
              <TvControl />
              <OffsetControl />
              <PhonesButton onOpen={() => setJoinOpen(true)} compact />
            </>
          }
          corner={<MicChips />}
        >
          <LyricStage />
          <ResultsCard />
          <UpNextCard />
        </StageView>
      ) : (
        <div className="app">
          <TopBar mixerOpen={mixerOpen} onToggleMixer={() => setMixerOpen((open) => !open)} onJoin={() => setJoinOpen(true)} />
          <LibraryView
            currentTrackId={trackId}
            onSing={(track) => void controller.playback.loadTrack(track.id, { autoplay: true })}
            onEdit={(track) => void controller.editor.open(track.id)}
            onQueue={(track) => {
              if (controller.queue.add(track.id)) controller.notify("success", `“${track.title}” is in the queue.`, { key: "queued", ttlMs: 2500 });
            }}
            side={
              <>
                <JoinCard onOpen={() => setJoinOpen(true)} />
                <QueuePanel />
              </>
            }
          />
          {trackId ? <NowPlayingBar onStage={() => setView("stage")} /> : null}
        </div>
      )}
      <MixerPanel open={mixerOpen} onClose={() => setMixerOpen(false)} voices={
          <>
            <VoicesSection guard={<GuardStatus />} />
            <ScoringSection />
          </>
        } />
      <ConnectionBanner />
      <JoinOverlay open={joinOpen} onClose={() => setJoinOpen(false)} />
      <Toasts raised={!editing && (view === "stage" || trackId !== null)} />
      {!audioStarted ? <StartOverlay /> : null}
      {hubFatal ? <ReplacedOverlay /> : null}
    </>
  );
}

/**
 * A strip across the top while the connection to the karaoke app is down. The music keeps
 * playing (it is all in this page); phones and the library come back when the connection does.
 */
function ConnectionBanner() {
  const controller = useController();
  const status = useApp((s) => s.hubStatus);
  const fatal = useApp((s) => s.hubFatal);
  const everConnected = useApp((s) => s.hostClientId !== null);
  if (fatal || status === "open" || status === "idle" || (status === "connecting" && !everConnected)) return null;
  return (
    <div className="connection-banner" role="alert" data-testid="connection-banner">
      <span>
        {status === "closed"
          ? "Not connected to the karaoke app. Phones and the song list are on hold."
          : "Lost the connection to the karaoke app. Trying again…"}
      </span>
      {status === "closed" ? (
        <button type="button" className="btn btn--small" onClick={() => controller.reconnect()}>
          Connect again
        </button>
      ) : null}
    </div>
  );
}

/** Opens the join overlay; shows how many phones are in the room. */
function PhonesButton({ onOpen, compact = false }: { onOpen: () => void; compact?: boolean }) {
  const count = useApp((s) => s.room?.phones.length ?? 0);
  if (compact) {
    return (
      <button type="button" className="icon-btn icon-btn--badged" onClick={onOpen} aria-label={`Phones (${count})`} title="Join with a phone (Q)" data-testid="open-join">
        <Icon name="phone" />
        {count > 0 ? <span className="count-pill count-pill--corner">{count}</span> : null}
      </button>
    );
  }
  return (
    <button type="button" className="btn btn--small" onClick={onOpen} data-testid="open-join">
      <Icon name="phone" /> Phones <span className="count-pill">{count}</span>
    </button>
  );
}

/** "Next" on the stage: takes the first queued song, or ends the current one when nothing is queued. */
function NextButton() {
  const controller = useController();
  const queued = useApp((s) => s.queue.length);
  const loaded = useApp((s) => s.playback.status === "playing" || s.playback.status === "paused" || s.playback.status === "ended");
  return (
    <button
      type="button"
      className="icon-btn icon-btn--badged"
      onClick={() => controller.queue.next()}
      disabled={!loaded && queued === 0}
      aria-label={queued > 0 ? `Next song (${queued} queued)` : "End this song"}
      title="Next song (N)"
      data-testid="next"
    >
      <Icon name="next" />
      {queued > 0 ? <span className="count-pill count-pill--corner">{queued}</span> : null}
    </button>
  );
}

function TopBar({ mixerOpen, onToggleMixer, onJoin }: { mixerOpen: boolean; onToggleMixer: () => void; onJoin: () => void }) {
  const status = useApp((s) => s.hubStatus);
  const label = status === "open" ? "Connected" : status === "closed" ? "Not connected" : "Connecting…";
  const dot = status === "open" ? "ok" : status === "closed" ? "bad" : "busy";
  return (
    <header className="topbar">
      <span className="wordmark wordmark--small">Karaoke</span>
      <span className="topbar__status" data-testid="hub-status" data-status={status}>
        <span className={`status-dot status-dot--${dot}`} aria-hidden="true" />
        {label}
      </span>
      <span className="topbar__spacer" />
      <div className="topbar__actions">
        <TvControl />
        <PhonesButton onOpen={onJoin} />
        <button type="button" className="btn btn--small" onClick={onToggleMixer} aria-pressed={mixerOpen} data-testid="toggle-mixer">
          <Icon name="sliders" /> Mixer
        </button>
      </div>
    </header>
  );
}

/** A slim bar at the bottom of the library while a song is on stage. */
function NowPlayingBar({ onStage }: { onStage: () => void }) {
  const controller = useController();
  const playback = useApp((s) => s.playback);
  const playing = playback.status === "playing";
  const loaded = playback.status === "playing" || playback.status === "paused" || playback.status === "ended";
  return (
    <div className="nowplaying" data-testid="nowplaying">
      <div className="nowplaying__text">
        <span className="nowplaying__label">On stage</span>
        <span className="nowplaying__title">{playback.track?.title ?? "Getting the song ready…"}</span>
      </div>
      <button
        type="button"
        className="icon-btn"
        onClick={() => controller.playback.toggle()}
        disabled={!loaded}
        aria-label={playing ? "Pause" : "Play"}
      >
        <Icon name={playing ? "pause" : "play"} />
      </button>
      <button type="button" className="icon-btn icon-btn--danger" onClick={() => controller.playback.stop()} aria-label="Take the song off the stage">
        <Icon name="stop" />
      </button>
      <button type="button" className="btn btn--primary btn--small" onClick={onStage} data-testid="to-stage">
        Back to the lyrics
      </button>
    </div>
  );
}

/** Shown when another karaoke screen connected and the hub closed this one. */
function ReplacedOverlay() {
  const controller = useController();
  return (
    <div className="overlay" role="alertdialog" aria-labelledby="replaced-title" data-testid="replaced-overlay">
      <div className="overlay__card">
        <h1 id="replaced-title">The karaoke screen is open somewhere else</h1>
        <p className="overlay__lede">
          Only one screen plays sound at a time. Another screen has taken over, or TV access was turned off. Use TV screen to switch off TV access, or take over here.
        </p>
        <button type="button" className="btn btn--primary btn--large" onClick={() => controller.reconnect()}>
          Use this screen
        </button>
        <TvControl />
      </div>
    </div>
  );
}

/** Remote control: transport, mix, panic. The host owns the state; this page sends commands and follows. */
import { useEffect, useState } from "react";
import { livePosition, type MixerState, type PlaybackAction, type PlaybackState } from "@contracts";
import { clamp, formatClock, formatPercent } from "../lib/format";
import { useStore } from "../lib/store";
import { useApp } from "./context";
import { Slider, Switch, useHostValue } from "./controls";
import { NextIcon, PauseIcon, PlayIcon, RestartIcon, WarningIcon } from "./icons";

function useHostOpen(): boolean {
  const app = useApp();
  const online = useStore(app.session.conn, (conn) => conn.phase === "open");
  const hostConnected = useStore(app.session.room, (room) => room?.hostConnected === true);
  return online && hostConnected;
}

export function RemoteTab() {
  const app = useApp();
  const playback = useStore(app.session.playback);
  const mixer = useStore(app.session.mixer);
  const hostOpen = useHostOpen();

  return (
    <div className="remote">
      <NowPlaying playback={playback} disabled={!hostOpen} />
      <Mix mixer={mixer} disabled={!hostOpen} />
      <PanicButton />
    </div>
  );
}

// ----------------------------------------------------------------------------- transport

const STATUS_LABEL: Record<PlaybackState["status"], string> = {
  idle: "Nothing playing",
  loading: "Loading…",
  playing: "Playing",
  paused: "Paused",
  ended: "Finished",
};

/** The song position right now, refreshed a few times a second while playing. */
function useLivePosition(playback: PlaybackState | null): number {
  const app = useApp();
  const [position, setPosition] = useState(0);
  useEffect(() => {
    if (!playback) {
      setPosition(0);
      return;
    }
    const read = () => setPosition(livePosition(playback, app.session.serverNow()));
    read();
    if (playback.status !== "playing") return;
    const id = setInterval(read, 250);
    return () => clearInterval(id);
  }, [app, playback]);
  return position;
}

function NowPlaying({ playback, disabled }: { playback: PlaybackState | null; disabled: boolean }) {
  const app = useApp();
  const tracks = useStore(app.library.tracks);
  const queueLength = useStore(app.session.queue, (items) => items.length);
  const live = useLivePosition(playback);
  const seek = useHostValue<number | null>(null);

  const trackId = playback?.trackId ?? null;
  const track = trackId ? (tracks.items.find((item) => item.id === trackId) ?? null) : null;
  const status = playback?.status ?? "idle";
  const hasTrack = trackId !== null && status !== "idle";
  const duration = track?.durationSec ?? 0;
  const position = seek.value ?? (duration > 0 ? clamp(live, 0, duration) : live);

  const command = (action: PlaybackAction, positionSec: number | null = null) => {
    app.session.send("playback.command", { action, positionSec });
  };

  let main: { label: string; icon: "play" | "pause"; action: PlaybackAction | null };
  if (status === "playing") main = { label: "Pause", icon: "pause", action: "pause" };
  else if (status === "paused") main = { label: "Play", icon: "play", action: "play" };
  else if (status === "ended") main = { label: "Play again", icon: "play", action: "restart" };
  else if (status === "loading") main = { label: "Loading", icon: "play", action: null };
  else main = { label: "Start the first song", icon: "play", action: queueLength > 0 ? "next" : null };

  return (
    <section className="card now" data-testid="now-playing" data-status={status}>
      <div className="now__head">
        <span className="label" data-testid="playback-status">
          {STATUS_LABEL[status]}
        </span>
      </div>
      <h2 className="now__title" data-testid="now-title">
        {hasTrack ? (track?.title ?? "A song") : "No song yet"}
      </h2>
      <p className="now__artist">
        {hasTrack ? (track?.artist ?? " ") : queueLength > 0 ? "Press play to start the first song in the queue." : "Add a song from the Songs tab to get going."}
      </p>

      <div className="seek">
        <Slider
          label="Position in the song"
          testId="seek"
          value={position}
          max={duration > 0 ? duration : 1}
          step={0.1}
          disabled={disabled || !hasTrack || duration <= 0}
          valueText={`${formatClock(position)} of ${formatClock(duration)}`}
          onInput={(value) => seek.setLocal(value)}
          onCommit={(value) => {
            seek.setLocal(value);
            command("seek", value);
          }}
        />
        <div className="seek__times">
          <span data-testid="seek-position">{formatClock(position)}</span>
          <span data-testid="seek-duration">{duration > 0 ? formatClock(duration) : "–:––"}</span>
        </div>
      </div>

      <div className="transport">
        <button type="button" className="tbtn" aria-label="Start the song again" data-testid="btn-restart" disabled={disabled || !hasTrack} onClick={() => command("restart")}>
          <RestartIcon size={26} />
        </button>
        <button
          type="button"
          className="tbtn tbtn--main"
          aria-label={main.label}
          data-testid="btn-playpause"
          data-action={main.action ?? "none"}
          disabled={disabled || main.action === null}
          onClick={() => main.action && command(main.action)}
        >
          {main.icon === "pause" ? <PauseIcon size={36} /> : <PlayIcon size={36} />}
        </button>
        <button
          type="button"
          className="tbtn"
          aria-label="Next song"
          data-testid="btn-next"
          disabled={disabled || (!hasTrack && queueLength === 0)}
          onClick={() => command("next")}
        >
          <NextIcon size={26} />
        </button>
      </div>
    </section>
  );
}

// ----------------------------------------------------------------------------- mixer

function Mix({ mixer, disabled }: { mixer: MixerState | null; disabled: boolean }) {
  const app = useApp();
  const me = useStore(app.session.me);
  const monitor = useHostValue(mixer?.micMonitor ?? true);

  if (!mixer) {
    return (
      <section className="card mix" data-testid="mixer" data-empty>
        <span className="label">The mix</span>
        <p className="note">The volume sliders appear here once the karaoke screen is open.</p>
      </section>
    );
  }

  const myGain = me ? (mixer.mics[me.clientId]?.gain ?? 1) : 1;

  return (
    <section className="card mix" data-testid="mixer">
      <span className="label">The mix</span>
      <MixSlider path="stems.instrumental" label="Music" hostValue={mixer.stems.instrumental} max={1} disabled={disabled} />
      <MixSlider path="stems.lead" label="Original singer" hostValue={mixer.stems.lead} max={1} disabled={disabled} />
      <MixSlider path="stems.backing" label="Backing voices" hostValue={mixer.stems.backing} max={1} disabled={disabled} />

      <div className="row row--inset">
        <div className="row__text">
          <strong>Hear our voices</strong>
          <span>{monitor.value ? "Microphones play through the speakers" : "Microphones are silent in the speakers"}</span>
        </div>
        <Switch
          label="Hear our voices"
          testId="switch-monitor"
          checked={monitor.value}
          disabled={disabled}
          onChange={(on) => {
            monitor.setLocal(on);
            app.session.send("mixer.command", { path: "micMonitor", value: on });
          }}
        />
      </div>

      {me && <MixSlider path={`mics.${me.clientId}.gain`} testId="mix-mygain" label="My microphone" hostValue={myGain} max={2} disabled={disabled} />}
    </section>
  );
}

function MixSlider(props: { path: string; label: string; hostValue: number; max: number; disabled: boolean; testId?: string }) {
  const app = useApp();
  const { value, setLocal } = useHostValue(props.hostValue);
  const testId = props.testId ?? `mix-${props.path.replace(/\./g, "-")}`;
  return (
    <div className="mixrow">
      <div className="mixrow__head">
        <span>{props.label}</span>
        <span className="mixrow__value" data-testid={`${testId}-value`}>
          {formatPercent(value)}
        </span>
      </div>
      <Slider
        label={props.label}
        testId={testId}
        value={value}
        max={props.max}
        step={0.01}
        disabled={props.disabled}
        valueText={formatPercent(value)}
        onInput={(next) => {
          setLocal(next);
          app.sendMixer(props.path, next);
        }}
        onCommit={() => app.flushMixer(props.path)}
      />
    </div>
  );
}

// ----------------------------------------------------------------------------- panic

export function PanicButton({ compact = false }: { compact?: boolean }) {
  const app = useApp();
  const hostOpen = useHostOpen();
  return (
    <button
      type="button"
      className={compact ? "panic panic--compact" : "panic"}
      data-testid="panic"
      disabled={!hostOpen}
      onClick={() => {
        if (app.session.send("mic.panic", {})) app.session.toast("All microphones silenced.", "good");
      }}
    >
      <WarningIcon size={compact ? 20 : 24} />
      <span>
        Silence all microphones
        {!compact && <small>For when the speakers start to howl</small>}
      </span>
    </button>
  );
}

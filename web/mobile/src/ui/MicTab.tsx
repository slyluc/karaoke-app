/** The microphone: one big state you can read from arm's length, and the few controls around it. */
import { useEffect, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import type { PhoneInfo } from "@contracts";
import { initials } from "../lib/format";
import { isLevelStale, meterPosition } from "../lib/level";
import { permissionSteps, recommendedBrowser, type MicBlocker } from "../lib/platform";
import { useStore } from "../lib/store";
import { processingStillOn, type ReportedConstraints } from "../mic/constraints";
import { effectiveMuted, type MicMachineState } from "../mic/machine";
import { captureErrorCopy, micCaption, micHeadline, micView, type MicView } from "../mic/view";
import type { PitchEngineState } from "../pitch/engine";
import { useApp } from "./context";
import { Switch, useTick } from "./controls";
import { HandIcon, MicIcon, MicOffIcon, WarningIcon } from "./icons";
import { PanicButton } from "./RemoteTab";
import { SongPanel, useHasSong } from "./SongPanel";

export function MicTab() {
  const app = useApp();
  const machine = useStore(app.mic.state);
  const view = micView(machine);
  const blocker = app.support.blocker;
  const hasSong = useHasSong();

  return (
    <div className="mic" data-song={hasSong || undefined}>
      {/* First, and above the blocker cards: a phone without a microphone still gets the lyrics. */}
      <SongPanel />
      {blocker ? (
        <BlockedCard blocker={blocker} />
      ) : (
        <>
          <Hero machine={machine} view={view} />
          <PrimaryAction machine={machine} view={view} />
          <Details machine={machine} view={view} />
        </>
      )}
      <Singers />
      <PanicButton compact />
    </div>
  );
}

// ----------------------------------------------------------------------------- the big state

function Hero({ machine, view }: { machine: MicMachineState; view: MicView }) {
  const app = useApp();
  const level = useStore(app.mic.level);
  const onAir = view.kind === "live";
  const ring = onAir ? meterPosition(level.peak) : 0;
  const busy = view.kind === "connecting" || view.kind === "reconnecting" || view.kind === "waiting-host" || view.kind === "offline" || view.kind === "requesting";
  const off = view.kind === "off";

  const disc = (
    <>
      <span className="disc__ring" aria-hidden="true" />
      {busy && <span className="disc__spin" aria-hidden="true" />}
      <span className="disc__icon" aria-hidden="true">
        {view.kind === "muted" || view.kind === "score-only-muted" || view.kind === "off" || view.kind === "error" || view.kind === "room-full" ? (
          <MicOffIcon size={30} />
        ) : (
          <MicIcon size={30} />
        )}
      </span>
      <span className="disc__word" data-testid="mic-headline">
        {micHeadline(view.kind, machine.holdToTalk)}
      </span>
    </>
  );

  return (
    <section className="hero" aria-live="polite">
      {off ? (
        <button
          type="button"
          className="disc"
          data-mic={view.kind}
          data-testid="mic-disc"
          style={{ "--level": ring } as CSSProperties}
          onClick={() => app.mic.enable()}
          aria-label="Microphone is off. Turn on microphone"
        >
          {disc}
        </button>
      ) : (
        <div className="disc" data-mic={view.kind} data-testid="mic-disc" style={{ "--level": ring } as CSSProperties} role="img" aria-label={`Microphone: ${micCaption(view.kind, machine.holdToTalk)}`}>
          {disc}
        </div>
      )}
      <p className="hero__caption" data-testid="mic-caption">
        {micCaption(view.kind, machine.holdToTalk)}
      </p>
    </section>
  );
}

// ----------------------------------------------------------------------------- the main button

function PrimaryAction({ machine, view }: { machine: MicMachineState; view: MicView }) {
  const app = useApp();
  const resume = () => {
    app.mic.resume();
    app.session.checkAlive(2500);
  };

  switch (view.kind) {
    case "off":
      return (
        <div className="action">
          <button type="button" className="btn btn--primary btn--xl" data-testid="mic-enable" onClick={() => app.mic.enable()}>
            <MicIcon size={24} /> Turn on microphone
          </button>
          <Advice />
        </div>
      );
    case "requesting":
      return (
        <div className="action">
          <button type="button" className="btn btn--xl" disabled data-testid="mic-waiting">
            Waiting for your phone…
          </button>
          <button type="button" className="btn btn--text" onClick={() => app.mic.disable()} data-testid="mic-cancel">
            Cancel
          </button>
        </div>
      );
    case "needs-resume":
    case "interrupted":
      return (
        <div className="action">
          <button type="button" className="btn btn--primary btn--xl" data-testid="mic-resume" onClick={resume}>
            Tap to resume
          </button>
          <div className="card card--warn" data-testid={view.kind === "needs-resume" ? "mic-lost" : "mic-interrupted"}>
            <p>
              {view.kind === "needs-resume"
                ? "This happens after a phone call, when another app takes the microphone, or when the phone was locked. Nobody can hear you until you resume."
                : "A call or another app is using the microphone. It comes back by itself when that ends — or tap the button to take it back now."}
            </p>
          </div>
          <TurnOff />
        </div>
      );
    case "room-full":
      return (
        <div className="action">
          <div className="card card--warn" data-testid="mic-room-full">
            <h2>All microphones are taken</h2>
            <p>
              The karaoke takes {app.session.room.get()?.maxMics ?? 4} microphones at a time and they are all in use. Your remote control and the song list still
              work. Try again when someone turns theirs off.
            </p>
          </div>
          <button type="button" className="btn btn--primary btn--xl" data-testid="mic-retry" onClick={() => app.mic.enable()}>
            Try again
          </button>
        </div>
      );
    case "error":
      return <CaptureError view={view} />;
    default:
      return (
        <div className="action">
          {machine.holdToTalk ? <HoldToTalk held={machine.talkHeld} /> : <MuteButton muted={effectiveMuted(machine)} />}
          {(view.kind === "score-only" || view.kind === "score-only-muted") && <ScoreOnlyCard />}
        </div>
      );
  }
}

/** Pitch cannot be measured in this browser (or stopped working): there is nothing to score with. */
function pitchBroken(state: PitchEngineState): boolean {
  return state === "unsupported" || state === "failed" || state === "stalled";
}

/** No audio connection: say so plainly, and say what still works. */
function ScoreOnlyCard() {
  const app = useApp();
  const pitch = useStore(app.pitch.state);
  const broken = pitchBroken(pitch);
  return (
    <div className="card card--warn" data-testid="score-only" data-scoring={broken ? "no" : "yes"}>
      <h2>The room cannot hear this phone</h2>
      {broken ? (
        <p>
          Its sound is not reaching the karaoke screen, and this browser cannot measure your singing either, so there are no scores from this phone. The remote
          control and the song list still work.
        </p>
      ) : (
        <p>
          Its sound is not reaching the karaoke screen, so you will not come out of the speakers. Your singing is still measured on this phone and scored — sing
          along!
        </p>
      )}
      <p className="note">
        The phone keeps trying in the background. This usually means the phone and the karaoke computer are on different Wi-Fi networks, or the router keeps
        devices apart (a “guest” network does that).
      </p>
      <button type="button" className="btn btn--ghost" data-testid="score-only-retry" onClick={() => app.mic.resume()}>
        Try to connect again now
      </button>
    </div>
  );
}

function MuteButton({ muted }: { muted: boolean }) {
  const app = useApp();
  return (
    <button type="button" className="btn btn--xl btn--mute" aria-pressed={muted} data-testid="mic-mute" onClick={() => app.mic.setMuted(!muted)}>
      {muted ? <MicOffIcon size={26} /> : <MicIcon size={26} />}
      <span>
        {muted ? "Muted" : "Mute"}
        <small>{muted ? "Tap to unmute" : "Tap to go silent"}</small>
      </span>
    </button>
  );
}

function HoldToTalk({ held }: { held: boolean }) {
  const app = useApp();
  const pointer = useRef<number | null>(null);

  // Never leave the microphone open because the release was missed.
  useEffect(() => {
    const release = () => {
      pointer.current = null;
      app.mic.talk(false);
    };
    const onVisibility = () => {
      if (document.visibilityState !== "visible") release();
    };
    window.addEventListener("blur", release);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", release);
      document.removeEventListener("visibilitychange", onVisibility);
      app.mic.talk(false);
    };
  }, [app]);

  const down = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    pointer.current = event.pointerId;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      /* capture is a nicety */
    }
    app.mic.talk(true);
  };
  const up = (event: PointerEvent<HTMLButtonElement>) => {
    if (pointer.current !== event.pointerId) return;
    pointer.current = null;
    app.mic.talk(false);
  };

  return (
    <button
      type="button"
      className="btn btn--xl btn--hold"
      data-held={held || undefined}
      data-testid="mic-hold"
      aria-pressed={held}
      onPointerDown={down}
      onPointerUp={up}
      onPointerCancel={up}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if ((event.key === " " || event.key === "Enter") && !event.repeat) app.mic.talk(true);
      }}
      onKeyUp={(event) => {
        if (event.key === " " || event.key === "Enter") app.mic.talk(false);
      }}
    >
      <HandIcon size={26} />
      <span>
        {held ? "You are on" : "Hold to sing"}
        <small>{held ? "Let go to mute" : "Muted until you hold this"}</small>
      </span>
    </button>
  );
}

function TurnOff() {
  const app = useApp();
  return (
    <button type="button" className="btn btn--text" data-testid="mic-disable" onClick={() => app.mic.disable()}>
      Turn off microphone
    </button>
  );
}

function Advice() {
  const app = useApp();
  const advice = app.support.advice;
  if (!advice) return null;
  const browser = recommendedBrowser(app.platform.os);
  return (
    <p className="note" data-testid="mic-advice" data-advice={advice}>
      {advice === "prefer-safari"
        ? "On an iPhone the microphone works best in Safari. If it will not start here, open this page in Safari."
        : `You are in ${app.platform.inApp || "an app"}’s built-in browser. If the microphone will not start, open this page in ${browser}.`}
    </p>
  );
}

function CaptureError({ view }: { view: MicView }) {
  const app = useApp();
  const error = view.error ?? "failed";
  const copy = captureErrorCopy(error);
  const steps = copy.showPermissionSteps ? permissionSteps(app.platform) : [];
  const inApp = app.platform.inApp !== null;
  return (
    <div className="action">
      <div className="card card--danger" data-testid="mic-error" data-error={error}>
        <h2>
          <WarningIcon size={20} /> {copy.title}
        </h2>
        <p>{copy.body}</p>
        {steps.length > 0 && (
          <ol className="steps" data-testid="permission-steps">
            {steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        )}
        {error === "denied" && inApp && (
          <p>
            Built-in browsers of other apps often cannot use the microphone at all. If the steps do not help, open this page in{" "}
            {recommendedBrowser(app.platform.os)}.
          </p>
        )}
        {error === "insecure" && (
          <a className="btn btn--ghost" href={app.setupUrl} data-testid="setup-link">
            Open the setup page
          </a>
        )}
      </div>
      {copy.canRetry && (
        <button type="button" className="btn btn--primary btn--xl" data-testid="mic-retry" onClick={() => app.mic.enable()}>
          Try again
        </button>
      )}
      {(error === "unsupported" || (error === "denied" && inApp)) && <CopyLinkButton />}
    </div>
  );
}

// ----------------------------------------------------------------------------- cannot offer a microphone at all

function BlockedCard({ blocker }: { blocker: MicBlocker }) {
  const app = useApp();
  const browser = recommendedBrowser(app.platform.os);

  if (blocker.kind === "insecure") {
    return (
      <section className="card card--warn blocked" data-testid="mic-blocked" data-blocker="insecure">
        <h2>
          <WarningIcon size={20} /> The microphone needs the secure link
        </h2>
        <p>
          Phones only allow the microphone on a secure page, and this page was opened the plain way. Open the setup page, follow the steps once, then scan the QR
          code on the karaoke screen again.
        </p>
        <a className="btn btn--primary" href={app.setupUrl} data-testid="setup-link">
          Open the setup page
        </a>
        <p className="note">The remote control and the song list work here in the meantime.</p>
      </section>
    );
  }

  const where =
    blocker.kind === "in-app"
      ? `${blocker.app ? `${blocker.app}’s` : "This app’s"} built-in browser cannot use the microphone.`
      : "This browser cannot use the microphone.";
  const androidIntent =
    app.platform.os === "android"
      ? `intent://${window.location.host}${window.location.pathname}${window.location.search}#Intent;scheme=${window.location.protocol.replace(":", "")};package=com.android.chrome;end`
      : null;

  return (
    <section className="card card--warn blocked" data-testid="mic-blocked" data-blocker={blocker.kind}>
      <h2>
        <WarningIcon size={20} /> Open this page in {browser}
      </h2>
      <p>{where}</p>
      {app.platform.os === "ios" ? (
        <ol className="steps">
          <li>Tap the ••• or share button of this app.</li>
          <li>Choose “Open in Safari” (or “Open in browser”).</li>
          <li>If there is no such button, copy the link below and paste it into Safari.</li>
        </ol>
      ) : app.platform.os === "android" ? (
        <ol className="steps">
          <li>Tap “Open in Chrome” below.</li>
          <li>If nothing happens, tap the ⋮ menu of this app and choose “Open in browser”.</li>
        </ol>
      ) : null}
      {androidIntent && (
        <a className="btn btn--primary" href={androidIntent} data-testid="open-in-chrome">
          Open in Chrome
        </a>
      )}
      <CopyLinkButton />
      <p className="note">The remote control and the song list work here in the meantime.</p>
    </section>
  );
}

function CopyLinkButton() {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setState("copied");
    } catch {
      setState("failed");
    }
  };
  return (
    <>
      <button type="button" className="btn btn--ghost" onClick={copy} data-testid="copy-link">
        {state === "copied" ? "Link copied" : "Copy the link"}
      </button>
      {state === "failed" && <p className="note linktext">{window.location.href}</p>}
    </>
  );
}

// ----------------------------------------------------------------------------- meter, settings, notes

function Details({ machine, view }: { machine: MicMachineState; view: MicView }) {
  const app = useApp();
  const wakeLock = useStore(app.wakeLock);
  const me = useStore(app.session.me);
  const hostMutedReal = useStore(app.session.mixer, (mixer) => (me ? mixer?.mics[me.clientId]?.muted === true : false));
  const hostMuted = hostMutedReal || app.debug.has("host-muted");
  if (!machine.wanted || view.kind === "requesting") return null;

  const ready = machine.capture.kind === "ready";
  const scoreOnly = view.kind === "score-only" || view.kind === "score-only-muted";
  return (
    <div className="details">
      <PitchBlocked />
      {hostMuted && (view.kind === "live" || view.kind === "muted") && (
        <div className="card card--warn" data-testid="host-muted">
          <h2>Silenced from the karaoke screen</h2>
          <p>Someone pressed “silence all microphones”, or the screen muted you. You are connected, but the speakers are not playing you.</p>
          <button
            type="button"
            className="btn btn--ghost"
            data-testid="host-unmute"
            onClick={() => me && app.session.send("mixer.command", { path: `mics.${me.clientId}.muted`, value: false })}
          >
            Turn my microphone back on
          </button>
        </div>
      )}

      {ready && (scoreOnly ? <OwnLevelCard /> : <LevelCard connected={machine.phase === "connected"} />)}

      <div className="row">
        <div className="row__text">
          <strong>Hold to sing</strong>
          <span>Stay muted except while you hold the button</span>
        </div>
        <Switch label="Hold to sing" checked={machine.holdToTalk} onChange={(on) => app.setHoldToTalk(on)} testId="hold-switch" />
      </div>

      {machine.capture.kind === "ready" && <Processing constraints={machine.capture.constraints} />}

      {(wakeLock === "unsupported" || wakeLock === "failed") && (
        <p className="note note--warn" data-testid="wakelock-note">
          Keep this screen on. If the phone locks or you switch to another app, the microphone stops.
        </p>
      )}

      {view.kind !== "needs-resume" && view.kind !== "interrupted" && <TurnOff />}
    </div>
  );
}

const SEGMENTS = 22;

function LevelCard({ connected }: { connected: boolean }) {
  const app = useApp();
  const level = useStore(app.mic.level);
  const connectedAt = useStore(app.mic.connectedAt);
  const now = useTick(1000, connected);
  const stale = connected && connectedAt > 0 && isLevelStale(level.at, connectedAt, now);

  const fresh = connected && !stale && level.at > 0;
  const lit = fresh ? Math.round(meterPosition(level.rms) * SEGMENTS) : 0;
  const peak = fresh ? Math.round(meterPosition(level.peak) * SEGMENTS) : 0;

  return (
    <section className="card meter" data-testid="level-card" data-stale={stale || undefined}>
      <div className="meter__head">
        <span className="label">What the karaoke screen hears</span>
        <span className="meter__delay" data-testid="mic-delay" title="Measured by the karaoke screen">
          {fresh && level.latencyMs !== null ? `Delay ${Math.round(level.latencyMs)} ms` : "Delay —"}
        </span>
      </div>
      <div className="meter__bar" data-testid="level-meter" data-lit={lit} role="meter" aria-label="Microphone level" aria-valuemin={0} aria-valuemax={SEGMENTS} aria-valuenow={lit}>
        {Array.from({ length: SEGMENTS }, (_, index) => (
          <span key={index} className="meter__seg" data-on={index < lit || undefined} data-peak={(peak > 0 && index === peak - 1) || undefined} data-zone={index >= SEGMENTS - 3 ? "hot" : index >= SEGMENTS - 8 ? "warm" : "ok"} />
        ))}
      </div>
      {fresh && level.clipping && (
        <p className="note note--warn" data-testid="level-clipping">
          Too loud — hold the phone a little further from your mouth.
        </p>
      )}
      {stale && (
        <p className="note note--warn" data-testid="level-stale">
          The karaoke screen is not reporting your microphone right now. If nobody can hear you, turn the microphone off and on again.
        </p>
      )}
      {!connected && <p className="note">The meter starts when the karaoke screen hears you.</p>}
    </section>
  );
}

/** A browser that will not start audio processing without a tap: ask for that tap. */
function PitchBlocked() {
  const app = useApp();
  const pitch = useStore(app.pitch.state);
  if (pitch !== "blocked") return null;
  return (
    <div className="card card--warn" data-testid="pitch-blocked">
      <h2>One more tap to keep score</h2>
      <p>Your phone needs a tap before it lets this page listen for the notes you sing. The room can hear you either way.</p>
      <button type="button" className="btn btn--primary" data-testid="pitch-unlock" onClick={() => app.pitch.unlock()}>
        Tap to start scoring
      </button>
    </div>
  );
}

/** Score-only has no host meter: show what this phone itself measures while a song plays. */
function OwnLevelCard() {
  const app = useApp();
  const reading = useStore(app.pitchSender.reading);
  const pitch = useStore(app.pitch.state);
  const now = useTick(500, reading.at > 0);
  const fresh = reading.at > 0 && now - reading.at < 1500;
  const lit = fresh ? Math.round(meterPosition(reading.rms) * SEGMENTS) : 0;
  return (
    <section className="card meter" data-testid="own-level-card">
      <div className="meter__head">
        <span className="label">What this phone hears</span>
        <span className="meter__delay" data-testid="own-pitch">
          {fresh && reading.f0 > 0 ? `${Math.round(reading.f0)} Hz` : "—"}
        </span>
      </div>
      <div className="meter__bar" data-testid="own-level-meter" data-lit={lit} role="meter" aria-label="Level measured on this phone" aria-valuemin={0} aria-valuemax={SEGMENTS} aria-valuenow={lit}>
        {Array.from({ length: SEGMENTS }, (_, index) => (
          <span key={index} className="meter__seg" data-on={index < lit || undefined} data-zone={index >= SEGMENTS - 3 ? "hot" : index >= SEGMENTS - 8 ? "warm" : "ok"} />
        ))}
      </div>
      <p className="note">
        {pitchBroken(pitch)
          ? "This browser cannot measure your singing."
          : fresh
            ? "Measured on this phone and sent to the karaoke screen as numbers, for your score."
            : "The meter moves while a song is playing and you are not muted."}
      </p>
    </section>
  );
}

function Processing({ constraints }: { constraints: ReportedConstraints }) {
  const stillOn = processingStillOn(constraints);
  const items: Array<[string, string, boolean | null]> = [
    ["echoCancellation", "Echo cancelling", constraints.echoCancellation],
    ["noiseSuppression", "Noise filter", constraints.noiseSuppression],
    ["autoGainControl", "Automatic volume", constraints.autoGainControl],
  ];
  return (
    <section className="card processing" data-testid="processing">
      <span className="label">Sound clean-up, as this phone reports it</span>
      <ul className="chips">
        {items.map(([key, label, value]) => (
          <li key={key} className="chip" data-testid={`constraint-${key}`} data-value={value === null ? "unknown" : value ? "on" : "off"}>
            <span>{label}</span>
            <strong>{value === null ? "not reported" : value ? "on" : "off"}</strong>
          </li>
        ))}
      </ul>
      <p className="note">
        {stillOn.length > 0
          ? `Singing sounds best with all three off. This phone kept ${stillOn.join(" and ")} on, so your voice may sound thinner or pump in volume.`
          : "Singing sounds best with all three off."}
      </p>
    </section>
  );
}

// ----------------------------------------------------------------------------- the other singers

function micLabel(phone: PhoneInfo): string {
  if (phone.mic === "live") return phone.muted ? "Muted" : "Live";
  if (phone.mic === "connecting") return "Connecting";
  if (phone.mic === "score_only") return "Scores only";
  return "Mic off";
}

function Singers() {
  const app = useApp();
  const room = useStore(app.session.room);
  const me = useStore(app.session.me);
  const phones = room?.phones ?? [];
  if (phones.length === 0) return null;
  return (
    <section className="singers" data-testid="singers">
      <span className="label">
        Singers in the room · {phones.filter((phone) => phone.mic !== "off").length} of {room?.maxMics ?? 4} microphones in use
      </span>
      <ul>
        {phones.map((phone) => (
          <li key={phone.clientId} className="singer" data-testid="singer" data-mic={phone.mic} data-muted={phone.muted || undefined} style={{ "--c": phone.color } as CSSProperties}>
            <span className="avatar avatar--sm" aria-hidden="true">
              {initials(phone.name)}
            </span>
            <span className="singer__name">
              {phone.name}
              {phone.clientId === me?.clientId && <em> (you)</em>}
            </span>
            <span className="singer__mic">{micLabel(phone)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

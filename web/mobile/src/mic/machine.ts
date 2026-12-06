/**
 * The microphone connection state machine: a pure function from (state, event) to
 * (state, effects). No timers, no WebRTC, no network in here — the controller runs the
 * effects and feeds results back as events. That keeps every rule of
 * `contracts/README.md` section 5 testable without a browser.
 *
 * Rules implemented here:
 *  - `connId` goes up by one for every new peer connection; `rtc.*` messages for any other
 *    `connId` are ignored.
 *  - ICE `disconnected` for more than 3 s, or `failed`: re-offer with `iceRestart: true` on
 *    the same `connId`, up to three times, waiting 1 s / 2 s / 4 s for each to work. After
 *    that: `rtc.hangup`, then a fresh connection with `connId + 1`.
 *  - A fresh connection is also started when the hub (re)connects, when
 *    `room.state.hostEpoch` changes, and when an `rtc.hangup` arrives while the microphone
 *    should be on.
 *  - `mic.state` is published on every change: `off`, `connecting`, `live`, `score_only`,
 *    plus `muted`.
 *  - Score-only: when an audio connection cannot be made (an offer that is never answered, or
 *    a restart ladder used up) the phone says `score_only` and keeps trying in the background,
 *    spaced by the same back-off as any failed attempt (soon one every 15 s).
 *    Pitch frames do not need the audio connection, so the singer still scores.
 */
import type { IceCandidate, MicStateMsg, MicStatus } from "@contracts";
import type { CaptureErrorKind } from "./captureErrors";
import { toWireConstraints, type ReportedConstraints } from "./constraints";

export const TIMING = {
  /** Triggers that arrive together (a hangup, then the new room state) become one offer. */
  settleMs: 150,
  /** How long ICE may stay `disconnected` before recovery starts. */
  disconnectGraceMs: 3000,
  /** How long each ICE restart gets before the next one. */
  restartWaitMs: [1000, 2000, 4000] as readonly number[],
  /** A fresh offer that has not connected after this long is treated as failed. */
  connectTimeoutMs: 12000,
  /** Wait before the nth fresh connection in a row that never connected. */
  freshBackoffMs: [0, 2000, 4000, 8000, 15000] as readonly number[],
} as const;

/** Quick refusals (a hangup, a failed negotiation) in a row before giving up on audio for now. */
export const SCORE_ONLY_AFTER_FAILURES = 3;

export const MAX_ICE_RESTARTS = TIMING.restartWaitMs.length;

export type IceState = "new" | "checking" | "connected" | "completed" | "disconnected" | "failed" | "closed";

export type TimerId = "settle" | "grace" | "restart" | "connect" | "fresh";

export type CaptureState =
  | { kind: "none" }
  /** `getUserMedia` is pending: the permission prompt may be showing. */
  | { kind: "requesting" }
  | { kind: "ready"; constraints: ReportedConstraints; systemMuted: boolean }
  /** The system ended the capture. Getting it back needs a tap. */
  | { kind: "lost" }
  | { kind: "error"; error: CaptureErrorKind };

export type LinkPhase =
  /** No peer connection is wanted or possible right now. */
  | "idle"
  /** A fresh connection is due; waiting a moment so simultaneous triggers collapse into one. */
  | "settling"
  /** Offer sent; waiting for the answer and for ICE to connect. */
  | "offering"
  | "connected"
  /** ICE restarts in progress on the current connection. */
  | "recovering"
  /** Fresh attempts keep failing; waiting before the next one. */
  | "backoff";

export interface MicMachineState {
  /** The singer wants the microphone on. */
  wanted: boolean;
  capture: CaptureState;
  hubOpen: boolean;
  hostConnected: boolean;
  hostEpoch: number | null;
  phase: LinkPhase;
  /** The connId of the current (or most recent) peer connection. 0 before the first. */
  connId: number;
  hasPc: boolean;
  /** The host's answer for the current connId has arrived. */
  answered: boolean;
  ice: IceState;
  /** ICE restarts sent on the current connection since it last worked. */
  restarts: number;
  /** Fresh connections in a row that never reached `connected`. */
  freshFailures: number;
  /** The host has heard this microphone at least once since it was turned on. */
  everConnected: boolean;
  /**
   * The audio connection could not be made (or restored): the room cannot hear this phone,
   * but its pitch frames still count. Attempts continue slowly in the background.
   */
  scoreOnly: boolean;
  userMuted: boolean;
  holdToTalk: boolean;
  talkHeld: boolean;
  blocked: "room_full" | null;
  /** The last `mic.state` sent on this hub connection. */
  published: MicStateMsg | null;
  forcePublish: boolean;
  /** The `enabled` flag last applied to the capture track. */
  trackEnabled: boolean | null;
  timers: Partial<Record<TimerId, true>>;
}

export function initialMicState(overrides: Partial<MicMachineState> = {}): MicMachineState {
  return {
    wanted: false,
    capture: { kind: "none" },
    hubOpen: false,
    hostConnected: false,
    hostEpoch: null,
    phase: "idle",
    connId: 0,
    hasPc: false,
    answered: false,
    ice: "new",
    restarts: 0,
    freshFailures: 0,
    everConnected: false,
    scoreOnly: false,
    userMuted: false,
    holdToTalk: false,
    talkHeld: false,
    blocked: null,
    published: null,
    forcePublish: false,
    trackEnabled: null,
    timers: {},
    ...overrides,
  };
}

export type MicEvent =
  | { type: "USER_ENABLE" }
  | { type: "USER_DISABLE" }
  | { type: "USER_RESUME" }
  | { type: "SET_MUTED"; muted: boolean }
  | { type: "SET_HOLD_TO_TALK"; on: boolean }
  | { type: "TALK"; held: boolean }
  | { type: "CAPTURE_OK"; constraints: ReportedConstraints; systemMuted: boolean }
  | { type: "CAPTURE_FAILED"; error: CaptureErrorKind }
  | { type: "TRACK_ENDED" }
  | { type: "TRACK_MUTED" }
  | { type: "TRACK_UNMUTED" }
  | { type: "HUB_OPEN"; hostConnected: boolean; hostEpoch: number; connIdFloor: number }
  | { type: "HUB_CLOSED" }
  | { type: "ROOM"; hostConnected: boolean; hostEpoch: number }
  | { type: "ANSWER"; connId: number; sdp: string }
  | { type: "REMOTE_ICE"; connId: number; candidate: IceCandidate | null }
  | { type: "HANGUP"; connId: number | null; reason: string; fromServer: boolean }
  | { type: "HUB_ERROR"; code: string; replyTo: string | null }
  | { type: "ICE"; connId: number; state: IceState }
  | { type: "NEGOTIATION_FAILED"; connId: number }
  | { type: "TIMER"; id: TimerId };

export type MicEffect =
  | { type: "acquire" }
  | { type: "releaseCapture" }
  | { type: "openPc"; connId: number }
  | { type: "restartIce"; connId: number }
  | { type: "closePc" }
  | { type: "applyAnswer"; connId: number; sdp: string }
  | { type: "addRemoteIce"; connId: number; candidate: IceCandidate | null }
  | { type: "replaceTrack" }
  | { type: "sendHangup"; connId: number; reason: string }
  | { type: "publish"; payload: MicStateMsg }
  | { type: "setTrackEnabled"; enabled: boolean }
  | { type: "startTimer"; id: TimerId; ms: number }
  | { type: "cancelTimer"; id: TimerId };

export interface Transition {
  state: MicMachineState;
  effects: MicEffect[];
}

// ----------------------------------------------------------------------------- derived values

/** Is the capture track silenced on purpose (mute button, or hold-to-talk not held)? */
export function effectiveMuted(s: MicMachineState): boolean {
  return s.holdToTalk ? !s.talkHeld : s.userMuted;
}

function canLink(s: MicMachineState): boolean {
  return s.wanted && s.capture.kind === "ready" && s.hubOpen && s.hostConnected && s.blocked === null;
}

/** Score-only is in effect: audio has been given up on for now and there is a host to score for. */
export function inScoreOnly(s: MicMachineState): boolean {
  return s.scoreOnly && s.wanted && s.hubOpen && s.hostConnected && s.phase !== "connected";
}

export function micStatus(s: MicMachineState): MicStatus {
  if (!s.wanted) return "off";
  switch (s.capture.kind) {
    case "ready":
      if (s.phase === "connected") return "live";
      return inScoreOnly(s) ? "score_only" : "connecting";
    case "lost":
      return inScoreOnly(s) ? "score_only" : "connecting";
    case "requesting":
      // First permission prompt: no slot is claimed until there is a microphone.
      return s.hasPc ? "connecting" : "off";
    default:
      return "off";
  }
}

/** The `mic.state` payload that describes this state. */
export function micStatePayload(s: MicMachineState): MicStateMsg {
  const status = micStatus(s);
  if (status === "off") return { status, muted: false, constraints: null };
  // Not sending sound: muted on purpose, paused by the phone, or no working capture right now.
  const silent = effectiveMuted(s) || s.capture.kind !== "ready" || s.capture.systemMuted;
  return {
    status,
    muted: silent,
    constraints: s.capture.kind === "ready" ? toWireConstraints(s.capture.constraints) : null,
  };
}

function samePayload(a: MicStateMsg, b: MicStateMsg): boolean {
  if (a.status !== b.status || a.muted !== b.muted) return false;
  const ca = a.constraints;
  const cb = b.constraints;
  if (ca === null || cb === null) return ca === cb;
  return (
    ca.echoCancellation === cb.echoCancellation &&
    ca.noiseSuppression === cb.noiseSuppression &&
    ca.autoGainControl === cb.autoGainControl
  );
}

// ----------------------------------------------------------------------------- helpers

function start(s: MicMachineState, fx: MicEffect[], id: TimerId, ms: number): void {
  s.timers = { ...s.timers, [id]: true };
  fx.push({ type: "startTimer", id, ms });
}

function cancel(s: MicMachineState, fx: MicEffect[], ...ids: TimerId[]): void {
  for (const id of ids) {
    if (!s.timers[id]) continue;
    const { [id]: _removed, ...rest } = s.timers;
    s.timers = rest;
    fx.push({ type: "cancelTimer", id });
  }
}

/** Close the current peer connection (if any) and forget everything tied to it. */
function dropPc(s: MicMachineState, fx: MicEffect[]): void {
  if (s.hasPc) fx.push({ type: "closePc" });
  s.hasPc = false;
  s.answered = false;
  s.ice = "new";
  s.restarts = 0;
  cancel(s, fx, "grace", "restart", "connect");
}

/** Stop trying to connect: no peer connection, no pending attempt. */
function goIdle(s: MicMachineState, fx: MicEffect[]): void {
  dropPc(s, fx);
  cancel(s, fx, "settle", "fresh");
  s.phase = "idle";
}

/** A fresh peer connection is due as soon as the conditions allow. */
function scheduleLink(s: MicMachineState, fx: MicEffect[]): void {
  dropPc(s, fx);
  cancel(s, fx, "fresh", "settle");
  if (!canLink(s)) {
    s.phase = "idle";
    return;
  }
  s.phase = "settling";
  start(s, fx, "settle", TIMING.settleMs);
}

/** The current attempt never connected: try again, more slowly each time. */
function retryFresh(s: MicMachineState, fx: MicEffect[]): void {
  dropPc(s, fx);
  cancel(s, fx, "fresh", "settle");
  s.freshFailures += 1;
  if (!canLink(s)) {
    s.phase = "idle";
    return;
  }
  if (s.freshFailures >= SCORE_ONLY_AFTER_FAILURES) s.scoreOnly = true;
  const steps = TIMING.freshBackoffMs;
  const delay = steps[Math.min(s.freshFailures, steps.length) - 1];
  if (delay <= 0) {
    s.phase = "settling";
    start(s, fx, "settle", TIMING.settleMs);
  } else {
    s.phase = "backoff";
    start(s, fx, "fresh", delay);
  }
}

function openFresh(s: MicMachineState, fx: MicEffect[]): void {
  s.connId += 1;
  s.hasPc = true;
  s.answered = false;
  s.ice = "new";
  s.restarts = 0;
  s.phase = "offering";
  fx.push({ type: "openPc", connId: s.connId });
  start(s, fx, "connect", TIMING.connectTimeoutMs);
}

/** One step of the ICE restart ladder, or giving up on this connection when it is used up. */
function attemptRestart(s: MicMachineState, fx: MicEffect[]): void {
  cancel(s, fx, "grace", "restart", "connect");
  if (!s.hasPc) return;
  s.phase = "recovering";
  if (!s.hubOpen) return; // cannot signal; a fresh connection follows when the hub is back
  if (s.restarts >= MAX_ICE_RESTARTS) {
    // The ladder is used up: the room cannot hear this phone for now.
    fx.push({ type: "sendHangup", connId: s.connId, reason: "ice_failed" });
    s.scoreOnly = true;
    retryFresh(s, fx);
    return;
  }
  s.restarts += 1;
  fx.push({ type: "restartIce", connId: s.connId });
  start(s, fx, "restart", TIMING.restartWaitMs[s.restarts - 1]);
}

function releaseCapture(s: MicMachineState, fx: MicEffect[]): void {
  if (s.capture.kind === "ready" || s.capture.kind === "requesting" || s.capture.kind === "lost") {
    fx.push({ type: "releaseCapture" });
  }
  s.capture = { kind: "none" };
}

// ----------------------------------------------------------------------------- the reducer

export function reduce(prev: MicMachineState, event: MicEvent): Transition {
  const s: MicMachineState = { ...prev };
  const fx: MicEffect[] = [];

  switch (event.type) {
    case "USER_ENABLE": {
      s.blocked = null;
      if (s.wanted && (s.capture.kind === "requesting" || s.capture.kind === "ready")) break;
      s.wanted = true;
      s.everConnected = false;
      s.scoreOnly = false;
      s.freshFailures = 0;
      s.userMuted = false;
      s.talkHeld = false;
      if (s.capture.kind === "ready") {
        scheduleLink(s, fx);
      } else {
        s.capture = { kind: "requesting" };
        fx.push({ type: "acquire" });
      }
      break;
    }

    case "USER_DISABLE": {
      if (s.hasPc && s.hubOpen) fx.push({ type: "sendHangup", connId: s.connId, reason: "mic_off" });
      goIdle(s, fx);
      releaseCapture(s, fx);
      s.wanted = false;
      s.blocked = null;
      s.userMuted = false;
      s.talkHeld = false;
      s.everConnected = false;
      s.scoreOnly = false;
      break;
    }

    case "USER_RESUME": {
      if (!s.wanted) break;
      const dead = s.capture.kind === "lost" || (s.capture.kind === "ready" && s.capture.systemMuted);
      if (dead) {
        // The old track is stopped before a new one is asked for, so two captures never overlap.
        fx.push({ type: "releaseCapture" });
        s.capture = { kind: "requesting" };
        fx.push({ type: "acquire" });
      }
      if (s.phase === "backoff" || (s.phase === "idle" && canLink(s))) scheduleLink(s, fx);
      break;
    }

    case "SET_MUTED":
      s.userMuted = event.muted;
      break;

    case "SET_HOLD_TO_TALK":
      if (s.holdToTalk === event.on) break;
      // Leaving hold-to-talk never opens a live microphone by surprise.
      if (!event.on) s.userMuted = s.wanted;
      s.holdToTalk = event.on;
      s.talkHeld = false;
      break;

    case "TALK":
      if (s.holdToTalk) s.talkHeld = event.held;
      break;

    case "CAPTURE_OK": {
      if (s.capture.kind !== "requesting") break;
      s.capture = { kind: "ready", constraints: event.constraints, systemMuted: event.systemMuted };
      s.trackEnabled = null;
      if (s.hasPc) fx.push({ type: "replaceTrack" });
      else scheduleLink(s, fx);
      break;
    }

    case "CAPTURE_FAILED": {
      if (s.capture.kind !== "requesting") break;
      if (s.hasPc && s.hubOpen) fx.push({ type: "sendHangup", connId: s.connId, reason: "capture_failed" });
      goIdle(s, fx);
      s.capture = { kind: "error", error: event.error };
      s.wanted = false;
      s.scoreOnly = false;
      break;
    }

    case "TRACK_ENDED": {
      if (s.capture.kind !== "ready") break;
      fx.push({ type: "releaseCapture" });
      s.capture = { kind: "lost" };
      break;
    }

    case "TRACK_MUTED":
      if (s.capture.kind === "ready" && !s.capture.systemMuted) s.capture = { ...s.capture, systemMuted: true };
      break;

    case "TRACK_UNMUTED":
      if (s.capture.kind === "ready" && s.capture.systemMuted) s.capture = { ...s.capture, systemMuted: false };
      break;

    case "HUB_OPEN": {
      s.hubOpen = true;
      s.hostConnected = event.hostConnected;
      s.hostEpoch = event.hostEpoch;
      s.connId = Math.max(s.connId, event.connIdFloor);
      // A new socket is a new client to the hub: it knows nothing about our microphone,
      // and it has told the host that our old connection is gone.
      s.published = null;
      s.freshFailures = 0;
      s.scoreOnly = false; // a new connection to the hub: the whole ladder gets another go
      scheduleLink(s, fx);
      break;
    }

    case "HUB_CLOSED": {
      s.hubOpen = false;
      cancel(s, fx, "settle", "fresh", "restart", "connect");
      // A connection that works (or was working) is left alone: audio may still be flowing
      // straight to the host. Anything half-built cannot finish without signaling.
      if (!(s.hasPc && (s.phase === "connected" || s.phase === "recovering"))) goIdle(s, fx);
      break;
    }

    case "ROOM": {
      const epochChanged = s.hostEpoch !== null && event.hostEpoch !== s.hostEpoch;
      const hostCameBack = !s.hostConnected && event.hostConnected;
      s.hostConnected = event.hostConnected;
      s.hostEpoch = event.hostEpoch;
      if (!s.hubOpen) break;
      if (epochChanged) {
        // A different host page: it has never heard of us, and may be reachable where the last was not.
        s.published = null;
        s.freshFailures = 0;
        s.scoreOnly = false;
        scheduleLink(s, fx);
      } else if (hostCameBack) {
        scheduleLink(s, fx);
      } else if (!event.hostConnected) {
        goIdle(s, fx);
      }
      break;
    }

    case "ANSWER":
      if (!s.hasPc || event.connId !== s.connId) break;
      s.answered = true;
      fx.push({ type: "applyAnswer", connId: event.connId, sdp: event.sdp });
      break;

    case "REMOTE_ICE":
      if (!s.hasPc || event.connId !== s.connId) break;
      fx.push({ type: "addRemoteIce", connId: event.connId, candidate: event.candidate });
      break;

    case "HANGUP": {
      if (event.connId !== null && event.connId !== s.connId) break;
      // When the host goes away the hub also forgets our microphone status.
      if (event.fromServer) s.published = null;
      if (!s.hasPc) break; // nothing to end; any pending attempt carries on
      const wasWorking = s.phase === "connected" || s.phase === "recovering";
      if (wasWorking) scheduleLink(s, fx);
      else retryFresh(s, fx); // refused before it ever connected: do not hammer the host
      break;
    }

    case "HUB_ERROR": {
      if (event.code === "ROOM_FULL") {
        if (!s.wanted) break;
        if (s.hasPc && s.hubOpen) fx.push({ type: "sendHangup", connId: s.connId, reason: "room_full" });
        goIdle(s, fx);
        releaseCapture(s, fx);
        s.wanted = false;
        s.scoreOnly = false;
        s.blocked = "room_full";
        // Make sure the hub ends up with "off" even if one of our two messages got through.
        s.forcePublish = true;
      } else if (event.code === "NO_HOST" && event.replyTo === "rtc.offer") {
        s.hostConnected = false;
        goIdle(s, fx);
      }
      break;
    }

    case "ICE": {
      if (!s.hasPc || event.connId !== s.connId) break;
      s.ice = event.state;
      if (event.state === "connected" || event.state === "completed") {
        cancel(s, fx, "grace", "restart", "connect");
        s.phase = "connected";
        s.restarts = 0;
        s.freshFailures = 0;
        s.everConnected = true;
        s.scoreOnly = false;
      } else if (event.state === "disconnected") {
        if (s.phase === "connected" && !s.timers.grace) start(s, fx, "grace", TIMING.disconnectGraceMs);
      } else if (event.state === "failed") {
        // While a restart is already running its own timer decides what happens next.
        if (s.phase !== "recovering") attemptRestart(s, fx);
      }
      break;
    }

    case "NEGOTIATION_FAILED": {
      if (!s.hasPc || event.connId !== s.connId) break;
      if (s.phase === "offering") {
        if (s.hubOpen) fx.push({ type: "sendHangup", connId: s.connId, reason: "negotiation_failed" });
        retryFresh(s, fx);
      }
      // During recovery the restart timer moves on to the next step by itself.
      break;
    }

    case "TIMER": {
      if (!s.timers[event.id]) break; // cancelled, or from an earlier life
      const { [event.id]: _fired, ...rest } = s.timers;
      s.timers = rest;
      switch (event.id) {
        case "settle":
          if (s.phase === "settling" && canLink(s)) openFresh(s, fx);
          else if (s.phase === "settling") s.phase = "idle";
          break;
        case "fresh":
          if (s.phase === "backoff") scheduleLink(s, fx);
          break;
        case "grace":
          if (s.phase === "connected" && s.ice === "disconnected") attemptRestart(s, fx);
          break;
        case "restart":
          if (s.phase === "recovering") attemptRestart(s, fx);
          break;
        case "connect":
          if (s.phase !== "offering") break;
          if (s.answered) {
            // The host answered but no route was found: that is what ICE restarts are for.
            attemptRestart(s, fx);
          } else {
            // The host never answered: there is no audio connection to be had right now.
            if (s.hubOpen) fx.push({ type: "sendHangup", connId: s.connId, reason: "timeout" });
            s.scoreOnly = true;
            retryFresh(s, fx);
          }
          break;
      }
      break;
    }
  }

  finalize(s, fx);
  return { state: s, effects: fx };
}

/** Bring the track's enabled flag and the published `mic.state` in line with the new state. */
function finalize(s: MicMachineState, fx: MicEffect[]): void {
  if (s.capture.kind === "ready") {
    const enabled = !effectiveMuted(s);
    if (s.trackEnabled !== enabled) {
      s.trackEnabled = enabled;
      fx.push({ type: "setTrackEnabled", enabled });
    }
  } else {
    s.trackEnabled = null;
  }

  if (!s.hubOpen) return;
  const desired = micStatePayload(s);
  const nothingToSay = s.published === null && desired.status === "off" && !s.forcePublish;
  if (!nothingToSay && (s.forcePublish || s.published === null || !samePayload(s.published, desired))) {
    fx.push({ type: "publish", payload: desired });
    s.published = desired;
  }
  s.forcePublish = false;
}

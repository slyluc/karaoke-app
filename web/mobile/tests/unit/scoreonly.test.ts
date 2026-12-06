/**
 * The score-only fallback in the microphone state machine: when the audio connection cannot
 * be made (or restored) the phone says `score_only`, keeps trying in the background, and
 * returns to `live` when a connection works.
 */
import { describe, expect, it } from "vitest";
import {
  SCORE_ONLY_AFTER_FAILURES,
  TIMING,
  inScoreOnly,
  initialMicState,
  micStatePayload,
  micStatus,
  reduce,
  type MicEffect,
  type MicEvent,
  type MicMachineState,
} from "../../src/mic/machine";
import { micCaption, micHeadline, micView } from "../../src/mic/view";
import { framesWanted } from "../../src/pitch/sender";

const CONSTRAINTS = { echoCancellation: false, noiseSuppression: null, autoGainControl: null, channelCount: 1, sampleRate: 48000 };
const PLAYING = { trackId: "trk_demo00000001", status: "playing" as const, positionSec: 3, atServerMs: 0, rate: 1, lyricsRevision: 0 };

function run(state: MicMachineState, ...events: MicEvent[]): { state: MicMachineState; effects: MicEffect[] } {
  const effects: MicEffect[] = [];
  for (const event of events) {
    const result = reduce(state, event);
    state = result.state;
    effects.push(...result.effects);
  }
  return { state, effects };
}

function of<T extends MicEffect["type"]>(effects: MicEffect[], type: T): Array<Extract<MicEffect, { type: T }>> {
  return effects.filter((effect): effect is Extract<MicEffect, { type: T }> => effect.type === type);
}

const HUB_OPEN: MicEvent = { type: "HUB_OPEN", hostConnected: true, hostEpoch: 1, connIdFloor: 0 };
const CAPTURE_OK: MicEvent = { type: "CAPTURE_OK", constraints: CONSTRAINTS, systemMuted: false };
const settle: MicEvent = { type: "TIMER", id: "settle" };
const timer = (id: "connect" | "restart" | "fresh" | "grace"): MicEvent => ({ type: "TIMER", id });

/** Microphone on, offer for connId 1 sent, nothing heard back yet. */
function offering(): MicMachineState {
  return run(initialMicState(), HUB_OPEN, { type: "USER_ENABLE" }, CAPTURE_OK, settle).state;
}

function connected(): MicMachineState {
  return run(offering(), { type: "ANSWER", connId: 1, sdp: "answer" }, { type: "ICE", connId: 1, state: "connected" }).state;
}

/** The host never answers the first offer: the 12 s connect timer runs out. */
function unanswered(): { state: MicMachineState; effects: MicEffect[] } {
  return run(offering(), timer("connect"));
}

describe("entering score-only", () => {
  it("is not score-only while the first attempt is still running", () => {
    const state = offering();
    expect(state.scoreOnly).toBe(false);
    expect(micStatus(state)).toBe("connecting");
    expect(micView(state).kind).toBe("connecting");
  });

  it("switches when an offer is never answered, and says so to the hub", () => {
    const { state, effects } = unanswered();
    expect(of(effects, "sendHangup")).toEqual([{ type: "sendHangup", connId: 1, reason: "timeout" }]);
    expect(state.scoreOnly).toBe(true);
    expect(inScoreOnly(state)).toBe(true);
    expect(of(effects, "publish").map((effect) => effect.payload)).toEqual([
      { status: "score_only", muted: false, constraints: { echoCancellation: false, noiseSuppression: null, autoGainControl: null } },
    ]);
    expect(micView(state).kind).toBe("score-only");
    expect(micHeadline("score-only", false)).toBe("SCORES");
    expect(micCaption("score-only", false)).toMatch(/cannot hear this phone.*still score/);
  });

  it("switches when the host answered but no route was found and the restart ladder is used up", () => {
    const answered = run(offering(), { type: "ANSWER", connId: 1, sdp: "answer" }, { type: "ICE", connId: 1, state: "checking" }).state;
    // connect timeout -> restart 1, then restarts 2 and 3: still "connecting" all the way
    let state = run(answered, timer("connect")).state;
    for (let i = 0; i < 2; i++) {
      expect(micStatus(state)).toBe("connecting");
      state = run(state, timer("restart")).state;
    }
    expect(state.restarts).toBe(3);
    expect(micStatus(state)).toBe("connecting");
    const gaveUp = run(state, timer("restart"));
    expect(of(gaveUp.effects, "sendHangup")).toEqual([{ type: "sendHangup", connId: 1, reason: "ice_failed" }]);
    expect(of(gaveUp.effects, "publish").map((effect) => effect.payload.status)).toEqual(["score_only"]);
    expect(micView(gaveUp.state).kind).toBe("score-only");
  });

  it("switches when a working connection drops and cannot be restored", () => {
    let state = run(connected(), { type: "ICE", connId: 1, state: "disconnected" }, timer("grace")).state;
    expect(micStatus(state)).toBe("connecting");
    expect(micView(state).kind).toBe("reconnecting");
    state = run(state, timer("restart"), timer("restart")).state;
    const gaveUp = run(state, timer("restart"));
    expect(of(gaveUp.effects, "publish").map((effect) => effect.payload.status)).toEqual(["score_only"]);
    expect(gaveUp.state.scoreOnly).toBe(true);
  });

  it("does not switch for one quick refusal, but does when they keep coming", () => {
    let state = offering();
    const statuses: string[] = [];
    for (let i = 1; i <= SCORE_ONLY_AFTER_FAILURES; i++) {
      const refused = run(state, { type: "HANGUP", connId: state.connId, reason: "busy", fromServer: false });
      statuses.push(micStatus(refused.state));
      state = run(refused.state, timer("fresh"), settle).state;
      expect(state.phase).toBe("offering");
    }
    expect(statuses).toEqual(["connecting", "connecting", "score_only"]);
  });

  it("is never score-only without a host to score for", () => {
    const { state } = unanswered();
    const hostGone = run(state, { type: "ROOM", hostConnected: false, hostEpoch: 1 }).state;
    expect(micStatus(hostGone)).toBe("connecting");
    expect(micView(hostGone).kind).toBe("waiting-host");
    const hubGone = run(state, { type: "HUB_CLOSED" }).state;
    expect(micView(hubGone).kind).toBe("offline");
  });
});

describe("while in score-only", () => {
  it("keeps trying in the background without leaving score-only, spaced by the usual back-off", () => {
    let { state } = unanswered();
    const waits: number[] = [];
    const published: string[] = [];
    // The first new attempt follows at once; later ones wait 2, 4, 8, 15, 15 s.
    expect(state.phase).toBe("settling");
    for (let i = 0; i < 5; i++) {
      const attempt = run(state, ...(state.phase === "backoff" ? [timer("fresh"), settle] : [settle]));
      expect(of(attempt.effects, "openPc")).toEqual([{ type: "openPc", connId: i + 2 }]);
      expect(micStatus(attempt.state)).toBe("score_only");
      const failed = run(attempt.state, timer("connect"));
      waits.push(of(failed.effects, "startTimer").find((effect) => effect.id === "fresh")?.ms ?? 0);
      published.push(...of(attempt.effects, "publish").map((effect) => effect.payload.status), ...of(failed.effects, "publish").map((effect) => effect.payload.status));
      state = failed.state;
    }
    expect(waits).toEqual([2000, 4000, 8000, 15000, 15000]);
    expect(TIMING.freshBackoffMs[TIMING.freshBackoffMs.length - 1]).toBe(15000);
    // Nothing was published in between: the status never flickered.
    expect(published).toEqual([]);
  });

  it("returns to live when a background attempt works", () => {
    const { state } = unanswered();
    const retry = run(state, settle);
    const live = run(retry.state, { type: "ANSWER", connId: 2, sdp: "answer" }, { type: "ICE", connId: 2, state: "connected" });
    expect(of(live.effects, "publish").map((effect) => effect.payload.status)).toEqual(["live"]);
    expect(live.state.scoreOnly).toBe(false);
    expect(live.state.freshFailures).toBe(0);
    expect(micView(live.state).kind).toBe("live");
  });

  it("publishes mute and unmute, and shows them", () => {
    const { state } = unanswered();
    const muted = run(state, { type: "SET_MUTED", muted: true });
    expect(of(muted.effects, "publish").map((effect) => effect.payload)).toMatchObject([{ status: "score_only", muted: true }]);
    expect(of(muted.effects, "setTrackEnabled")).toEqual([{ type: "setTrackEnabled", enabled: false }]);
    expect(micView(muted.state).kind).toBe("score-only-muted");
    expect(micHeadline("score-only-muted", false)).toBe("MUTED");
    expect(micHeadline("score-only-muted", true)).toBe("HOLD");
    expect(micCaption("score-only-muted", false)).toMatch(/nothing is heard or scored/);
    const back = run(muted.state, { type: "SET_MUTED", muted: false });
    expect(micView(back.state).kind).toBe("score-only");
  });

  it("tries again at once when the singer asks", () => {
    let { state } = unanswered();
    state = run(state, settle, timer("connect")).state; // second attempt failed: now waiting 2 s
    expect(state.phase).toBe("backoff");
    const asked = run(state, { type: "USER_RESUME" });
    expect(asked.state.phase).toBe("settling");
    expect(micStatus(asked.state)).toBe("score_only");
    expect(of(run(asked.state, settle).effects, "openPc")).toEqual([{ type: "openPc", connId: 3 }]);
  });

  it("starts the whole ladder again for a new host page or a new hub connection", () => {
    const { state } = unanswered();
    const newHost = run(state, { type: "ROOM", hostConnected: true, hostEpoch: 2 });
    expect(newHost.state.scoreOnly).toBe(false);
    expect(of(newHost.effects, "publish").map((effect) => effect.payload.status)).toEqual(["connecting"]);
    const reconnected = run(state, { type: "HUB_CLOSED" }, HUB_OPEN);
    expect(reconnected.state.scoreOnly).toBe(false);
    expect(of(reconnected.effects, "publish").map((effect) => effect.payload.status)).toEqual(["connecting"]);
  });

  it("shows a capture the phone paused or ended, as when live", () => {
    const { state } = unanswered();
    const paused = run(state, { type: "TRACK_MUTED" });
    expect(micView(paused.state).kind).toBe("interrupted");
    expect(micStatePayload(paused.state)).toMatchObject({ status: "score_only", muted: true });
    const ended = run(state, { type: "TRACK_ENDED" });
    expect(micView(ended.state).kind).toBe("needs-resume");
    expect(micStatePayload(ended.state)).toMatchObject({ status: "score_only", muted: true });
  });

  it("ends with the microphone: off, room full, capture failure", () => {
    const { state } = unanswered();
    const off = run(state, { type: "USER_DISABLE" });
    expect(off.state.scoreOnly).toBe(false);
    expect(of(off.effects, "publish").map((effect) => effect.payload.status)).toEqual(["off"]);
    const full = run(state, { type: "HUB_ERROR", code: "ROOM_FULL", replyTo: "mic.state" });
    expect(full.state.scoreOnly).toBe(false);
    expect(micView(full.state).kind).toBe("room-full");
    // Turning it on again starts as "connecting", not as score-only.
    const again = run(off.state, { type: "USER_ENABLE" }, CAPTURE_OK);
    expect(micStatus(again.state)).toBe("connecting");
  });
});

describe("when pitch frames are wanted", () => {
  const live = connected();

  it("wants them while live, unmuted and a song is playing", () => {
    expect(framesWanted(live, PLAYING)).toBe(true);
  });

  it("does not need the audio connection: connecting and score-only count too", () => {
    expect(framesWanted(offering(), PLAYING)).toBe(true);
    expect(framesWanted(unanswered().state, PLAYING)).toBe(true);
  });

  it("wants none while no song is playing", () => {
    expect(framesWanted(live, null)).toBe(false);
    expect(framesWanted(live, { ...PLAYING, status: "paused" })).toBe(false);
    expect(framesWanted(live, { ...PLAYING, status: "ended" })).toBe(false);
    expect(framesWanted(live, { ...PLAYING, status: "loading" })).toBe(false);
    expect(framesWanted(live, { ...PLAYING, status: "idle", trackId: null })).toBe(false);
  });

  it("wants none while muted, in hold-to-sing unless held, or paused by the phone", () => {
    expect(framesWanted(run(live, { type: "SET_MUTED", muted: true }).state, PLAYING)).toBe(false);
    const hold = run(live, { type: "SET_HOLD_TO_TALK", on: true }).state;
    expect(framesWanted(hold, PLAYING)).toBe(false);
    expect(framesWanted(run(hold, { type: "TALK", held: true }).state, PLAYING)).toBe(true);
    expect(framesWanted(run(live, { type: "TRACK_MUTED" }).state, PLAYING)).toBe(false);
    expect(framesWanted(run(live, { type: "TRACK_ENDED" }).state, PLAYING)).toBe(false);
  });

  it("wants none with the microphone off, without a host, or without the hub", () => {
    expect(framesWanted(initialMicState(), PLAYING)).toBe(false);
    expect(framesWanted(run(live, { type: "USER_DISABLE" }).state, PLAYING)).toBe(false);
    expect(framesWanted(run(live, { type: "ROOM", hostConnected: false, hostEpoch: 1 }).state, PLAYING)).toBe(false);
    expect(framesWanted(run(live, { type: "HUB_CLOSED" }).state, PLAYING)).toBe(false);
    expect(framesWanted(run(live, { type: "HUB_ERROR", code: "ROOM_FULL", replyTo: "mic.state" }).state, PLAYING)).toBe(false);
  });
});

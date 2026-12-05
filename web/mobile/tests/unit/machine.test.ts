import { describe, expect, it } from "vitest";
import {
  MAX_ICE_RESTARTS,
  TIMING,
  initialMicState,
  micStatePayload,
  reduce,
  type MicEffect,
  type MicEvent,
  type MicMachineState,
} from "../../src/mic/machine";
import { micView } from "../../src/mic/view";

const CONSTRAINTS = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1, sampleRate: 48000 };

/** Feed events one after another; collect every effect. */
function run(state: MicMachineState, ...events: MicEvent[]): { state: MicMachineState; effects: MicEffect[] } {
  const effects: MicEffect[] = [];
  for (const event of events) {
    const result = reduce(state, event);
    state = result.state;
    effects.push(...result.effects);
  }
  return { state, effects };
}

function types(effects: MicEffect[]): string[] {
  return effects.map((effect) => effect.type);
}

function of<T extends MicEffect["type"]>(effects: MicEffect[], type: T): Array<Extract<MicEffect, { type: T }>> {
  return effects.filter((effect): effect is Extract<MicEffect, { type: T }> => effect.type === type);
}

const HUB_OPEN: MicEvent = { type: "HUB_OPEN", hostConnected: true, hostEpoch: 1, connIdFloor: 0 };
const CAPTURE_OK: MicEvent = { type: "CAPTURE_OK", constraints: CONSTRAINTS, systemMuted: false };
const settle: MicEvent = { type: "TIMER", id: "settle" };

/** Hub open with a host, microphone on, offer for connId 1 sent. */
function offering(): MicMachineState {
  return run(initialMicState(), HUB_OPEN, { type: "USER_ENABLE" }, CAPTURE_OK, settle).state;
}

/** As above, answered and connected. */
function connected(): MicMachineState {
  return run(offering(), { type: "ANSWER", connId: 1, sdp: "answer" }, { type: "ICE", connId: 1, state: "connected" }).state;
}

describe("turning the microphone on", () => {
  it("asks for the microphone first and creates no peer connection until it has one", () => {
    const { state, effects } = run(initialMicState(), HUB_OPEN, { type: "USER_ENABLE" });
    expect(types(effects)).toEqual(["acquire"]);
    expect(state.capture.kind).toBe("requesting");
    expect(state.hasPc).toBe(false);
    // No slot is claimed while the permission prompt is showing.
    expect(micStatePayload(state).status).toBe("off");
  });

  it("publishes connecting, then offers with connId 1 once the capture is ready", () => {
    const start = run(initialMicState(), HUB_OPEN, { type: "USER_ENABLE" }).state;
    const captured = run(start, CAPTURE_OK);
    expect(of(captured.effects, "publish").map((e) => e.payload)).toEqual([
      { status: "connecting", muted: false, constraints: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } },
    ]);
    expect(of(captured.effects, "setTrackEnabled")).toEqual([{ type: "setTrackEnabled", enabled: true }]);
    expect(of(captured.effects, "openPc")).toEqual([]);
    expect(of(captured.effects, "startTimer")).toEqual([{ type: "startTimer", id: "settle", ms: TIMING.settleMs }]);

    const opened = run(captured.state, settle);
    expect(of(opened.effects, "openPc")).toEqual([{ type: "openPc", connId: 1 }]);
    expect(opened.state.phase).toBe("offering");
    expect(opened.state.connId).toBe(1);
  });

  it("goes live when ICE connects and says so", () => {
    const { state, effects } = run(offering(), { type: "ANSWER", connId: 1, sdp: "answer" }, { type: "ICE", connId: 1, state: "checking" }, { type: "ICE", connId: 1, state: "connected" });
    expect(of(effects, "applyAnswer")).toEqual([{ type: "applyAnswer", connId: 1, sdp: "answer" }]);
    expect(state.phase).toBe("connected");
    expect(of(effects, "publish").map((e) => e.payload.status)).toEqual(["live"]);
    expect(micView(state).kind).toBe("live");
  });

  it("does nothing new when enable is tapped twice", () => {
    const once = run(initialMicState(), HUB_OPEN, { type: "USER_ENABLE" }).state;
    expect(run(once, { type: "USER_ENABLE" }).effects).toEqual([]);
  });

  it("reports a refused permission and stays off", () => {
    const { state, effects } = run(initialMicState(), HUB_OPEN, { type: "USER_ENABLE" }, { type: "CAPTURE_FAILED", error: "denied" });
    expect(state.wanted).toBe(false);
    expect(state.capture).toEqual({ kind: "error", error: "denied" });
    expect(of(effects, "publish")).toEqual([]);
    expect(micView(state)).toMatchObject({ kind: "error", error: "denied" });
  });

  it("waits for the karaoke screen when no host is connected", () => {
    const noHost: MicEvent = { type: "HUB_OPEN", hostConnected: false, hostEpoch: 0, connIdFloor: 0 };
    const waiting = run(initialMicState(), noHost, { type: "USER_ENABLE" }, CAPTURE_OK);
    expect(waiting.state.phase).toBe("idle");
    expect(of(waiting.effects, "openPc")).toEqual([]);
    expect(micView(waiting.state).kind).toBe("waiting-host");
    // The slot is held while waiting.
    expect(of(waiting.effects, "publish").map((e) => e.payload.status)).toEqual(["connecting"]);

    const arrived = run(waiting.state, { type: "ROOM", hostConnected: true, hostEpoch: 1 }, settle);
    expect(of(arrived.effects, "openPc")).toEqual([{ type: "openPc", connId: 1 }]);
  });

  it("continues the connId sequence stored on the device", () => {
    const { effects } = run(initialMicState(), { type: "HUB_OPEN", hostConnected: true, hostEpoch: 1, connIdFloor: 7 }, { type: "USER_ENABLE" }, CAPTURE_OK, settle);
    expect(of(effects, "openPc")).toEqual([{ type: "openPc", connId: 8 }]);
  });
});

describe("stale and foreign rtc messages", () => {
  it("ignores answers, candidates and hangups for another connId", () => {
    const state = offering();
    for (const connId of [0, 2, 99]) {
      expect(run(state, { type: "ANSWER", connId, sdp: "x" }).effects).toEqual([]);
      expect(run(state, { type: "REMOTE_ICE", connId, candidate: null }).effects).toEqual([]);
      expect(run(state, { type: "HANGUP", connId, reason: "x", fromServer: false }).effects).toEqual([]);
      expect(run(state, { type: "ICE", connId, state: "failed" }).effects).toEqual([]);
    }
  });

  it("passes on candidates for the current connId, including the end marker", () => {
    const candidate = { candidate: "candidate:1 1 udp 1 192.168.1.2 5000 typ host", sdpMid: "0", sdpMLineIndex: 0, usernameFragment: "ab" };
    const { effects } = run(offering(), { type: "REMOTE_ICE", connId: 1, candidate }, { type: "REMOTE_ICE", connId: 1, candidate: null });
    expect(of(effects, "addRemoteIce").map((e) => e.candidate)).toEqual([candidate, null]);
  });

  it("ignores everything rtc when there is no peer connection", () => {
    const state = run(initialMicState(), HUB_OPEN).state;
    expect(run(state, { type: "ANSWER", connId: 0, sdp: "x" }).effects).toEqual([]);
    expect(run(state, { type: "ICE", connId: 0, state: "connected" }).state.phase).toBe("idle");
  });
});

describe("recovery (contracts README section 5)", () => {
  it("pins the timings: 3 s grace, three restarts 1 s / 2 s / 4 s apart", () => {
    expect(TIMING.disconnectGraceMs).toBe(3000);
    expect(TIMING.restartWaitMs).toEqual([1000, 2000, 4000]);
    expect(MAX_ICE_RESTARTS).toBe(3);
  });

  it("waits 3 s on disconnected, and forgets about it if the connection comes back", () => {
    const dropped = run(connected(), { type: "ICE", connId: 1, state: "disconnected" });
    expect(of(dropped.effects, "startTimer")).toEqual([{ type: "startTimer", id: "grace", ms: 3000 }]);
    expect(of(dropped.effects, "restartIce")).toEqual([]);
    // Still shown as live during the grace period: no flapping.
    expect(of(dropped.effects, "publish")).toEqual([]);

    const back = run(dropped.state, { type: "ICE", connId: 1, state: "connected" });
    expect(of(back.effects, "cancelTimer")).toEqual([{ type: "cancelTimer", id: "grace" }]);
    expect(run(back.state, { type: "TIMER", id: "grace" }).effects).toEqual([]);
  });

  it("re-offers with iceRestart on the same connId after the grace period", () => {
    const dropped = run(connected(), { type: "ICE", connId: 1, state: "disconnected" }).state;
    const { state, effects } = run(dropped, { type: "TIMER", id: "grace" });
    expect(of(effects, "restartIce")).toEqual([{ type: "restartIce", connId: 1 }]);
    expect(of(effects, "startTimer")).toEqual([{ type: "startTimer", id: "restart", ms: 1000 }]);
    expect(state.phase).toBe("recovering");
    expect(of(effects, "publish").map((e) => e.payload.status)).toEqual(["connecting"]);
    expect(micView(state).kind).toBe("reconnecting");
  });

  it("starts recovery at once on failed, without the grace period", () => {
    const { effects } = run(connected(), { type: "ICE", connId: 1, state: "failed" });
    expect(of(effects, "restartIce")).toEqual([{ type: "restartIce", connId: 1 }]);
  });

  it("tries three restarts 1 s / 2 s / 4 s apart, then hangs up and starts over with connId + 1", () => {
    let state = run(connected(), { type: "ICE", connId: 1, state: "failed" }).state;
    const waits: number[] = [1000];
    for (let i = 0; i < 2; i++) {
      const step = run(state, { type: "TIMER", id: "restart" });
      expect(of(step.effects, "restartIce")).toEqual([{ type: "restartIce", connId: 1 }]);
      waits.push(of(step.effects, "startTimer")[0].ms);
      state = step.state;
    }
    expect(waits).toEqual([1000, 2000, 4000]);
    expect(state.restarts).toBe(3);

    const gaveUp = run(state, { type: "TIMER", id: "restart" });
    expect(of(gaveUp.effects, "restartIce")).toEqual([]);
    expect(of(gaveUp.effects, "sendHangup")).toEqual([{ type: "sendHangup", connId: 1, reason: "ice_failed" }]);
    expect(types(gaveUp.effects)).toContain("closePc");
    // "Starts over" straight away: the first fresh attempt is not delayed.
    expect(gaveUp.state.phase).toBe("settling");

    const fresh = run(gaveUp.state, settle);
    expect(of(fresh.effects, "openPc")).toEqual([{ type: "openPc", connId: 2 }]);
  });

  it("ends recovery as soon as a restart works", () => {
    const recovering = run(connected(), { type: "ICE", connId: 1, state: "failed" }, { type: "TIMER", id: "restart" }).state;
    expect(recovering.restarts).toBe(2);
    const { state, effects } = run(recovering, { type: "ANSWER", connId: 1, sdp: "restart-answer" }, { type: "ICE", connId: 1, state: "connected" });
    expect(state.phase).toBe("connected");
    expect(state.restarts).toBe(0);
    expect(of(effects, "cancelTimer")).toEqual([{ type: "cancelTimer", id: "restart" }]);
    expect(of(effects, "publish").map((e) => e.payload.status)).toEqual(["live"]);
    expect(run(state, { type: "TIMER", id: "restart" }).effects).toEqual([]);
  });

  it("does not stack a second ladder when failed arrives during recovery", () => {
    const recovering = run(connected(), { type: "ICE", connId: 1, state: "failed" }).state;
    expect(run(recovering, { type: "ICE", connId: 1, state: "failed" }).effects).toEqual([]);
    expect(run(recovering, { type: "ICE", connId: 1, state: "disconnected" }).effects).toEqual([]);
  });

  it("slows down when fresh connections keep failing", () => {
    // Ladder used up once: immediate fresh attempt (covered above). Now that attempt gets no answer.
    let state = run(connected(), { type: "ICE", connId: 1, state: "failed" }, { type: "TIMER", id: "restart" }, { type: "TIMER", id: "restart" }, { type: "TIMER", id: "restart" }, settle).state;
    expect(state.connId).toBe(2);
    const delays: number[] = [];
    for (let i = 0; i < 5; i++) {
      const timedOut = run(state, { type: "TIMER", id: "connect" });
      expect(of(timedOut.effects, "sendHangup")).toEqual([{ type: "sendHangup", connId: state.connId, reason: "timeout" }]);
      expect(timedOut.state.phase).toBe("backoff");
      delays.push(of(timedOut.effects, "startTimer").find((e) => e.id === "fresh")!.ms);
      state = run(timedOut.state, { type: "TIMER", id: "fresh" }, settle).state;
      expect(state.phase).toBe("offering");
    }
    expect(delays).toEqual([2000, 4000, 8000, 15000, 15000]);
    expect(state.connId).toBe(7);
  });

  it("uses ICE restarts when the host answered but no route was found in time", () => {
    const answered = run(offering(), { type: "ANSWER", connId: 1, sdp: "answer" }, { type: "ICE", connId: 1, state: "checking" }).state;
    const { state, effects } = run(answered, { type: "TIMER", id: "connect" });
    expect(of(effects, "restartIce")).toEqual([{ type: "restartIce", connId: 1 }]);
    expect(state.phase).toBe("recovering");
  });

  it("starts over when the offer itself could not be made", () => {
    const { state, effects } = run(offering(), { type: "NEGOTIATION_FAILED", connId: 1 });
    expect(types(effects)).toContain("closePc");
    expect(state.phase).toBe("settling");
    expect(state.freshFailures).toBe(1);
  });
});

describe("the host changing or hanging up", () => {
  it("re-offers with a new connId when hostEpoch changes", () => {
    const changed = run(connected(), { type: "ROOM", hostConnected: true, hostEpoch: 2 });
    expect(types(changed.effects)).toContain("closePc");
    // The new host page and the hub know nothing of us: say it again.
    expect(of(changed.effects, "publish").map((e) => e.payload.status)).toEqual(["connecting"]);
    const fresh = run(changed.state, settle);
    expect(of(fresh.effects, "openPc")).toEqual([{ type: "openPc", connId: 2 }]);
  });

  it("makes one offer, not two, when a host is replaced (hangup, then the new room state)", () => {
    const { state, effects } = run(
      connected(),
      { type: "HANGUP", connId: null, reason: "host_left", fromServer: true },
      { type: "ROOM", hostConnected: true, hostEpoch: 2 },
      settle,
    );
    expect(of(effects, "openPc")).toEqual([{ type: "openPc", connId: 2 }]);
    expect(state.connId).toBe(2);
    expect(run(state, settle).effects).toEqual([]);
  });

  it("waits while the host is gone and offers when it returns (host page reload)", () => {
    const gone = run(connected(), { type: "HANGUP", connId: null, reason: "host_left", fromServer: true }, { type: "ROOM", hostConnected: false, hostEpoch: 1 });
    expect(gone.state.phase).toBe("idle");
    expect(of(gone.effects, "openPc")).toEqual([]);
    expect(micView(gone.state).kind).toBe("waiting-host");
    // The hub forgot our status when the host left; it was published again.
    expect(of(gone.effects, "publish").map((e) => e.payload.status)).toEqual(["connecting"]);
    expect(run(gone.state, settle).effects).toEqual([]);

    const back = run(gone.state, { type: "ROOM", hostConnected: true, hostEpoch: 2 }, settle);
    expect(of(back.effects, "openPc")).toEqual([{ type: "openPc", connId: 2 }]);
  });

  it("re-offers when the host hangs up the current connection", () => {
    for (const connId of [1, null]) {
      const { effects } = run(connected(), { type: "HANGUP", connId, reason: "bye", fromServer: false }, settle);
      expect(types(effects)).toContain("closePc");
      expect(of(effects, "openPc")).toEqual([{ type: "openPc", connId: 2 }]);
      // We do not echo a hangup back.
      expect(of(effects, "sendHangup")).toEqual([]);
    }
  });

  it("backs off when the host hangs up before the connection ever worked", () => {
    const first = run(offering(), { type: "HANGUP", connId: 1, reason: "busy", fromServer: false });
    expect(first.state.phase).toBe("settling"); // first refusal: try again at once
    const second = run(first.state, settle, { type: "HANGUP", connId: 2, reason: "busy", fromServer: false });
    expect(second.state.phase).toBe("backoff");
    expect(of(second.effects, "startTimer").find((e) => e.id === "fresh")?.ms).toBe(2000);
  });

  it("treats NO_HOST on an offer as the host being gone", () => {
    const { state, effects } = run(offering(), { type: "HUB_ERROR", code: "NO_HOST", replyTo: "rtc.offer" });
    expect(types(effects)).toContain("closePc");
    expect(state.hostConnected).toBe(false);
    expect(state.phase).toBe("idle");
    // Errors for other messages do not touch the connection.
    expect(run(connected(), { type: "HUB_ERROR", code: "NO_HOST", replyTo: "playback.command" }).effects).toEqual([]);
  });

  it("does nothing on a hangup while the microphone is off", () => {
    const state = run(initialMicState(), HUB_OPEN).state;
    expect(run(state, { type: "HANGUP", connId: null, reason: "host_left", fromServer: true }).effects).toEqual([]);
  });
});

describe("the hub connection dropping", () => {
  it("leaves a working connection alone while the hub is away, then starts fresh", () => {
    const down = run(connected(), { type: "HUB_CLOSED" });
    expect(types(down.effects)).not.toContain("closePc");
    expect(down.state.phase).toBe("connected");
    expect(micView(down.state).kind).toBe("live");

    const up = run(down.state, { type: "HUB_OPEN", hostConnected: true, hostEpoch: 1, connIdFloor: 1 });
    expect(types(up.effects)).toContain("closePc");
    expect(of(up.effects, "publish").map((e) => e.payload.status)).toEqual(["connecting"]);
    const fresh = run(up.state, settle);
    expect(of(fresh.effects, "openPc")).toEqual([{ type: "openPc", connId: 2 }]);
  });

  it("drops a half-made connection and cannot signal while the hub is away", () => {
    const down = run(offering(), { type: "HUB_CLOSED" });
    expect(types(down.effects)).toContain("closePc");
    expect(down.state.phase).toBe("idle");
    expect(of(down.effects, "publish")).toEqual([]);
    expect(of(down.effects, "sendHangup")).toEqual([]);
    expect(micView(down.state).kind).toBe("offline");
  });

  it("does not try ICE restarts it could not send", () => {
    const down = run(connected(), { type: "HUB_CLOSED" }, { type: "ICE", connId: 1, state: "failed" });
    expect(of(down.effects, "restartIce")).toEqual([]);
    expect(down.state.phase).toBe("recovering");
    const up = run(down.state, HUB_OPEN, settle);
    expect(of(up.effects, "openPc")).toEqual([{ type: "openPc", connId: 2 }]);
  });

  it("publishes nothing on reconnect when the microphone is off", () => {
    expect(run(initialMicState(), HUB_OPEN, { type: "HUB_CLOSED" }, HUB_OPEN).effects).toEqual([]);
  });
});

describe("room full", () => {
  it("turns the microphone off, releases the capture and tells the hub", () => {
    const pending = run(initialMicState(), HUB_OPEN, { type: "USER_ENABLE" }, CAPTURE_OK).state;
    const { state, effects } = run(pending, { type: "HUB_ERROR", code: "ROOM_FULL", replyTo: "mic.state" });
    expect(state.blocked).toBe("room_full");
    expect(state.wanted).toBe(false);
    expect(types(effects)).toContain("releaseCapture");
    expect(of(effects, "publish").map((e) => e.payload)).toEqual([{ status: "off", muted: false, constraints: null }]);
    expect(of(effects, "cancelTimer")).toContainEqual({ type: "cancelTimer", id: "settle" });
    expect(micView(state).kind).toBe("room-full");
    // The second error (for the offer) changes nothing more.
    expect(run(state, { type: "HUB_ERROR", code: "ROOM_FULL", replyTo: "rtc.offer" }).effects).toEqual([]);
    expect(run(state, settle).effects).toEqual([]);
  });

  it("lets the singer try again", () => {
    const full = run(initialMicState(), HUB_OPEN, { type: "USER_ENABLE" }, CAPTURE_OK, { type: "HUB_ERROR", code: "ROOM_FULL", replyTo: "mic.state" }).state;
    const { state, effects } = run(full, { type: "USER_ENABLE" });
    expect(state.blocked).toBeNull();
    expect(types(effects)).toEqual(["acquire"]);
  });
});

describe("mute and hold-to-talk", () => {
  it("mutes with track.enabled and publishes it", () => {
    const muted = run(connected(), { type: "SET_MUTED", muted: true });
    expect(of(muted.effects, "setTrackEnabled")).toEqual([{ type: "setTrackEnabled", enabled: false }]);
    expect(of(muted.effects, "publish").map((e) => [e.payload.status, e.payload.muted])).toEqual([["live", true]]);
    expect(micView(muted.state).kind).toBe("muted");

    const unmuted = run(muted.state, { type: "SET_MUTED", muted: false });
    expect(of(unmuted.effects, "setTrackEnabled")).toEqual([{ type: "setTrackEnabled", enabled: true }]);
    expect(of(unmuted.effects, "publish").map((e) => e.payload.muted)).toEqual([false]);
  });

  it("is silent in hold-to-talk mode except while held", () => {
    const mode = run(connected(), { type: "SET_HOLD_TO_TALK", on: true });
    expect(of(mode.effects, "setTrackEnabled")).toEqual([{ type: "setTrackEnabled", enabled: false }]);
    expect(of(mode.effects, "publish").map((e) => e.payload.muted)).toEqual([true]);

    const held = run(mode.state, { type: "TALK", held: true });
    expect(of(held.effects, "setTrackEnabled")).toEqual([{ type: "setTrackEnabled", enabled: true }]);
    expect(micView(held.state).kind).toBe("live");

    const released = run(held.state, { type: "TALK", held: false });
    expect(of(released.effects, "setTrackEnabled")).toEqual([{ type: "setTrackEnabled", enabled: false }]);
    expect(of(released.effects, "publish").map((e) => e.payload.muted)).toEqual([true]);
  });

  it("stays muted when hold-to-talk is switched off while the microphone is on", () => {
    const state = run(connected(), { type: "SET_HOLD_TO_TALK", on: true }, { type: "SET_HOLD_TO_TALK", on: false }).state;
    expect(state.userMuted).toBe(true);
    expect(micView(state).kind).toBe("muted");
  });

  it("starts a hold-to-talk microphone disabled from the first moment", () => {
    const { effects } = run(initialMicState(), HUB_OPEN, { type: "SET_HOLD_TO_TALK", on: true }, { type: "USER_ENABLE" }, CAPTURE_OK);
    expect(of(effects, "setTrackEnabled")).toEqual([{ type: "setTrackEnabled", enabled: false }]);
  });

  it("ignores TALK outside hold-to-talk mode", () => {
    expect(run(connected(), { type: "TALK", held: true }).effects).toEqual([]);
  });
});

describe("the phone interrupting the capture", () => {
  it("reports a system mute and its end", () => {
    const muted = run(connected(), { type: "TRACK_MUTED" });
    expect(of(muted.effects, "publish").map((e) => e.payload.muted)).toEqual([true]);
    expect(micView(muted.state).kind).toBe("interrupted");
    const back = run(muted.state, { type: "TRACK_UNMUTED" });
    expect(of(back.effects, "publish").map((e) => e.payload.muted)).toEqual([false]);
    expect(micView(back.state).kind).toBe("live");
  });

  it("asks for a tap when the track ends, and swaps the new track into the same connection", () => {
    const ended = run(connected(), { type: "TRACK_ENDED" });
    expect(types(ended.effects)).toContain("releaseCapture");
    expect(types(ended.effects)).not.toContain("closePc");
    expect(micView(ended.state).kind).toBe("needs-resume");
    expect(of(ended.effects, "publish").map((e) => [e.payload.status, e.payload.muted])).toEqual([["connecting", true]]);

    const resumed = run(ended.state, { type: "USER_RESUME" });
    // The old capture is released before a new one is requested: never two at once.
    expect(types(resumed.effects)).toEqual(["releaseCapture", "acquire"]);

    const again = run(resumed.state, CAPTURE_OK);
    expect(types(again.effects)).toContain("replaceTrack");
    expect(of(again.effects, "openPc")).toEqual([]);
    expect(again.state.connId).toBe(1);
    expect(of(again.effects, "publish").map((e) => [e.payload.status, e.payload.muted])).toEqual([["live", false]]);
  });

  it("re-acquires a muted capture on tap", () => {
    const muted = run(connected(), { type: "TRACK_MUTED" }).state;
    const { effects } = run(muted, { type: "USER_RESUME" });
    expect(types(effects)).toEqual(["releaseCapture", "acquire", "publish"]);
    // No capture for a moment: not live, and the slot is kept.
    expect(of(effects, "publish")[0].payload).toEqual({ status: "connecting", muted: true, constraints: null });
  });

  it("gives up cleanly when the capture cannot be restarted", () => {
    const resumed = run(connected(), { type: "TRACK_ENDED" }, { type: "USER_RESUME" }).state;
    const { state, effects } = run(resumed, { type: "CAPTURE_FAILED", error: "busy" });
    expect(of(effects, "sendHangup")).toEqual([{ type: "sendHangup", connId: 1, reason: "capture_failed" }]);
    expect(types(effects)).toContain("closePc");
    expect(of(effects, "publish").map((e) => e.payload.status)).toEqual(["off"]);
    expect(micView(state)).toMatchObject({ kind: "error", error: "busy" });
  });

  it("does not resume anything when there is nothing wrong", () => {
    expect(run(connected(), { type: "USER_RESUME" }).effects).toEqual([]);
  });
});

describe("turning the microphone off", () => {
  it("hangs up, closes, releases and publishes off", () => {
    const { state, effects } = run(connected(), { type: "USER_DISABLE" });
    expect(of(effects, "sendHangup")).toEqual([{ type: "sendHangup", connId: 1, reason: "mic_off" }]);
    expect(types(effects)).toEqual(expect.arrayContaining(["closePc", "releaseCapture"]));
    expect(of(effects, "publish").map((e) => e.payload)).toEqual([{ status: "off", muted: false, constraints: null }]);
    expect(state.capture.kind).toBe("none");
    expect(state.timers).toEqual({});
    expect(micView(state).kind).toBe("off");
  });

  it("uses the next connId when turned on again", () => {
    const off = run(connected(), { type: "USER_DISABLE" }).state;
    const { effects } = run(off, { type: "USER_ENABLE" }, CAPTURE_OK, settle);
    expect(of(effects, "openPc")).toEqual([{ type: "openPc", connId: 2 }]);
  });

  it("cancels a pending permission prompt", () => {
    const pending = run(initialMicState(), HUB_OPEN, { type: "USER_ENABLE" }).state;
    const { state, effects } = run(pending, { type: "USER_DISABLE" });
    expect(types(effects)).toEqual(["releaseCapture"]);
    // A late answer to the prompt is ignored.
    expect(run(state, CAPTURE_OK).effects).toEqual([]);
  });
});

describe("timers", () => {
  it("ignores a timer that was cancelled or never started", () => {
    expect(run(connected(), { type: "TIMER", id: "restart" }).effects).toEqual([]);
    expect(run(connected(), { type: "TIMER", id: "connect" }).effects).toEqual([]);
    expect(run(initialMicState(), settle).effects).toEqual([]);
  });

  it("stops the connect timer once connected", () => {
    const { effects } = run(offering(), { type: "ICE", connId: 1, state: "connected" });
    expect(of(effects, "cancelTimer")).toEqual([{ type: "cancelTimer", id: "connect" }]);
  });
});

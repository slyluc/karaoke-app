/** Lyrics on the phone (what is shown when, and when the track is fetched) and the score state. */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { PlaybackState, ScoreFinal, ScoreUpdate, Track, WsPayloads } from "@contracts";
import { NowPlaying } from "../../src/hub/nowPlaying";
import { NO_SCORES, Scores, applyFinal, applyPlayback, applyUpdate, formatPoints, lineWord, ordinal } from "../../src/hub/scores";
import { BREAK_SEC, lyricKey, lyricView } from "../../src/lib/lyricView";
import { createStore } from "../../src/lib/store";

const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../contracts/fixtures");
const DEMO: Track = JSON.parse(readFileSync(path.join(fixtures, "tracks/trk_demo00000001/track.json"), "utf8"));
const LINES = DEMO.lyrics.lines;
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function playing(overrides: Partial<PlaybackState> = {}): PlaybackState {
  return { trackId: DEMO.id, status: "playing", positionSec: 0, atServerMs: 0, rate: 1, lyricsRevision: 0, ...overrides };
}

describe("lyricView", () => {
  it("shows the first line ready before the song gets to it, with a countdown", () => {
    const view = lyricView(LINES, 1.2); // line 1 starts at 4.0
    expect(view).toMatchObject({ phase: "waiting", lineIndex: 0, nextIndex: 1, wordIndex: -1, wordsDone: 0, countdown: 3 });
    expect(lyricView(LINES, -3).phase).toBe("break"); // a long intro (or a large offset)
  });

  it("follows the words of the line being sung", () => {
    const line = LINES[1]; // "Every word should light on time"
    const third = line.words[2];
    const view = lyricView(LINES, (third.start + third.end) / 2);
    expect(view).toMatchObject({ phase: "singing", lineIndex: 1, nextIndex: 2, wordsDone: 2, wordIndex: 2, countdown: 0 });
    expect(view.wordProgress).toBeCloseTo(0.5, 5);
    // Between two words: nothing is active, the sung ones stay lit.
    const gap = lyricView(LINES, (line.words[0].end + line.words[1].start) / 2);
    if (line.words[0].end < line.words[1].start) expect(gap).toMatchObject({ wordIndex: -1, wordsDone: 1 });
  });

  it("brings the next line up as soon as a line ends", () => {
    const view = lyricView(LINES, LINES[0].end + 0.2); // line 2 starts at 7.0
    expect(view).toMatchObject({ phase: "waiting", lineIndex: 1, nextIndex: 2, countdown: 1 });
  });

  it("calls a long gap a break and counts it down", () => {
    const view = lyricView(LINES, 16); // instrumental break until 22.0
    expect(view).toMatchObject({ phase: "break", lineIndex: 4, nextIndex: 5, countdown: 6 });
    // The countdown keeps going to the end of the break, rather than stopping at BREAK_SEC.
    expect(lyricView(LINES, 22 - BREAK_SEC + 0.1)).toMatchObject({ phase: "break", countdown: BREAK_SEC });
    expect(lyricView(LINES, 21.2)).toMatchObject({ phase: "break", lineIndex: 4, countdown: 1 });
  });

  it("is done after the last line, and has nothing underneath the last line", () => {
    const last = LINES.length - 1;
    expect(lyricView(LINES, LINES[last].start + 0.1)).toMatchObject({ phase: "singing", lineIndex: last, nextIndex: -1 });
    expect(lyricView(LINES, LINES[last].end + 1)).toMatchObject({ phase: "done", lineIndex: -1, nextIndex: -1 });
    expect(lyricView([], 3).phase).toBe("done");
  });

  it("changes its key only when something other than the progress inside a word changes", () => {
    const word = LINES[0].words[1];
    const a = lyricView(LINES, word.start + 0.01);
    const b = lyricView(LINES, word.end - 0.01);
    expect(a.wordProgress).not.toBe(b.wordProgress);
    expect(lyricKey(a)).toBe(lyricKey(b));
    expect(lyricKey(lyricView(LINES, word.end + 0.001))).not.toBe(lyricKey(b));
  });
});

function nowPlayingSetup() {
  const playback = createStore<PlaybackState | null>(null);
  const requests: Array<{ trackId: string; resolve(track: Track): void; reject(): void }> = [];
  let changed: (change: WsPayloads["tracks.changed"]) => void = () => {};
  let opened: () => void = () => {};
  const now = new NowPlaying({
    playback,
    getTrack: (trackId) => new Promise<Track>((resolve, reject) => requests.push({ trackId, resolve, reject: () => reject(new Error("offline")) })),
    onTracksChanged: (handler) => (changed = handler),
    onOpen: (handler) => (opened = handler),
  });
  const revision = (value: number, text = "Testing one two three"): Track => ({
    ...DEMO,
    lyrics: { ...DEMO.lyrics, revision: value, lines: [{ ...LINES[0], text }, ...LINES.slice(1)] },
  });
  return { now, playback, requests, revision, tracksChanged: (change: WsPayloads["tracks.changed"]) => changed(change), hubOpened: () => opened() };
}

describe("NowPlaying: fetching the track", () => {
  it("has nothing while no song is loaded", () => {
    const { now, playback, requests } = nowPlayingSetup();
    expect(now.state.get()).toEqual({ trackId: null, track: null, status: "none" });
    playback.set(playing({ trackId: null, status: "idle" }));
    expect(requests.length).toBe(0);
  });

  it("fetches the track once when a song is loaded, whatever its status", async () => {
    const { now, playback, requests, revision } = nowPlayingSetup();
    playback.set(playing({ status: "loading" }));
    expect(now.state.get()).toMatchObject({ trackId: DEMO.id, status: "loading" });
    playback.set(playing({ status: "playing", positionSec: 1 }));
    playback.set(playing({ status: "paused", positionSec: 2 }));
    expect(requests.map((request) => request.trackId)).toEqual([DEMO.id]);
    requests[0].resolve(revision(0));
    await tick();
    expect(now.state.get()).toMatchObject({ status: "ready" });
    expect(now.state.get().track?.lyrics.lines.length).toBe(7);
    // The once-a-second playback.state changes nothing.
    for (let second = 3; second < 20; second++) playback.set(playing({ positionSec: second }));
    expect(requests.length).toBe(1);
  });

  it("fetches again when the host announces a newer lyricsRevision, keeping the old lyrics meanwhile", async () => {
    const { now, playback, requests, revision } = nowPlayingSetup();
    playback.set(playing());
    requests[0].resolve(revision(0));
    await tick();
    playback.set(playing({ lyricsRevision: 1, positionSec: 5 }));
    expect(requests.length).toBe(2);
    expect(now.state.get().track?.lyrics.revision).toBe(0); // still showing something
    playback.set(playing({ lyricsRevision: 1, positionSec: 6 })); // repeated: not asked twice
    expect(requests.length).toBe(2);
    requests[1].resolve(revision(1, "Tasting one two three"));
    await tick();
    expect(now.state.get().track?.lyrics.lines[0].text).toBe("Tasting one two three");
    playback.set(playing({ lyricsRevision: 1, positionSec: 7 }));
    expect(requests.length).toBe(2);
  });

  it("does not loop when the server's answer is older than the announcement", async () => {
    const { playback, requests, revision } = nowPlayingSetup();
    playback.set(playing({ lyricsRevision: 3 }));
    requests[0].resolve(revision(2)); // the server has not caught up
    await tick();
    for (let second = 1; second < 10; second++) playback.set(playing({ lyricsRevision: 3, positionSec: second }));
    expect(requests.length).toBe(1);
    playback.set(playing({ lyricsRevision: 4 }));
    expect(requests.length).toBe(2);
  });

  it("fetches again when the server says this track was updated, and ignores other tracks", async () => {
    const { now, playback, requests, revision, tracksChanged } = nowPlayingSetup();
    playback.set(playing());
    requests[0].resolve(revision(0));
    await tick();
    tracksChanged({ reason: "updated", trackId: "trk_other0000001" });
    tracksChanged({ reason: "added", trackId: DEMO.id });
    expect(requests.length).toBe(1);
    tracksChanged({ reason: "updated", trackId: DEMO.id });
    expect(requests.length).toBe(2);
    requests[1].resolve(revision(1, "Fixed"));
    await tick();
    expect(now.state.get().track?.lyrics.revision).toBe(1);
    // The host's announcement of that same revision afterwards needs no third fetch.
    playback.set(playing({ lyricsRevision: 1 }));
    expect(requests.length).toBe(2);
  });

  it("follows a change of song and drops a late answer for the old one", async () => {
    const { now, playback, requests, revision } = nowPlayingSetup();
    playback.set(playing());
    playback.set(playing({ trackId: "trk_demo00000002" }));
    expect(requests.map((request) => request.trackId)).toEqual([DEMO.id, "trk_demo00000002"]);
    requests[0].resolve(revision(0));
    await tick();
    expect(now.state.get()).toMatchObject({ trackId: "trk_demo00000002", track: null, status: "loading" });
    requests[1].resolve({ ...DEMO, id: "trk_demo00000002", lyrics: { status: "none", source: "none", revision: 0, offsetMs: 0, lines: [] }, pitch: null });
    await tick();
    expect(now.state.get()).toMatchObject({ trackId: "trk_demo00000002", status: "ready" });
    playback.set(playing({ trackId: null, status: "idle" }));
    expect(now.state.get()).toEqual({ trackId: null, track: null, status: "none" });
  });

  it("says so when the track cannot be fetched, and tries again when the hub connection returns", async () => {
    const { now, playback, requests, revision, hubOpened } = nowPlayingSetup();
    playback.set(playing());
    requests[0].reject();
    await tick();
    expect(now.state.get()).toMatchObject({ trackId: DEMO.id, track: null, status: "error" });
    hubOpened();
    expect(requests.length).toBe(2);
    requests[1].resolve(revision(0));
    await tick();
    expect(now.state.get().status).toBe("ready");
    // A failed refetch keeps the lyrics that are already on screen.
    playback.set(playing({ lyricsRevision: 1 }));
    requests[2].reject();
    await tick();
    expect(now.state.get()).toMatchObject({ status: "ready" });
    expect(now.state.get().track?.lyrics.revision).toBe(0);
  });
});

const ME = "cli_me000001";
const update = (overrides: Partial<ScoreUpdate> = {}): ScoreUpdate => ({ trackId: DEMO.id, clientId: ME, lineId: "l1", linePct: 0.82, points: 820, total: 820, streak: 1, ...overrides });
const final = (trackId = DEMO.id): ScoreFinal => ({
  trackId,
  results: [
    { clientId: "cli_other001", name: "Mia", total: 6100, accuracyPct: 0.81, rank: 1 },
    { clientId: ME, name: "Sam", total: 5200, accuracyPct: 0.76, rank: 2 },
  ],
});

describe("scores", () => {
  it("keeps this singer's running total, last line and streak", () => {
    let state = applyUpdate(NO_SCORES, update(), ME, DEMO.id);
    state = applyUpdate(state, update({ lineId: "l2", linePct: 0.4, points: 400, total: 1220, streak: 0 }), ME, DEMO.id);
    expect(state).toEqual({ trackId: DEMO.id, mine: { total: 1220, linePct: 0.4, points: 400, streak: 0, lines: 2 }, final: null });
  });

  it("ignores other singers' lines, lines of another song, and everything before the phone has an id", () => {
    const mine = applyUpdate(NO_SCORES, update(), ME, DEMO.id);
    expect(applyUpdate(mine, update({ clientId: "cli_other001", total: 9999 }), ME, DEMO.id)).toBe(mine);
    expect(applyUpdate(mine, update({ trackId: "trk_demo00000002", total: 9999 }), ME, DEMO.id)).toBe(mine);
    expect(applyUpdate(NO_SCORES, update(), null, DEMO.id)).toBe(NO_SCORES);
  });

  it("keeps the results after the song, with this singer's own total", () => {
    const state = applyFinal(applyUpdate(NO_SCORES, update({ total: 5200 }), ME, DEMO.id), final());
    expect(state.final?.results.map((result) => result.rank)).toEqual([1, 2]);
    expect(state.mine?.total).toBe(5200);
    // The song is over on the host: the card stays.
    expect(applyPlayback(state, playing({ status: "ended" }))).toBe(state);
    expect(applyPlayback(state, playing({ trackId: null, status: "idle" }))).toBe(state);
  });

  it("shows results even to a phone that did not sing", () => {
    const state = applyFinal(NO_SCORES, final());
    expect(state).toMatchObject({ trackId: DEMO.id, mine: null });
    expect(state.final?.results.length).toBe(2);
  });

  it("starts clean for the next song, and when the same song is sung again", () => {
    const withFinal = applyFinal(applyUpdate(NO_SCORES, update(), ME, DEMO.id), final());
    expect(applyPlayback(withFinal, playing({ trackId: "trk_demo00000002", status: "loading" }))).toBe(NO_SCORES);
    expect(applyPlayback(withFinal, playing({ status: "playing" }))).toBe(NO_SCORES);
    const running = applyUpdate(NO_SCORES, update(), ME, DEMO.id);
    expect(applyPlayback(running, playing({ status: "paused" }))).toBe(running);
    expect(applyPlayback(running, playing({ trackId: null, status: "idle" }))).toBe(NO_SCORES);
    // A line arriving after the results of an earlier run starts a new count.
    expect(applyUpdate(withFinal, update({ total: 300 }), ME, DEMO.id)).toEqual({ trackId: DEMO.id, mine: { total: 300, linePct: 0.82, points: 820, streak: 1, lines: 1 }, final: null });
  });

  it("wires hub messages and playback to the store, and can dismiss the results", () => {
    const playback = createStore<PlaybackState | null>(playing());
    let onUpdate: (value: ScoreUpdate) => void = () => {};
    let onFinal: (value: ScoreFinal) => void = () => {};
    const scores = new Scores({ playback, myId: () => ME, onUpdate: (handler) => (onUpdate = handler), onFinal: (handler) => (onFinal = handler) });
    onUpdate(update());
    expect(scores.state.get().mine?.total).toBe(820);
    onFinal(final());
    expect(scores.state.get().final).not.toBeNull();
    scores.dismissFinal();
    expect(scores.state.get()).toBe(NO_SCORES);
    onUpdate(update());
    playback.set(playing({ trackId: "trk_demo00000002" }));
    expect(scores.state.get()).toBe(NO_SCORES);
  });

  it("words: ordinals, encouragement, points", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 103].map(ordinal)).toEqual(["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "103rd"]);
    expect([0.95, 0.8, 0.6, 0.3, 0].map(lineWord)).toEqual(["Perfect!", "Great!", "Nice", "Keep going", "Next one!"]);
    expect(formatPoints(18200.4)).toBe("18,200");
  });
});

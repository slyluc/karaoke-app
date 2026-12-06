/**
 * This singer's score, from the host's `score.update` (after each line) and `score.final`
 * (after the song). The phone only shows what the host publishes: when scoring is switched
 * off there, nothing arrives and nothing is shown.
 */
import type { PlaybackState, ScoreFinal, ScoreUpdate } from "@contracts";
import { createStore, type Store } from "../lib/store";

export interface MyScore {
  total: number;
  /** The last line: share of it that was on pitch (0..1) and the points it earned. */
  linePct: number;
  points: number;
  /** Good lines in a row, as the host counts them. */
  streak: number;
  /** Lines scored so far in this song. */
  lines: number;
}

export interface ScoresState {
  /** The song these scores belong to. */
  trackId: string | null;
  mine: MyScore | null;
  /** The results of the song that just ended, until the next song starts or it is dismissed. */
  final: ScoreFinal | null;
}

export const NO_SCORES: ScoresState = { trackId: null, mine: null, final: null };

/** A line result for this singer. Other singers' lines and lines of another song change nothing here. */
export function applyUpdate(state: ScoresState, update: ScoreUpdate, myId: string | null, playingTrackId: string | null): ScoresState {
  if (myId === null || update.clientId !== myId) return state;
  if (playingTrackId !== null && update.trackId !== playingTrackId) return state;
  const sameSong = state.trackId === update.trackId && state.final === null;
  return {
    trackId: update.trackId,
    mine: { total: update.total, linePct: update.linePct, points: update.points, streak: update.streak, lines: (sameSong ? (state.mine?.lines ?? 0) : 0) + 1 },
    final: sameSong ? state.final : null,
  };
}

export function applyFinal(state: ScoresState, final: ScoreFinal): ScoresState {
  return { trackId: final.trackId, mine: state.trackId === final.trackId ? state.mine : null, final };
}

/** Playback moved on: scores of another song, or of an earlier run of this one, are over. */
export function applyPlayback(state: ScoresState, playback: PlaybackState | null): ScoresState {
  if (state.trackId === null) return state;
  const trackId = playback && playback.status !== "idle" ? playback.trackId : null;
  if (trackId !== null && trackId !== state.trackId) return NO_SCORES;
  // The same song is being sung again after its results came in.
  if (state.final !== null && playback?.status === "playing") return NO_SCORES;
  // Nothing loaded any more: running scores go, the results card stays until dismissed.
  if (trackId === null && state.final === null) return NO_SCORES;
  return state;
}

/** 1 → "1st", 2 → "2nd"… */
export function ordinal(rank: number): string {
  const tens = rank % 100;
  if (tens >= 11 && tens <= 13) return `${rank}th`;
  const unit = rank % 10;
  return `${rank}${unit === 1 ? "st" : unit === 2 ? "nd" : unit === 3 ? "rd" : "th"}`;
}

/** A word of encouragement for a line, never a telling-off. */
export function lineWord(linePct: number): string {
  if (linePct >= 0.9) return "Perfect!";
  if (linePct >= 0.75) return "Great!";
  if (linePct >= 0.5) return "Nice";
  if (linePct >= 0.25) return "Keep going";
  return "Next one!";
}

export function formatPoints(points: number): string {
  return Math.round(points).toLocaleString("en-US");
}

export interface ScoresDeps {
  playback: Store<PlaybackState | null>;
  myId: () => string | null;
  onUpdate: (handler: (update: ScoreUpdate) => void) => unknown;
  onFinal: (handler: (final: ScoreFinal) => void) => unknown;
}

export class Scores {
  readonly state: Store<ScoresState> = createStore<ScoresState>(NO_SCORES);

  constructor(deps: ScoresDeps) {
    deps.onUpdate((update) => {
      const playback = deps.playback.get();
      this.state.set(applyUpdate(this.state.get(), update, deps.myId(), playback && playback.status !== "idle" ? playback.trackId : null));
    });
    deps.onFinal((final) => this.state.set(applyFinal(this.state.get(), final)));
    deps.playback.subscribe(() => this.state.set(applyPlayback(this.state.get(), deps.playback.get())));
  }

  /** Close the results card. */
  dismissFinal(): void {
    const state = this.state.get();
    if (state.final !== null) this.state.set(NO_SCORES);
  }
}

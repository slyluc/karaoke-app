/**
 * Transport maths: where in the song are we, given the audio clock.
 *
 * Pure functions on a tiny immutable record, so they can be unit-tested without Web Audio.
 * Three positions are distinguished:
 *
 * - rendered: the sample the engine is producing right now (`AudioContext.currentTime`)
 * - heard:    the sample leaving the speakers right now (rendered minus output latency)
 * - published: `{ positionSec, atServerMs }` from which anyone can extrapolate the heard
 *              position with `livePosition()` from the contracts
 */

export interface Transport {
  playing: boolean;
  /** AudioContext time at which `anchorPos` is (or will be) rendered. Meaningful while playing. */
  anchorCtx: number;
  /** Song position in seconds at the anchor; the resting position while not playing. */
  anchorPos: number;
  duration: number;
}

/** Sources are scheduled this far ahead so every stem can start on the same sample. */
export const START_LEAD_SEC = 0.06;

export function clampPosition(positionSec: number, duration: number): number {
  if (!Number.isFinite(positionSec) || positionSec < 0) return 0;
  return positionSec > duration ? duration : positionSec;
}

/** A transport at rest at `positionSec`. */
export function restAt(positionSec: number, duration: number): Transport {
  return { playing: false, anchorCtx: 0, anchorPos: clampPosition(positionSec, duration), duration };
}

/** Start playing `positionSec` at audio time `ctxNow + lead`. */
export function startAt(positionSec: number, ctxNow: number, duration: number, lead: number = START_LEAD_SEC): Transport {
  return { playing: true, anchorCtx: ctxNow + lead, anchorPos: clampPosition(positionSec, duration), duration };
}

/** The song position of the sample being rendered at `ctxNow`. */
export function renderedPosition(t: Transport, ctxNow: number): number {
  if (!t.playing) return t.anchorPos;
  return clampPosition(t.anchorPos + Math.max(0, ctxNow - t.anchorCtx), t.duration);
}

/**
 * The song position being heard at `ctxNow`: what was rendered `latencySec` ago.
 * Before the first scheduled sample reaches the speakers this stays at the start position.
 */
export function heardPosition(t: Transport, ctxNow: number, latencySec: number): number {
  return renderedPosition(t, ctxNow - Math.max(0, latencySec));
}

/** Stop where the renderer is now. Resuming from here continues with the very next sample. */
export function pauseAt(t: Transport, ctxNow: number): Transport {
  return restAt(renderedPosition(t, ctxNow), t.duration);
}

/** True once the renderer has run past the end of the song. */
export function hasEnded(t: Transport, ctxNow: number): boolean {
  return t.playing && t.anchorPos + (ctxNow - t.anchorCtx) >= t.duration;
}

export interface PublishPoint {
  positionSec: number;
  /** Integer milliseconds on the server clock. */
  atServerMs: number;
}

/**
 * The `{ positionSec, atServerMs }` pair for `playback.state`.
 *
 * While playing, listeners extrapolate linearly from this point, so it is taken from the
 * linear model of the *heard* position. Right after a start the heard position would be
 * slightly before the start position (the sound has not reached the speakers yet); when
 * that would make it negative, the point is moved forward in time to where it reaches 0,
 * which keeps `positionSec >= 0` without bending the line.
 */
export function publishPoint(t: Transport, ctxNow: number, latencySec: number, serverNowMs: number): PublishPoint {
  if (!t.playing) return { positionSec: t.anchorPos, atServerMs: Math.round(serverNowMs) };
  const linear = t.anchorPos + (ctxNow - Math.max(0, latencySec) - t.anchorCtx);
  if (linear >= t.duration) return { positionSec: t.duration, atServerMs: Math.round(serverNowMs) };
  if (linear >= 0) return { positionSec: linear, atServerMs: Math.round(serverNowMs) };
  return { positionSec: 0, atServerMs: Math.round(serverNowMs + -linear * 1000) };
}

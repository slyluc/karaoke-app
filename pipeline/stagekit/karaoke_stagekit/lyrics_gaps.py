"""Placing lyric lines that nothing confirmed (no ML, no third-party packages).

When pasted lyrics are timed, a line the transcript did not confirm has to be put
somewhere between the confirmed lines around it. Three rules keep those guesses
believable:

* **A plausible rate.** Guessed words are never laid out faster than
  ``MAX_INTERPOLATED_WPS`` words per second. If a run of guessed lines cannot fit before
  the next confirmed line at that rate, the gap is wrong, not the rate.
* **Weak anchors do not win.** When such a squeeze happens and the next confirmed line is
  weak (short, a poor alignment score, or barely matched by the transcript), that line is
  treated as unconfirmed too and the gap is extended to the next trustworthy line or to
  the end of the song. ``is_weak_anchor`` decides.
* **Words go where the voice is.** Guessed words are spread over the stretches where the
  lead vocal is actually sounding (``VoiceActivity``), not evenly over silence or packed
  at one end.

Words are the plain dicts of ``lyrics_text``: ``{"text", "start", "end", "confidence"}``.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Literal, Sequence

from .lyrics_text import normalize_word

# Fast rap is about 4-6 words per second sustained; 6 is the ceiling for words whose
# place is only a guess. Above it, a run of lines is "squeezed" and the gap is wrong.
MAX_INTERPOLATED_WPS = 6.0
# A single line that the aligner actually found may be quicker for a moment (a short
# burst of fast rap); beyond this it is a bad fit, not singing.
MAX_ALIGNED_LINE_WPS = 9.0
# Guessed lines with far more singing time around them than they need are kept together
# at an ordinary sung pace (the measured sung lines of real songs run at 2-3.5 words/s)
# next to the confirmed line they follow, instead of being stretched over everything.
TYPICAL_WPS = 2.5
# A pause in the voice at least this long separates sung phrases; a guessed line that would
# start close to the end of one starts there instead.
PHRASE_PAUSE_SEC = 0.5

# An anchor (a confirmed line) is weak when any of these hold.
WEAK_ANCHOR_SCORE = 0.5  # mean word confidence of its own alignment below this
SHORT_ANCHOR_WORDS = 4  # ... or it is this short
SHORT_ANCHOR_SCORE = 0.75  # ... and does not score at least this
MIN_ANCHOR_MATCHED = 2  # ... or fewer of its words than this were found in the transcript

Side = Literal["start", "end"]


# --------------------------------------------------------------------------- voice activity


@dataclass(frozen=True)
class VoiceActivity:
    """Where the lead vocal is sounding: one flag per frame of ``frame_sec`` seconds."""

    frame_sec: float
    voiced: tuple[bool, ...]
    intervals: tuple[tuple[float, float], ...] = field(init=False, repr=False)

    def __post_init__(self) -> None:
        spans: list[tuple[float, float]] = []
        run_start: int | None = None
        for index, flag in enumerate(self.voiced):
            if flag and run_start is None:
                run_start = index
            elif not flag and run_start is not None:
                spans.append((run_start * self.frame_sec, index * self.frame_sec))
                run_start = None
        if run_start is not None:
            spans.append((run_start * self.frame_sec, len(self.voiced) * self.frame_sec))
        object.__setattr__(self, "intervals", tuple(spans))

    @classmethod
    def from_levels(
        cls,
        levels: Sequence[float],
        frame_sec: float,
        *,
        below_peak_db: float = 30.0,
        floor_db: float = -60.0,
        fill_gap_sec: float = 0.3,
        min_voiced_sec: float = 0.2,
    ) -> "VoiceActivity":
        """Activity from per-frame RMS levels (linear, full scale = 1.0) of the lead stem.

        A frame is voiced when it is no more than ``below_peak_db`` under the loud end of
        the song (the 95th percentile frame) and above ``floor_db``. Pauses shorter than
        ``fill_gap_sec`` are closed (breaths, consonants) and blips shorter than
        ``min_voiced_sec`` are dropped (separation leftovers).
        """
        db = [20.0 * math.log10(max(float(x), 1e-9)) for x in levels]
        if not db:
            return cls(frame_sec, ())
        ordered = sorted(db)
        peak = ordered[min(len(ordered) - 1, int(0.95 * len(ordered)))]
        threshold = max(floor_db, peak - below_peak_db)
        flags = [x > threshold for x in db]
        flags = _fill_runs(flags, value=False, shorter_than=max(1, round(fill_gap_sec / frame_sec)))
        flags = _fill_runs(flags, value=True, shorter_than=max(1, round(min_voiced_sec / frame_sec)))
        return cls(frame_sec, tuple(flags))


def _fill_runs(flags: list[bool], *, value: bool, shorter_than: int) -> list[bool]:
    """Flip inner runs of ``value`` shorter than ``shorter_than`` frames (edges are kept)."""
    out = list(flags)
    index = 0
    n = len(out)
    while index < n:
        if out[index] != value:
            index += 1
            continue
        end = index
        while end < n and out[end] == value:
            end += 1
        if index > 0 and end < n and end - index < shorter_than:
            for k in range(index, end):
                out[k] = not value
        index = end
    return out


def voiced_intervals(activity: VoiceActivity | None, start: float, end: float) -> list[tuple[float, float]]:
    """Voiced stretches inside ``[start, end]``; without activity data, all of it."""
    if end <= start:
        return []
    if activity is None:
        return [(start, end)]
    out = []
    for a, b in activity.intervals:
        if b <= start:
            continue
        if a >= end:
            break
        out.append((max(a, start), min(b, end)))
    return out


def voiced_seconds(activity: VoiceActivity | None, start: float, end: float) -> float:
    return sum(b - a for a, b in voiced_intervals(activity, start, end))


# --------------------------------------------------------------------------- decisions


def seconds_needed(n_words: int, max_wps: float = MAX_INTERPOLATED_WPS) -> float:
    return n_words / max_wps if n_words > 0 else 0.0


def run_fits(n_words: int, start: float, end: float, activity: VoiceActivity | None, *, max_wps: float = MAX_INTERPOLATED_WPS) -> bool:
    """Can ``n_words`` guessed words be sung in ``[start, end]`` without passing ``max_wps``?

    With activity data only the voiced time counts (without it, the whole span does).
    """
    need = seconds_needed(n_words, max_wps)
    if need <= 0:
        return True
    if end - start + 1e-6 < need:
        return False
    return voiced_seconds(activity, start, end) + 1e-6 >= need


def is_weak_anchor(n_words: int, score: float, matched: int) -> bool:
    """Is a confirmed line too flimsy to hold back a run of guessed lines?"""
    if score < WEAK_ANCHOR_SCORE:
        return True
    if n_words <= SHORT_ANCHOR_WORDS and score < SHORT_ANCHOR_SCORE:
        return True
    return matched < min(MIN_ANCHOR_MATCHED, max(1, n_words))


def line_rate(words: Sequence[dict[str, Any]]) -> float:
    """Words per second from the first word's start to the last word's end."""
    if not words:
        return 0.0
    span = float(words[-1]["end"]) - float(words[0]["start"])
    return len(words) / span if span > 1e-6 else math.inf


def plausible_aligned_line(words: Sequence[dict[str, Any]], *, max_wps: float = MAX_ALIGNED_LINE_WPS) -> bool:
    return line_rate(words) <= max_wps


# --------------------------------------------------------------------------- placement


def _take(pieces: list[tuple[float, float]], seconds: float, side: Side) -> list[tuple[float, float]]:
    """The first (or last) ``seconds`` of a list of time pieces."""
    out: list[tuple[float, float]] = []
    left = seconds
    ordered = pieces if side == "start" else list(reversed(pieces))
    for a, b in ordered:
        if left <= 1e-9:
            break
        length = b - a
        if length <= left:
            out.append((a, b))
            left -= length
        elif side == "start":
            out.append((a, a + left))
            left = 0.0
        else:
            out.append((b - left, b))
            left = 0.0
    return out if side == "start" else list(reversed(out))


def place_run(
    lines: Sequence[Sequence[str]],
    start: float,
    end: float,
    activity: VoiceActivity | None,
    *,
    confidence: float | None,
    side: Side | None = "start",
    max_wps: float = MAX_INTERPOLATED_WPS,
    typical_wps: float = TYPICAL_WPS,
) -> list[list[dict[str, Any]]]:
    """Lay out the words of consecutive guessed lines inside ``[start, end]``.

    The words are spread over the voiced time in that stretch, in order. When there is far
    more singing than the words need, they take only ``n / typical_wps`` seconds of it, at
    the ``side`` next to the confirmed line they belong with (``None``: use all of it).
    When the voice detection finds too little singing to fit them at ``max_wps``, they are
    spread over the plain time span instead; only when even the span is too short is the
    cap exceeded (the caller has already moved every gap it could).
    """
    words = [(li, w) for li, line in enumerate(lines) for w in line if w.strip()]
    out: list[list[dict[str, Any]]] = [[] for _ in lines]
    if not words:
        return out
    start = float(start)
    end = max(float(end), start)
    n = len(words)
    need = seconds_needed(n, max_wps)
    want = n / typical_wps if typical_wps > 0 else math.inf
    take_side: Side = side or "start"

    pieces = voiced_intervals(activity, start, end)
    voiced = sum(b - a for a, b in pieces)
    if voiced + 1e-6 >= need and voiced > 0:
        use = voiced if side is None else max(need, min(voiced, want))
        pieces = _take(pieces, use, take_side)
    else:
        span = end - start
        length = span if side is None else min(span, max(need, min(span, want)))
        length = max(length, 0.0)
        if length < 0.05 * n:  # nothing left at all: give each word a sliver after start
            pieces = [(start, start + 0.05 * n)]
        else:
            pieces = [(start, start + length)] if take_side == "start" else [(end - length, end)]

    total = sum(b - a for a, b in pieces)
    bounds: list[float] = []  # cumulative end of each piece in "used time"
    acc = 0.0
    for a, b in pieces:
        acc += b - a
        bounds.append(acc)

    def locate(position: float) -> int:
        for k, bound in enumerate(bounds):
            if position < bound - 1e-9:
                return k
        return len(pieces) - 1

    def to_time(position: float, piece: int) -> float:
        before = bounds[piece - 1] if piece > 0 else 0.0
        a, b = pieces[piece]
        return min(b, a + max(0.0, position - before))

    # Each line gets time in proportion to its word count (so no line runs faster than the
    # run as a whole); inside a line, longer words get more of it.
    letters = [max(1, len(normalize_word(w))) for _, w in words]
    per_line: dict[int, tuple[int, int]] = {}
    for (li, _), count in zip(words, letters):
        n_line, sum_line = per_line.get(li, (0, 0))
        per_line[li] = (n_line + 1, sum_line + count)
    weights = [count * per_line[li][0] / per_line[li][1] for (li, _), count in zip(words, letters)]
    weight_total = float(sum(weights))

    # Line starts in "used time", then moved onto the start of a sung phrase (the end of a
    # pause) when one is close, so a line does not begin just before a pause.
    order = list(dict.fromkeys(li for li, _ in words))
    starts = [0.0]
    for li in order:
        starts.append(starts[-1] + total * per_line[li][0] / n)
    phrase_starts = [bounds[k] for k in range(len(pieces) - 1) if pieces[k + 1][0] - pieces[k][1] >= PHRASE_PAUSE_SEC]
    snapped = list(starts)
    for i in range(1, len(order)):
        lengths = (starts[i] - starts[i - 1], starts[i + 1] - starts[i])
        tolerance = 0.5 * min(lengths)
        best = min(phrase_starts, key=lambda b: abs(b - starts[i]), default=None)
        if best is None or abs(best - starts[i]) > tolerance:
            continue
        if best - snapped[i - 1] + 1e-9 < seconds_needed(per_line[order[i - 1]][0], max_wps):
            continue
        if starts[i + 1] - best + 1e-9 < seconds_needed(per_line[order[i]][0], max_wps):
            continue
        snapped[i] = best
    scale = {li: (snapped[k + 1] - snapped[k]) / (starts[k + 1] - starts[k]) if starts[k + 1] > starts[k] else 1.0 for k, li in enumerate(order)}
    origin = {li: (starts[k], snapped[k]) for k, li in enumerate(order)}

    nominal = 0.0
    for (li, word), weight in zip(words, weights):
        line_from, line_to = origin[li]
        share = total * weight / weight_total * scale[li]
        position = line_to + (nominal - line_from) * scale[li]
        nominal += total * weight / weight_total
        piece = locate(position)
        word_start = to_time(position, piece)
        end_position = position + share * 0.92
        if locate(end_position) != piece or end_position >= bounds[piece]:
            word_end = pieces[piece][1]  # do not stretch a word across a pause
        else:
            word_end = to_time(end_position, piece)
        out[li].append({"text": word, "start": word_start, "end": max(word_start, word_end), "confidence": confidence})
    return out

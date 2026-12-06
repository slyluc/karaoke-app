"""Placement of unconfirmed lyric lines: rate cap, weak anchors, voiced-time spreading (no ML)."""
from __future__ import annotations

import pytest

from karaoke_stagekit.lyrics_gaps import (
    MAX_INTERPOLATED_WPS,
    VoiceActivity,
    is_weak_anchor,
    line_rate,
    place_run,
    plausible_aligned_line,
    run_fits,
    voiced_intervals,
    voiced_seconds,
)

FRAME = 0.05


def activity(duration: float, voiced: list[tuple[float, float]]) -> VoiceActivity:
    frames = int(round(duration / FRAME))
    flags = tuple(any(a <= (i + 0.5) * FRAME < b for a, b in voiced) for i in range(frames))
    return VoiceActivity(FRAME, flags)


def words(n: int, prefix: str = "w") -> list[str]:
    return [f"{prefix}{i}" for i in range(n)]


def inside(t: float, spans: list[tuple[float, float]], tol: float = 1e-6) -> bool:
    return any(a - tol <= t <= b + tol for a, b in spans)


# --------------------------------------------------------------------------- activity


def test_activity_from_levels_closes_breaths_and_drops_blips() -> None:
    quiet, loud = 1e-5, 0.2
    levels = [quiet] * 20 + [loud] * 40 + [quiet] * 4 + [loud] * 40 + [quiet] * 40 + [loud] * 2 + [quiet] * 40
    act = VoiceActivity.from_levels(levels, FRAME)
    # The 0.2 s breath is closed, the 0.1 s blip is dropped.
    assert act.intervals == ((pytest.approx(1.0), pytest.approx(5.2)),)
    assert voiced_seconds(act, 0.0, 100.0) == pytest.approx(4.2)
    assert voiced_intervals(act, 2.0, 3.0) == [(2.0, 3.0)]
    assert voiced_intervals(None, 2.0, 3.0) == [(2.0, 3.0)]


def test_activity_threshold_follows_the_song_level() -> None:
    # A quiet recording: everything 40 dB down, singing still found relative to its own peak.
    levels = [1e-6] * 20 + [0.002] * 40 + [1e-6] * 20
    act = VoiceActivity.from_levels(levels, FRAME)
    assert voiced_seconds(act, 0.0, 4.0) == pytest.approx(2.0)
    # Pure silence has nothing voiced (the absolute floor).
    assert VoiceActivity.from_levels([1e-7] * 50, FRAME).intervals == ()


# --------------------------------------------------------------------------- decisions


def test_run_fits_uses_the_rate_cap_and_the_voiced_time() -> None:
    assert run_fits(60, 0.0, 10.0, None)  # exactly 6 words/s
    assert not run_fits(61, 0.0, 10.0, None)
    act = activity(30.0, [(0.0, 4.0), (20.0, 30.0)])
    assert not run_fits(60, 0.0, 20.0, act)  # 20 s of span, only 4 s of singing
    assert run_fits(60, 0.0, 30.0, act)
    assert run_fits(0, 5.0, 5.0, act)


def test_weak_anchor_rules() -> None:
    assert is_weak_anchor(4, 0.45, 2)  # the rap case: short and scoring under 0.5
    assert is_weak_anchor(10, 0.3, 5)  # long but a poor fit
    assert is_weak_anchor(3, 0.7, 3)  # short and only fair
    assert is_weak_anchor(8, 0.9, 1)  # one matched word is not a confirmation
    assert not is_weak_anchor(4, 0.9, 3)
    assert not is_weak_anchor(8, 0.6, 4)
    assert not is_weak_anchor(1, 0.9, 1)  # a one-word line can only match one word


def test_aligned_line_rate_plausibility() -> None:
    quick = [{"start": 0.0 + i * 0.1, "end": 0.1 + i * 0.1} for i in range(10)]  # 10 words/s
    ok = [{"start": 0.0 + i * 0.2, "end": 0.2 + i * 0.2} for i in range(10)]  # 5 words/s
    assert line_rate(ok) == pytest.approx(5.0)
    assert not plausible_aligned_line(quick) and plausible_aligned_line(ok)


# --------------------------------------------------------------------------- placement


def flat(lines: list[list[dict]]) -> list[dict]:
    return [w for line in lines for w in line]


def test_place_run_puts_words_only_where_the_voice_is() -> None:
    spans = [(20.0, 26.0), (28.0, 36.0)]
    act = activity(60.0, [(5.0, 7.0)] + spans + [(50.0, 52.0)])
    placed = place_run([words(10), words(10), words(10), words(20)], 10.0, 40.0, act, confidence=0.1, side="start")
    out = flat(placed)
    assert len(out) == 50 and all(w["confidence"] == 0.1 for w in out)
    starts = [w["start"] for w in out]
    assert starts == sorted(starts)
    assert all(inside(w["start"], spans) and inside(w["end"], spans) for w in out)
    # No word stretches across the pause between the two voiced stretches.
    assert not any(w["start"] < 26.0 < w["end"] for w in out)
    # 50 words over 14 s of singing: every line under the cap.
    assert all(line_rate(line) <= MAX_INTERPOLATED_WPS for line in placed)
    for a, b in zip(out, out[1:]):
        assert a["end"] <= b["start"] + 1e-9


def test_place_run_keeps_a_few_words_together_next_to_their_confirmed_line() -> None:
    act = activity(100.0, [(10.0, 90.0)])
    after = flat(place_run([words(5)], 10.0, 90.0, act, confidence=0.1, side="start"))
    assert after[0]["start"] == pytest.approx(10.0) and after[-1]["end"] <= 12.0 + 1e-6  # 5 words at 2.5/s
    before = flat(place_run([words(5)], 10.0, 90.0, act, confidence=0.1, side="end"))
    assert before[0]["start"] >= 88.0 - 1e-6 and before[-1]["end"] <= 90.0 + 1e-6
    whole = flat(place_run([words(5)], 10.0, 90.0, act, confidence=0.1, side=None))
    assert whole[0]["start"] == pytest.approx(10.0) and whole[-1]["end"] > 80.0


def test_place_run_falls_back_to_the_span_when_too_little_voice_is_found() -> None:
    act = activity(30.0, [(0.0, 1.0)])  # quiet singing that the detector missed
    out = flat(place_run([words(30)], 0.0, 20.0, act, confidence=0.1, side="start"))
    assert line_rate(out) <= MAX_INTERPOLATED_WPS + 1e-6
    assert out[-1]["end"] <= 20.0 + 1e-6
    # Only when even the span is too short is the cap exceeded (nothing else can move).
    squeezed = flat(place_run([words(30)], 0.0, 2.0, act, confidence=0.1, side="start"))
    assert squeezed[-1]["end"] <= 2.0 + 1e-6 and len(squeezed) == 30


def test_place_run_handles_empty_input() -> None:
    assert place_run([[], []], 0.0, 1.0, None, confidence=0.1) == [[], []]


def test_place_run_random_cases_stay_ordered_inside_and_under_the_cap() -> None:
    import random

    rng = random.Random(7)
    for _ in range(300):
        duration = rng.uniform(5.0, 120.0)
        spans, t = [], rng.uniform(0.0, 3.0)
        while t < duration:
            length = rng.uniform(0.2, 15.0)
            spans.append((t, min(duration, t + length)))
            t += length + rng.uniform(0.1, 6.0)
        act = activity(duration, spans)
        start = rng.uniform(0.0, duration / 2)
        end = rng.uniform(start, duration)
        lines = [words(rng.randint(1, 14)) for _ in range(rng.randint(1, 8))]
        side = rng.choice(["start", "end", None])
        placed = place_run(lines, start, end, act, confidence=0.1, side=side)
        out = flat(placed)
        assert len(out) == sum(len(line) for line in lines)
        for a, b in zip(out, out[1:]):
            assert a["start"] <= a["end"] <= b["start"] + 1e-9
        n = len(out)
        if run_fits(n, start, end, act):
            assert out[0]["start"] >= start - 1e-6 and out[-1]["end"] <= end + 1e-6
            assert all(inside(w["start"], voiced_intervals(act, start, end), tol=0.051) for w in out)
            assert n / (out[-1]["end"] - out[0]["start"]) <= MAX_INTERPOLATED_WPS / 0.9


def test_guessed_lines_start_where_a_sung_phrase_starts() -> None:
    """The intro of the first real song: four lines over four sung phrases separated by pauses."""
    spans = [(0.2, 2.9), (9.6, 12.2), (16.4, 18.7), (24.7, 27.3), (29.6, 30.1)]
    act = activity(31.0, spans)
    placed = place_run([words(6), words(7), words(5), words(6)], 0.0, 30.1, act, confidence=0.1, side="end")
    assert 0.2 <= placed[0][0]["start"] < 2.9  # inside the first phrase (only as much of it as needed)
    assert [round(line[0]["start"], 2) for line in placed[1:]] == [9.6, 16.4, 24.7]
    assert all(line_rate(line) <= MAX_INTERPOLATED_WPS for line in placed)

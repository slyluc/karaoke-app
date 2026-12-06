"""The lyrics stage's timing strategies, with a stand-in for the wav2vec2 aligner (no ML).

``karaoke_lyrics.stage`` imports torch and WhisperX only inside ``run()``, so its
strategy functions can be imported here from the lyrics environment's source folder.
"""
from __future__ import annotations

import json
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest

from conftest import PIPELINE_DIR

sys.path.insert(0, str(PIPELINE_DIR / "envs" / "lyrics"))

from karaoke_lyrics import stage  # noqa: E402
from karaoke_stagekit.lyrics_text import check_lines, normalize_word, repair_lines, windows_from_transcript  # noqa: E402


@dataclass
class Timing:
    start: float
    end: float
    score: float


class FakeAligner:
    """Knows when each line of a made-up song is really sung.

    ``align_words`` answers like the real one: confident timings when the words asked for
    are sung inside the window, a weak guess when they are not.
    """

    def __init__(self, song: list[tuple[float, str]], word_sec: float = 0.4) -> None:
        self.truth: dict[tuple[str, ...], float] = {tuple(normalize_word(w) for w in text.split()): start for start, text in song}
        self.word_sec = word_sec
        self.calls: list[tuple[list[str], float, float]] = []

    def align_words(self, words: list[str], start: float, end: float) -> list[Timing | None] | None:
        self.calls.append((list(words), start, end))
        if end - start < 0.05 * len(words):
            return None
        key = tuple(normalize_word(w) for w in words)
        # The whole text of the song in one call (the global fallback).
        if len(key) > max(len(k) for k in self.truth) and start == 0.0:
            out: list[Timing | None] = []
            rest = list(key)
            for line, line_start in sorted(self.truth.items(), key=lambda kv: kv[1]):
                if tuple(rest[: len(line)]) == line:
                    out += [Timing(line_start + i * self.word_sec, line_start + (i + 0.8) * self.word_sec, 0.9) for i in range(len(line))]
                    rest = rest[len(line) :]
            out += [Timing(0.0, 0.1, 0.02) for _ in rest]
            return out
        sung_at = self.truth.get(key)
        if sung_at is not None and start - 1e-6 <= sung_at and sung_at + len(key) * self.word_sec <= end + 1e-6:
            return [Timing(sung_at + i * self.word_sec, sung_at + (i + 0.8) * self.word_sec, 0.95) for i in range(len(key))]
        step = (end - start) / len(words)
        return [Timing(start + i * step, start + (i + 0.5) * step, 0.05) for i in range(len(words))]


class Io:
    def __init__(self) -> None:
        self.warnings: list[tuple[str, str]] = []
        self.logs: list[str] = []

    def progress(self, *args: Any, **kwargs: Any) -> None:
        pass

    def warning(self, code: str, message: str) -> None:
        self.warnings.append((code, message))

    def log(self, *parts: Any) -> None:
        self.logs.append(" ".join(str(p) for p in parts))


SONG = [(10.0, "Hello darkness my old friend"), (15.0, "I have come to talk again"), (40.0, "Because a vision softly creeping"), (45.0, "Left its seeds while I was sleeping")]
SPAN = (0.0, 1.0)


def texts(lines: list[dict[str, Any]]) -> list[str]:
    return [line["text"] for line in lines]


# --------------------------------------------------------------------------- synced LRC


def test_lrc_lines_are_aligned_inside_their_windows() -> None:
    aligner = FakeAligner(SONG)
    synced = [(start - 0.2, text) for start, text in SONG]  # LRC stamps are a little early, as they often are
    lines = stage.time_lines_from_lrc(aligner, synced, 60.0, Io(), SPAN)
    fixed = repair_lines(lines, 60.0)
    assert check_lines(fixed, 60.0) == []
    assert [line["start"] for line in fixed] == [10.0, 15.0, 40.0, 45.0]
    assert all(w["confidence"] == 0.95 for line in fixed for w in line["words"])
    # Windows: a little before the stamp, up to a little after the next stamp...
    (_, lo0, hi0), (_, lo1, hi1), (_, lo2, hi2), (_, lo3, hi3) = aligner.calls
    assert lo0 == pytest.approx(9.8 - 0.6) and hi0 == pytest.approx(14.8 + 0.4)
    # ...but not across a long instrumental break...
    assert hi1 < 25.0
    # ...and never past the end of the song.
    assert hi3 <= 60.0 and lo2 >= lo1


def test_lrc_line_that_does_not_fit_keeps_its_stamp() -> None:
    aligner = FakeAligner(SONG)
    synced = [(10.0, "Hello darkness my old friend"), (15.0, "Words that are not in the recording"), (40.0, "Because a vision softly creeping")]
    lines = stage.time_lines_from_lrc(aligner, synced, 60.0, Io(), SPAN)
    middle = lines[1]
    assert middle["words"][0]["start"] == pytest.approx(15.0)
    assert all(w["confidence"] == 0.3 for w in middle["words"])
    assert middle["words"][-1]["end"] <= 40.0
    assert check_lines(repair_lines(lines, 60.0), 60.0) == []


def test_lrc_without_an_aligner_spreads_words_from_the_stamps() -> None:
    lines = stage.time_lines_from_lrc(None, [(5.0, "one two three"), (9.0, "four five six")], 20.0, Io(), SPAN)
    assert [line["words"][0]["start"] for line in lines] == [5.0, 9.0]
    assert all(w["confidence"] == 0.3 for line in lines for w in line["words"])


def test_lrc_lines_after_the_end_of_the_audio_are_dropped() -> None:
    lines = stage.time_lines_from_lrc(FakeAligner(SONG), [(10.0, "Hello darkness my old friend"), (99.0, "Too late")], 30.0, Io(), SPAN)
    assert texts(lines) == ["Hello darkness my old friend"]


# --------------------------------------------------------------------------- pasted lyrics


def transcript_for(song: list[tuple[float, str]], skip: tuple[int, ...] = ()) -> list[dict[str, Any]]:
    words = []
    for index, (start, text) in enumerate(song):
        if index in skip:
            continue
        for i, word in enumerate(text.split()):
            words.append({"text": word, "start": start + i * 0.4, "end": start + i * 0.4 + 0.3})
    return words


def test_pasted_lines_are_aligned_in_windows_from_the_transcript() -> None:
    aligner = FakeAligner(SONG)
    windows, fraction = windows_from_transcript([text for _, text in SONG], transcript_for(SONG), 60.0)
    assert fraction == 1.0
    lines = stage.time_lines_from_windows(aligner, windows, 60.0, Io(), SPAN)
    assert [line["words"][0]["start"] for line in lines] == [10.0, 15.0, 40.0, 45.0]
    assert all(w["confidence"] == 0.95 for line in lines for w in line["words"])


def test_line_missing_from_the_transcript_but_sung_is_found_and_capped() -> None:
    """Whisper missed the second line; the aligner still finds it between its neighbours."""
    aligner = FakeAligner(SONG[:2] + [(20.0, "Because a vision softly creeping")])
    pasted = [SONG[0][1], SONG[1][1], "Because a vision softly creeping"]
    windows, _ = windows_from_transcript(pasted, transcript_for([SONG[0], (0, ""), (20.0, pasted[2])]), 30.0)
    assert [w.anchored for w in windows] == [True, False, True]
    lines = stage.time_lines_from_windows(aligner, windows, 30.0, Io(), SPAN)
    assert lines[1]["words"][0]["start"] == pytest.approx(15.0)
    assert all(w["confidence"] == 0.6 for w in lines[1]["words"])  # found, but unconfirmed by the transcript


def test_line_that_is_not_sung_is_interpolated_with_low_confidence() -> None:
    aligner = FakeAligner([SONG[0], (20.0, SONG[2][1])])
    pasted = [SONG[0][1], "This line is never sung", SONG[2][1]]
    windows, _ = windows_from_transcript(pasted, transcript_for([SONG[0], (20.0, SONG[2][1])]), 30.0)
    lines = stage.time_lines_from_windows(aligner, windows, 30.0, Io(), SPAN)
    assert texts(lines) == pasted
    ghost = lines[1]
    assert all(w["confidence"] == stage.INTERPOLATED_CONFIDENCE for w in ghost["words"])
    assert lines[0]["words"][-1]["end"] <= ghost["words"][0]["start"] and ghost["words"][-1]["end"] <= 20.0 + 1e-6
    assert check_lines(repair_lines(lines, 30.0), 30.0) == []


def test_repeated_lines_do_not_land_on_the_same_audio() -> None:
    song = [(5.0, "la la la la"), (10.0, "la la la la"), (15.0, "la la la la")]
    aligner = FakeAligner(song[:1])  # the stand-in only knows the first occurrence
    windows, _ = windows_from_transcript([t for _, t in song], transcript_for(song), 30.0)
    lines = stage.time_lines_from_windows(aligner, windows, 30.0, Io(), SPAN)
    starts = [line["words"][0]["start"] for line in lines]
    assert starts == sorted(starts) and len(set(starts)) == 3
    assert check_lines(repair_lines(lines, 30.0), 30.0) == []


def test_no_aligner_places_lines_by_transcript_alone() -> None:
    windows, _ = windows_from_transcript([text for _, text in SONG], transcript_for(SONG), 60.0)
    lines = stage.time_lines_from_windows(None, windows, 60.0, Io(), SPAN)
    assert texts(lines) == [text for _, text in SONG]
    assert all(w["confidence"] == stage.INTERPOLATED_CONFIDENCE for line in lines for w in line["words"])
    assert abs(lines[0]["words"][0]["start"] - 10.0) < 1.0 and abs(lines[2]["words"][0]["start"] - 40.0) < 1.0


def test_global_fallback_aligns_the_whole_text_at_once() -> None:
    aligner = FakeAligner(SONG)
    lines = stage.time_lines_globally(aligner, [text for _, text in SONG], 60.0)
    assert lines is not None and texts(lines) == [text for _, text in SONG]
    assert [line["words"][0]["start"] for line in lines] == [10.0, 15.0, 40.0, 45.0]
    assert len(aligner.calls) == 1 and aligner.calls[0][1:] == (0.0, 60.0)
    assert stage.time_lines_globally(None, ["a b"], 10.0) is None


# --------------------------------------------------------------------------- transcription


def test_transcript_segments_become_timed_words() -> None:
    aligner = FakeAligner(SONG[:2])
    segments = [{"text": " Hello darkness my old friend", "start": 9.9, "end": 12.1}, {"text": "", "start": 13, "end": 14}, {"text": " I have come to talk again.", "start": 14.9, "end": 17.6}]
    words, breaks = stage.time_transcript(aligner, segments, 60.0)
    assert [w["text"] for w in words][:5] == ["Hello", "darkness", "my", "old", "friend"]
    assert breaks == [0, 5] and words[5]["start"] == pytest.approx(15.0)
    assert stage._tidy_transcribed("again.") == "again" and stage._tidy_transcribed("wait...") == "wait..."


def test_transcript_without_an_aligner_is_spread_over_each_segment() -> None:
    words, breaks = stage.time_transcript(None, [{"text": "one two three", "start": 2.0, "end": 5.0}], 10.0)
    assert [w["confidence"] for w in words] == [0.3, 0.3, 0.3]
    assert words[0]["start"] == 2.0 and words[-1]["end"] <= 5.0 and breaks == [0]


# --------------------------------------------------------------------------- LRCLIB lookup (stub file)


def _stub(tmp_path: Path, status: int, body: Any) -> str:
    path = tmp_path / "lrclib-stub.json"
    path.write_text(json.dumps({"status": status, "body": body, "log": str(tmp_path / "calls.log")}), encoding="utf-8")
    return str(path)


def test_online_lookup_uses_the_stub_and_sends_nothing_personal(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    body = {"trackName": "Song", "artistName": "Band", "duration": 60, "instrumental": False, "plainLyrics": "a b c\nd e f", "syncedLyrics": "[00:10.00] a b c\n[00:15.00] d e f"}
    monkeypatch.setenv("KARAOKE_LRCLIB_STUB", _stub(tmp_path, 200, body))
    io = Io()
    found = stage.find_lyrics_online({"title": "Song", "artist": "Band"}, io, 60.2)
    assert found is not None and found.synced == [(10.0, "a b c"), (15.0, "d e f")] and io.warnings == []
    call = json.loads((tmp_path / "calls.log").read_text(encoding="utf-8"))
    assert call == {"url": "https://lrclib.net/api/get?track_name=Song&artist_name=Band&duration=60", "headers": {"User-Agent": "karaoke-app/0.1", "Accept": "application/json"}}


@pytest.mark.parametrize(
    ("status", "body", "params"),
    [
        (404, {"code": 404, "name": "TrackNotFound", "message": "Failed to find specified track"}, {"title": "Song", "artist": "Band"}),
        (500, {"message": "server error"}, {"title": "Song", "artist": "Band"}),
        (200, {"trackName": "Song", "instrumental": True, "plainLyrics": None, "syncedLyrics": None}, {"title": "Song", "artist": "Band"}),
        (200, {"plainLyrics": "a b"}, {"title": None, "artist": "Band"}),
    ],
)
def test_online_lookup_misses_are_warnings(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, status: int, body: Any, params: dict) -> None:
    monkeypatch.setenv("KARAOKE_LRCLIB_STUB", _stub(tmp_path, status, body))
    io = Io()
    assert stage.find_lyrics_online(params, io, 60.0) is None
    ((code, message),) = io.warnings
    assert code == "LRCLIB_MISS" and "listening" in message


# --------------------------------------------------------------------------- unconfirmed runs (rate cap, weak anchors, voice)

from karaoke_stagekit.lyrics_gaps import MAX_INTERPOLATED_WPS, VoiceActivity, line_rate  # noqa: E402
from karaoke_stagekit.lyrics_text import LineWindow  # noqa: E402


def _activity(duration: float, voiced: list[tuple[float, float]]) -> VoiceActivity:
    frames = int(round(duration / 0.05))
    return VoiceActivity(0.05, tuple(any(a <= (i + 0.5) * 0.05 < b for a, b in voiced) for i in range(frames)))


def _window(index: int, text: str, estimate: tuple[float, float] | None, matched: int = 0, pad: float = 0.6) -> LineWindow:
    w = LineWindow(index=index, text=text, words=text.split())
    if estimate is not None:
        w.estimate = estimate
        w.start, w.end = max(0.0, estimate[0] - pad), estimate[1] + pad
        w.anchored, w.matched = matched > 0, matched
    return w


def _rap_lines(count: int, words_per_line: int) -> list[str]:
    return [" ".join(f"rap{line}x{k}" for k in range(words_per_line)) for line in range(count)]


def _in_spans(t: float, spans: list[tuple[float, float]]) -> bool:
    return any(a - 1e-6 <= t <= b + 1e-6 for a, b in spans)


def test_weak_anchor_that_squeezes_a_rap_is_dropped_and_the_rap_spreads_over_the_singing() -> None:
    """The first real song: 8 rap lines the transcript missed, then a short line that the
    transcript matched in the middle of the rap (wrongly), then 16 s more of rapping."""
    first, last, weak = "Hello darkness my old friend", "Because a vision softly creeping", "oh yeah come on"
    rap = _rap_lines(8, 10)
    # Truth: the rap runs 20-34 s, the short line follows it at 34.5 s, the next verse at 40 s.
    aligner = FakeAligner([(10.0, first), (34.5, weak), (40.0, last)], word_sec=0.35)
    windows = [_window(0, first, (10.0, 12.0), matched=5)]
    windows += [_window(1 + i, text, None) for i, text in enumerate(rap)]
    windows += [_window(9, weak, (24.0, 25.4), matched=2), _window(10, last, (40.0, 42.0), matched=5)]
    singing = [(10.0, 11.6), (20.0, 36.0), (40.0, 42.0)]
    io = Io()
    lines = stage.time_lines_from_windows(aligner, windows, 60.0, io, SPAN, _activity(60.0, singing))
    fixed = repair_lines(lines, 60.0)
    assert check_lines(fixed, 60.0) == []
    assert texts(fixed) == [first, *rap, weak, last]
    # The confirmed lines stay where they are sung, with the aligner's confidence.
    assert fixed[0]["start"] == pytest.approx(10.0) and fixed[-1]["start"] == pytest.approx(40.0)
    assert all(w["confidence"] == 0.95 for w in fixed[-1]["words"])
    # The weak line no longer caps the rap: rap and weak line share the 16 s of singing.
    guessed = fixed[1:10]
    assert all(w["confidence"] == stage.INTERPOLATED_CONFIDENCE for line in guessed for w in line["words"])
    assert guessed[0]["start"] >= 20.0 - 1e-6 and guessed[-1]["end"] <= 36.0 + 1e-6
    assert all(line_rate(line["words"]) <= MAX_INTERPOLATED_WPS + 1e-6 for line in guessed)
    assert all(_in_spans(w["start"], singing) for line in guessed for w in line["words"])
    assert any("weak anchor" in entry for entry in io.logs)


def test_strong_anchor_is_kept_even_when_the_run_before_it_is_tight() -> None:
    first, last = "Hello darkness my old friend", "Because a vision softly creeping"
    rap = _rap_lines(3, 10)  # 30 words, but only 4 s of room before a well-confirmed line
    aligner = FakeAligner([(10.0, first), (16.0, last)])
    windows = [_window(0, first, (10.0, 12.0), matched=5)]
    windows += [_window(1 + i, text, None) for i, text in enumerate(rap)]
    windows += [_window(4, last, (16.0, 18.0), matched=5)]
    lines = stage.time_lines_from_windows(aligner, windows, 60.0, Io(), SPAN, _activity(60.0, [(10.0, 30.0)]))
    fixed = repair_lines(lines, 60.0)
    assert check_lines(fixed, 60.0) == []
    assert fixed[-1]["start"] == pytest.approx(16.0) and all(w["confidence"] == 0.95 for w in fixed[-1]["words"])
    assert fixed[3]["end"] <= 16.0 + 1e-6


def test_lines_before_the_first_confirmed_line_are_not_packed_at_the_start() -> None:
    """The intro of the first real song: 4 lines (24 words) nothing confirmed, first confirmed line at 30 s."""
    intro = [" ".join(f"intro{line}x{k}" for k in range(6)) for line in range(4)]
    first = "Hello darkness my old friend"
    aligner = FakeAligner([(30.0, first)])
    windows = [_window(i, text, None) for i, text in enumerate(intro)] + [_window(4, first, (30.0, 32.0), matched=5)]
    singing = [(0.2, 2.9), (9.6, 12.2), (16.4, 18.7), (24.7, 27.3), (30.0, 32.5)]
    lines = stage.time_lines_from_windows(aligner, windows, 60.0, Io(), SPAN, _activity(60.0, singing))
    fixed = repair_lines(lines, 60.0)
    assert check_lines(fixed, 60.0) == []
    guessed = fixed[:4]
    assert all(line_rate(line["words"]) <= MAX_INTERPOLATED_WPS + 1e-6 for line in guessed)
    assert guessed[-1]["end"] - guessed[0]["start"] > 20.0  # spread over the sung parts of the intro
    assert all(_in_spans(w["start"], singing) for line in guessed for w in line["words"])
    assert fixed[4]["start"] == pytest.approx(30.0)


def test_rate_cap_holds_without_voice_activity() -> None:
    first, weak = "Hello darkness my old friend", "oh yeah"
    rap = _rap_lines(6, 10)  # 60 words need 10 s at the cap; the weak line leaves 4 s
    aligner = FakeAligner([(10.0, first)])
    windows = [_window(0, first, (10.0, 12.0), matched=5)]
    windows += [_window(1 + i, text, None) for i, text in enumerate(rap)]
    windows += [_window(7, weak, (16.0, 16.8), matched=1)]
    lines = stage.time_lines_from_windows(aligner, windows, 40.0, Io(), SPAN)
    fixed = repair_lines(lines, 40.0)
    assert check_lines(fixed, 40.0) == []
    assert all(line_rate(line["words"]) <= MAX_INTERPOLATED_WPS + 1e-6 for line in fixed[1:])
    assert fixed[-1]["start"] > 16.8  # the weak line moved after the rap

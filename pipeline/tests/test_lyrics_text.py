"""Lyric text logic and the LRCLIB client (no ML, no network)."""
from __future__ import annotations

import json
import random

import pytest

from karaoke_stagekit import lrclib
from karaoke_stagekit.lyrics_text import (
    align_word_sequences,
    check_lines,
    decide_status,
    group_words_into_lines,
    normalize_word,
    parse_lrc,
    parse_lyrics_text,
    repair_lines,
    split_words,
    spread_words,
    summarize_confidence,
    windows_from_transcript,
)

# --------------------------------------------------------------------------- parsing


def test_parse_lyrics_text_drops_headings_and_blanks() -> None:
    text = "[Verse 1]\r\nHello, it's  me\n\n  I was wondering   \nChorus:\n(x2)\nNa na na (x2)\n[Instrumental]\n---\nGoodbye\n"
    assert parse_lyrics_text(text) == ["Hello, it's me", "I was wondering", "Na na na", "Goodbye"]
    assert parse_lyrics_text(None) == [] and parse_lyrics_text("  \n \n") == []


def test_parenthesised_lyrics_are_kept() -> None:
    assert parse_lyrics_text("(Ooh) baby\n(yeah yeah)") == ["(Ooh) baby", "(yeah yeah)"]


def test_words_and_normalisation() -> None:
    assert split_words("Don't  stop — believin'!") == ["Don't", "stop", "believin'!"]
    assert normalize_word("Don’t") == "dont" and normalize_word("believin'!") == "believin"
    assert normalize_word("Ærø,") == "ærø" and normalize_word("—") == ""


def test_parse_lrc() -> None:
    text = "[ar:Someone]\n[00:12.50]First line\n[00:17.2] Second line \n[01:02.03][02:10.00]Repeated\n[00:20.00]\n[00:30.00]♪\nno tag\n"
    assert parse_lrc(text) == [(12.5, "First line"), (17.2, "Second line"), (62.03, "Repeated"), (130.0, "Repeated")]
    assert parse_lrc("[00:01.00]<00:01.00>Word <00:01.50>by <00:02.00>word") == [(1.0, "Word by word")]
    assert parse_lrc(None) == []


# --------------------------------------------------------------------------- word matching


def test_align_word_sequences_exact_and_close() -> None:
    ref = ["the", "morning", "sun", "is", "rising"]
    assert align_word_sequences(ref, ref) == [0, 1, 2, 3, 4]
    # A misheard word, an extra word and a missing word.
    hyp = ["uh", "the", "mourning", "sun", "rising"]
    assert align_word_sequences(ref, hyp) == [1, 2, 3, None, 4]
    assert align_word_sequences(ref, []) == [None] * 5
    assert align_word_sequences([], hyp) == []


def test_align_word_sequences_never_matches_different_words() -> None:
    assert align_word_sequences(["alpha", "beta"], ["gamma", "delta"]) == [None, None]


def _transcript(words: list[tuple[str, float]]) -> list[dict]:
    return [{"text": w, "start": t, "end": t + 0.3} for w, t in words]


def test_windows_follow_the_transcript() -> None:
    lines = ["Hello darkness my old friend", "I've come to talk with you again"]
    transcript = _transcript(
        [("hello", 10.0), ("darkness", 10.5), ("my", 11.0), ("old", 11.3), ("friend", 11.6), ("I've", 15.0), ("come", 15.4), ("to", 15.8), ("talk", 16.0), ("with", 16.4), ("you", 16.7), ("again", 17.0)]
    )
    windows, fraction = windows_from_transcript(lines, transcript, 60.0)
    assert fraction == 1.0
    assert all(w.anchored for w in windows)
    assert windows[0].start <= 10.0 <= 11.9 <= windows[0].end
    assert windows[1].start <= 15.0 <= 17.3 <= windows[1].end
    assert windows[0].start >= 9.0 and windows[1].end <= 18.5


def test_unanchored_line_is_placed_between_its_neighbours() -> None:
    lines = ["one two three", "completely different words here", "seven eight nine"]
    transcript = _transcript([("one", 5.0), ("two", 5.4), ("three", 5.8), ("mumble", 8.0), ("seven", 12.0), ("eight", 12.4), ("nine", 12.8)])
    windows, fraction = windows_from_transcript(lines, transcript, 30.0)
    assert [w.anchored for w in windows] == [True, False, True]
    assert 0.5 < fraction < 0.7
    middle = windows[1]
    assert middle.estimate is not None
    assert 6.0 <= middle.estimate[0] <= middle.estimate[1] <= 12.1


def test_no_transcript_spreads_lines_over_the_song() -> None:
    windows, fraction = windows_from_transcript(["a b c", "d e f", "g h i"], [], 30.0)
    assert fraction == 0.0 and not any(w.anchored for w in windows)
    starts = [w.estimate[0] for w in windows]
    assert starts == sorted(starts) and all(0 <= w.start <= w.end <= 30.0 for w in windows)


def test_repeated_chorus_is_matched_in_order() -> None:
    lines = ["la la la", "something else", "la la la"]
    transcript = _transcript([("la", 1.0), ("la", 1.4), ("la", 1.8), ("something", 5.0), ("else", 5.5), ("la", 9.0), ("la", 9.4), ("la", 9.8)])
    windows, _ = windows_from_transcript(lines, transcript, 20.0)
    assert windows[0].estimate[0] < 2.0 and windows[2].estimate[0] > 8.0


# --------------------------------------------------------------------------- grouping


def test_group_words_into_lines() -> None:
    words = [
        {"text": "The", "start": 0.0, "end": 0.2},
        {"text": "morning", "start": 0.25, "end": 0.6},
        {"text": "sun.", "start": 0.65, "end": 0.9},
        {"text": "We", "start": 1.0, "end": 1.1},  # after a full stop
        {"text": "walk", "start": 1.15, "end": 1.4},
        {"text": "along", "start": 3.0, "end": 3.3},  # after a pause
        {"text": "the", "start": 3.35, "end": 3.5},
        {"text": "river", "start": 3.55, "end": 3.9},
    ]
    lines = group_words_into_lines(words)
    assert [[w["text"] for w in line] for line in lines] == [["The", "morning", "sun."], ["We", "walk"], ["along", "the", "river"]]


def test_group_words_respects_length_and_hard_breaks() -> None:
    words = [{"text": f"word{i}", "start": i * 0.3, "end": i * 0.3 + 0.25} for i in range(30)]
    lines = group_words_into_lines(words, max_chars=30, max_words=10, hard_breaks=[7])
    assert all(len(" ".join(w["text"] for w in line)) <= 30 for line in lines)
    assert any(line[0]["text"] == "word7" for line in lines)
    assert sum(len(line) for line in lines) == 30


def test_spread_words() -> None:
    words = spread_words(["a", "longer", "b"], 10.0, 12.0, 0.1)
    assert [w["text"] for w in words] == ["a", "longer", "b"]
    assert words[0]["start"] == 10.0 and words[-1]["end"] <= 12.0
    assert all(a["end"] <= b["start"] for a, b in zip(words, words[1:]))
    assert spread_words([], 0, 1, None) == []


# --------------------------------------------------------------------------- repair


def test_repair_fixes_overlaps_order_and_bounds() -> None:
    lines = [
        {"text": "second", "words": [{"text": "second", "start": 5.0, "end": 4.0, "confidence": 1.7}]},
        {"text": "first line", "words": [{"text": "first", "start": -1.0, "end": 2.0}, {"text": "line", "start": 1.5, "end": 6.0, "confidence": 0.5}]},
        {"text": "late", "words": [{"text": "late", "start": 50.0, "end": 55.0}]},
        {"text": "", "words": [{"text": "  ", "start": 1, "end": 2}]},
        {"text": "nan", "words": [{"text": "nan", "start": float("nan"), "end": 2}]},
    ]
    fixed = repair_lines(lines, 10.0)
    assert check_lines(fixed, 10.0) == []
    assert [line["id"] for line in fixed] == ["l1", "l2", "l3"]
    assert [line["text"] for line in fixed] == ["first line", "second", "late"]
    assert fixed[0]["words"][0]["start"] == 0.0
    assert fixed[1]["words"][0]["confidence"] == 1.0
    assert fixed[2]["end"] <= 10.0
    assert fixed[0]["words"][0]["confidence"] is None


def test_repair_handles_everything_piled_at_the_end() -> None:
    lines = [{"text": f"l{i}", "words": [{"text": "a", "start": 9.99, "end": 10.5}, {"text": "b", "start": 9.99, "end": 10.5}]} for i in range(5)]
    fixed = repair_lines(lines, 10.0)
    assert check_lines(fixed, 10.0) == []
    assert fixed, "at least one line survives"


def test_repair_output_always_satisfies_the_contract() -> None:
    """Property test: whatever the aligner produces, the repaired lines are valid for Track."""
    from karaoke_contracts import Line

    rng = random.Random(1234)
    for _ in range(300):
        duration = rng.choice([0.5, 3.0, 32.0, 240.0])
        lines = []
        for _ in range(rng.randint(0, 12)):
            words = []
            for _ in range(rng.randint(0, 8)):
                start = rng.uniform(-2, duration + 3)
                words.append({"text": rng.choice(["la", "oh", "love", " ", "x"]), "start": start, "end": start + rng.uniform(-1, 3), "confidence": rng.choice([None, -0.2, 0.4, 1.3])})
            lines.append({"text": "whatever", "words": words})
        fixed = repair_lines(lines, duration)
        assert check_lines(fixed, duration) == [], (duration, lines)
        for line in fixed:
            Line.model_validate(line)


def test_repair_keeps_good_timings_untouched() -> None:
    line = {"text": "Testing one", "words": [{"text": "Testing", "start": 4.0, "end": 4.45, "confidence": 0.9}, {"text": "one", "start": 4.5, "end": 4.95, "confidence": 0.8}]}
    fixed = repair_lines([line], 32.0)
    assert fixed == [{"id": "l1", "start": 4.0, "end": 4.95, "text": "Testing one", "words": line["words"]}]


# --------------------------------------------------------------------------- status


def _line(*scores) -> dict:
    return {"id": "l1", "start": 0, "end": 1, "text": "x", "words": [{"text": "w", "start": i, "end": i + 0.5, "confidence": s} for i, s in enumerate(scores)]}


def test_status_from_confidence() -> None:
    assert decide_status([]) == "none"
    assert decide_status([_line(0.9, 0.8, 0.7)]) == "aligned"
    assert decide_status([_line(0.2, 0.3, 0.1)]) == "needs_review"
    assert decide_status([_line(0.9, 0.9, 0.1, 0.1)]) == "needs_review"  # too many weak words
    assert decide_status([_line(None, None)]) == "needs_review"
    assert summarize_confidence([_line(0.5, 1.0)]) == {"words": 2, "mean": 0.75, "lowFraction": 0.0}


# --------------------------------------------------------------------------- LRCLIB (stubbed)

FOUND = {
    "id": 3396226,
    "trackName": "Demo Song",
    "artistName": "The Test Tones",
    "albumName": "Fixtures",
    "duration": 32,
    "instrumental": False,
    "plainLyrics": "Testing one two three\nEvery word should light on time\n",
    "syncedLyrics": "[00:04.00] Testing one two three\n[00:08.00] Every word should light on time\n",
}
NOT_FOUND = {"code": 404, "name": "TrackNotFound", "message": "Failed to find specified track"}


def stub(status: int, body, calls: list | None = None):
    def fetch(url: str, headers: dict, timeout: float):
        if calls is not None:
            calls.append((url, headers))
        return status, (body if isinstance(body, bytes) else json.dumps(body).encode("utf-8"))

    return fetch


def test_lrclib_request_is_generic_and_minimal() -> None:
    calls: list = []
    result = lrclib.lookup("Demo Song", "The Test Tones", 32.4, fetch=stub(200, FOUND, calls))
    (url, headers), = calls
    assert url == "https://lrclib.net/api/get?track_name=Demo+Song&artist_name=The+Test+Tones&duration=32"
    assert headers == {"User-Agent": "karaoke-app/0.1", "Accept": "application/json"}
    assert result is not None and result.has_text
    assert result.synced == [(4.0, "Testing one two three"), (8.0, "Every word should light on time")]
    assert result.plain == ["Testing one two three", "Every word should light on time"]
    assert result.duration == 32.0


def test_lrclib_not_found_and_instrumental() -> None:
    assert lrclib.lookup("Nope", None, None, fetch=stub(404, NOT_FOUND)) is None
    instrumental = lrclib.lookup("Tune", "Band", 100, fetch=stub(200, {**FOUND, "instrumental": True, "plainLyrics": None, "syncedLyrics": None}))
    assert instrumental is not None and not instrumental.has_text and instrumental.instrumental


def test_lrclib_url_without_artist_or_duration() -> None:
    assert lrclib.build_url("Åh Abe", None, None) == "https://lrclib.net/api/get?track_name=%C3%85h+Abe"
    assert lrclib.lookup("", "x", 1, fetch=stub(200, FOUND)) is None


@pytest.mark.parametrize("status,body", [(500, {"message": "boom"}), (200, b"<html>not json</html>"), (200, ["a", "list"]), (429, {})])
def test_lrclib_bad_answers_raise(status: int, body) -> None:
    with pytest.raises(lrclib.LrclibError):
        lrclib.lookup("Demo Song", "x", 30, fetch=stub(status, body))


def test_lrclib_network_trouble_raises_lrclib_error() -> None:
    def broken(url, headers, timeout):
        raise OSError("getaddrinfo failed")

    with pytest.raises(lrclib.LrclibError):
        lrclib.lookup("Demo Song", "x", 30, fetch=broken)

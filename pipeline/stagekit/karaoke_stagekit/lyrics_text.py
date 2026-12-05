"""Lyric text handling that needs no ML: parsing, matching a transcript to pasted lyrics,
rough windows for line-by-line alignment, grouping transcribed words into lines, and
the final repair pass that guarantees the track contract's ordering rules.

Plain data throughout: a *word* is ``{"text", "start", "end", "confidence"}`` and a
*line* is ``{"id", "start", "end", "text", "words": [...]}``; times are seconds.
"""
from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field
from difflib import SequenceMatcher
from typing import Any, Iterable, Sequence

# --------------------------------------------------------------------------- text

_BRACKET_LINE = re.compile(r"^\s*[\[\(\{][^\]\)\}]{0,40}[\]\)\}]\s*$")
_SECTION_WORDS = re.compile(
    r"^\s*(verse|chorus|refrain|bridge|intro|outro|pre[- ]?chorus|hook|instrumental|solo|interlude|omkvæd|vers|bro)\b[\s\d:.\-x]*$",
    re.IGNORECASE,
)
_REPEAT_MARK = re.compile(r"\s*[\(\[]?\s*x\s*\d+\s*[\)\]]?\s*$", re.IGNORECASE)
_WORD_STRIP = re.compile(r"[^\w']+", re.UNICODE)


def parse_lyrics_text(text: str | None) -> list[str]:
    """Split pasted lyrics into sung lines.

    Blank lines and section headings ("[Chorus]", "Verse 2:") are dropped; a trailing
    "(x2)" marker is removed. Lines keep their original spelling and punctuation.
    """
    if not text:
        return []
    lines: list[str] = []
    for raw in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        line = unicodedata.normalize("NFC", raw).replace(" ", " ").replace("﻿", "")
        line = re.sub(r"\s+", " ", line).strip()
        if not line:
            continue
        if _BRACKET_LINE.match(line) and (_SECTION_WORDS.match(line.strip("[](){} ")) or line.startswith("[")):
            continue
        if _SECTION_WORDS.match(line):
            continue
        line = _REPEAT_MARK.sub("", line).strip()
        if line and split_words(line):
            lines.append(line)
    return lines


def split_words(line: str) -> list[str]:
    """Display words of a line: whitespace-separated tokens that contain a letter or digit."""
    return [tok for tok in line.split() if normalize_word(tok)]


def normalize_word(word: str) -> str:
    """Comparison form of a word: lower case, no punctuation, apostrophes removed."""
    word = unicodedata.normalize("NFKC", word).lower().replace("’", "'").replace("`", "'")
    word = _WORD_STRIP.sub("", word).replace("'", "").replace("_", "")
    return word


# --------------------------------------------------------------------------- LRC


_LRC_TAG = re.compile(r"\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]")


def parse_lrc(text: str | None) -> list[tuple[float, str]]:
    """Parse synced lyrics in LRC form into ``(start_seconds, text)`` pairs, in time order.

    Lines without text (instrumental markers) are kept out; a line with several time
    tags is repeated at each time.
    """
    out: list[tuple[float, str]] = []
    if not text:
        return out
    for raw in text.replace("\r", "\n").split("\n"):
        tags = list(_LRC_TAG.finditer(raw))
        if not tags:
            continue
        body = _LRC_TAG.sub("", raw)
        body = re.sub(r"<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>", "", body)  # enhanced-LRC word tags
        body = re.sub(r"\s+", " ", unicodedata.normalize("NFC", body)).strip()
        if not body or not split_words(body):
            continue
        for tag in tags:
            minutes = int(tag.group(1))
            seconds = float(tag.group(2).replace(":", "."))
            out.append((minutes * 60 + seconds, body))
    out.sort(key=lambda item: item[0])
    return out


# --------------------------------------------------------------------------- matching


def _similar(a: str, b: str) -> float:
    if a == b:
        return 1.0
    if not a or not b:
        return 0.0
    if a[0] != b[0] and a[-1] != b[-1] and abs(len(a) - len(b)) > 2:
        return 0.0
    return SequenceMatcher(None, a, b, autojunk=False).ratio()


def align_word_sequences(reference: Sequence[str], hypothesis: Sequence[str]) -> list[int | None]:
    """Global alignment (Needleman-Wunsch) of two normalised word lists.

    Returns, for every reference word, the index of the hypothesis word it was matched
    to, or None. Only exact and close matches count as matched; aligned-but-different
    words are returned as None so they cannot produce wrong anchors.
    """
    n, m = len(reference), len(hypothesis)
    if n == 0:
        return []
    if m == 0:
        return [None] * n

    exact, close, mismatch, gap = 3.0, 1.5, -1.0, -1.0
    sim_cache: dict[tuple[str, str], float] = {}

    def score(i: int, j: int) -> float:
        key = (reference[i], hypothesis[j])
        value = sim_cache.get(key)
        if value is None:
            ratio = _similar(*key)
            value = exact if ratio == 1.0 else (close if ratio >= 0.7 else mismatch)
            sim_cache[key] = value
        return value

    # DP with full back-pointers; sizes here are a few hundred words each.
    prev = [j * gap for j in range(m + 1)]
    back: list[bytearray] = [bytearray(m + 1)]
    for j in range(1, m + 1):
        back[0][j] = 2
    for i in range(1, n + 1):
        cur = [i * gap] + [0.0] * m
        row = bytearray(m + 1)
        row[0] = 1
        for j in range(1, m + 1):
            diag = prev[j - 1] + score(i - 1, j - 1)
            up = prev[j] + gap
            left = cur[j - 1] + gap
            if diag >= up and diag >= left:
                cur[j], row[j] = diag, 0
            elif up >= left:
                cur[j], row[j] = up, 1
            else:
                cur[j], row[j] = left, 2
        back.append(row)
        prev = cur

    result: list[int | None] = [None] * n
    i, j = n, m
    while i > 0 or j > 0:
        move = back[i][j]
        if i > 0 and j > 0 and move == 0:
            if score(i - 1, j - 1) > 0:
                result[i - 1] = j - 1
            i, j = i - 1, j - 1
        elif i > 0 and (move == 1 or j == 0):
            i -= 1
        else:
            j -= 1
    return result


@dataclass
class LineWindow:
    """Where to look for one lyric line."""

    index: int
    text: str
    words: list[str]
    start: float | None = None
    end: float | None = None
    anchored: bool = False
    matched: int = 0
    estimate: tuple[float, float] | None = field(default=None)  # unpadded guess


def windows_from_transcript(
    lines: Sequence[str],
    transcript_words: Sequence[dict[str, Any]],
    duration: float,
    *,
    pad: float = 0.6,
) -> tuple[list[LineWindow], float]:
    """Match pasted lines to transcript words and derive a rough window per line.

    Returns the windows and the fraction of lyric words that were matched. A line is
    *anchored* when at least one of its words matched a transcript word that has a time.
    """
    windows = [LineWindow(index=i, text=line, words=split_words(line)) for i, line in enumerate(lines)]
    reference: list[str] = []
    owner: list[tuple[int, int]] = []  # (line index, word index in line)
    for window in windows:
        for wi, word in enumerate(window.words):
            reference.append(normalize_word(word))
            owner.append((window.index, wi))

    timed = [w for w in transcript_words if w.get("start") is not None and w.get("end") is not None and normalize_word(str(w.get("text", "")))]
    hypothesis = [normalize_word(str(w["text"])) for w in timed]
    mapping = align_word_sequences(reference, hypothesis)
    matched_total = sum(1 for m in mapping if m is not None)
    match_fraction = matched_total / len(reference) if reference else 0.0

    # Typical seconds per word, for extrapolating from a matched word to the line edges.
    durations = sorted(max(0.05, float(w["end"]) - float(w["start"])) for w in timed) or [0.35]
    per_word = min(0.8, max(0.15, durations[len(durations) // 2] * 1.3))

    for ref_index, hyp_index in enumerate(mapping):
        if hyp_index is None:
            continue
        line_index, word_index = owner[ref_index]
        window = windows[line_index]
        word = timed[hyp_index]
        guess_start = float(word["start"]) - word_index * per_word
        guess_end = float(word["end"]) + (len(window.words) - 1 - word_index) * per_word
        if window.estimate is None:
            window.estimate = (guess_start, guess_end)
        else:
            # First matched word fixes the start; the last one fixes the end.
            window.estimate = (min(window.estimate[0], guess_start), guess_end)
        window.matched += 1
        window.anchored = True

    # Keep estimates in order and inside the song.
    last_end = 0.0
    for window in windows:
        if window.estimate is None:
            continue
        start, end = window.estimate
        start = max(start, 0.0)
        end = min(max(end, start + 0.2), duration)
        if start < last_end - 2.0:  # badly out of order: distrust this anchor
            window.estimate, window.anchored, window.matched = None, False, 0
            continue
        window.estimate = (start, end)
        last_end = max(last_end, end)

    _fill_unanchored(windows, duration, per_word)

    # Pad, but never past the neighbouring lines' estimates by more than the pad.
    for i, window in enumerate(windows):
        assert window.estimate is not None
        start, end = window.estimate
        lo = windows[i - 1].estimate[0] if i > 0 and windows[i - 1].estimate else 0.0  # type: ignore[index]
        hi = windows[i + 1].estimate[1] if i + 1 < len(windows) and windows[i + 1].estimate else duration  # type: ignore[index]
        window.start = max(0.0, lo, start - pad)
        window.end = min(duration, hi, end + pad)
        if window.end - window.start < 0.2:
            window.start = max(0.0, min(window.start, duration - 0.2))
            window.end = min(duration, window.start + 0.2)
    return windows, match_fraction


def _fill_unanchored(windows: list[LineWindow], duration: float, per_word: float) -> None:
    """Give lines with no anchor a slice of the gap between their anchored neighbours."""
    i = 0
    n = len(windows)
    while i < n:
        if windows[i].estimate is not None:
            i += 1
            continue
        j = i
        while j < n and windows[j].estimate is None:
            j += 1
        gap_start = windows[i - 1].estimate[1] if i > 0 else 0.0  # type: ignore[index]
        gap_end = windows[j].estimate[0] if j < n else duration  # type: ignore[index]
        if gap_end < gap_start:
            gap_end = gap_start
        weights = [max(1, len(w.words)) for w in windows[i:j]]
        total = float(sum(weights))
        wanted = total * per_word
        span = gap_end - gap_start
        # With no anchors at all (i == 0 and j == n) the lines are spread over the whole song.
        if span > wanted * 3 and (i > 0 or j < n):
            # A gap much longer than the lines need (an instrumental break is in it): keep
            # the lines together, after the previous confirmed line or before the first one.
            if i > 0:
                gap_end = min(gap_end, gap_start + wanted * 1.5)
            else:
                gap_start = max(0.0, gap_end - wanted * 1.5)
            span = gap_end - gap_start
        cursor = gap_start
        for window, weight in zip(windows[i:j], weights):
            share = span * weight / total if total else 0.0
            window.estimate = (cursor, cursor + share)
            window.anchored = False
            cursor += share
        i = j


# --------------------------------------------------------------------------- building lines


def spread_words(words: Sequence[str], start: float, end: float, confidence: float | None) -> list[dict[str, Any]]:
    """Evenly distribute words over a time span (used when nothing better is known)."""
    words = [w for w in words if w.strip()]
    if not words:
        return []
    end = max(end, start + 0.05 * len(words))
    weights = [max(1, len(normalize_word(w))) for w in words]
    total = float(sum(weights))
    out = []
    cursor = start
    for word, weight in zip(words, weights):
        share = (end - start) * weight / total
        out.append({"text": word, "start": cursor, "end": cursor + share * 0.92, "confidence": confidence})
        cursor += share
    return out


_SENTENCE_END = re.compile(r"[.!?…:;]+[\"')\]]*$")
_CLAUSE_END = re.compile(r"[,]+[\"')\]]*$")


def group_words_into_lines(
    words: Sequence[dict[str, Any]],
    *,
    max_chars: int = 42,
    max_words: int = 10,
    gap_break: float = 0.7,
    hard_breaks: Iterable[int] = (),
) -> list[list[dict[str, Any]]]:
    """Split a flat list of timed words into display lines for transcribed lyrics.

    A new line starts after a pause, after sentence punctuation, at a ``hard_breaks``
    word index, or when the line would get too long (preferring a comma to break at).
    """
    hard = set(hard_breaks)
    lines: list[list[dict[str, Any]]] = []
    current: list[dict[str, Any]] = []

    def length(items: list[dict[str, Any]]) -> int:
        return sum(len(str(w["text"])) for w in items) + max(0, len(items) - 1)

    for index, word in enumerate(words):
        if current:
            previous = current[-1]
            gap = float(word["start"]) - float(previous["end"])
            too_long = length(current) + 1 + len(str(word["text"])) > max_chars or len(current) >= max_words
            sentence_done = bool(_SENTENCE_END.search(str(previous["text"]))) and len(current) >= 2
            if index in hard or gap >= gap_break or sentence_done or too_long:
                if too_long and not (gap >= gap_break or sentence_done or index in hard):
                    # Prefer to break after the last comma in the second half of the line.
                    cut = None
                    for k in range(len(current) - 1, max(1, len(current) // 2) - 1, -1):
                        if _CLAUSE_END.search(str(current[k - 1]["text"])):
                            cut = k
                            break
                    if cut is not None and cut < len(current):
                        lines.append(current[:cut])
                        current = current[cut:]
                        current.append(word)
                        continue
                lines.append(current)
                current = []
        current.append(word)
    if current:
        lines.append(current)
    return lines


# --------------------------------------------------------------------------- repair

MIN_WORD_SEC = 0.04


def repair_lines(lines: Sequence[dict[str, Any]], duration: float) -> list[dict[str, Any]]:
    """Clamp and reorder timings so the result always satisfies the track contract.

    * every word has text, ``0 <= start <= end <= duration``
    * words inside a line are in order and do not overlap
    * lines are in order and do not overlap
    * ``line.start`` / ``line.end`` are the first word's start / last word's end
    * line ids are ``l1``, ``l2``, ... and unique

    Lines that end up with no words are dropped.
    """
    duration = max(float(duration), MIN_WORD_SEC)
    cleaned: list[dict[str, Any]] = []
    for line in lines:
        words = []
        for word in line.get("words") or []:
            text = re.sub(r"\s+", " ", str(word.get("text", ""))).strip()
            if not text:
                continue
            start, end = word.get("start"), word.get("end")
            if start is None or end is None or start != start or end != end:
                continue
            confidence = word.get("confidence")
            if confidence is not None:
                confidence = confidence if confidence == confidence else None
            if confidence is not None:
                confidence = round(min(1.0, max(0.0, float(confidence))), 3)
            words.append({"text": text, "start": float(start), "end": float(end), "confidence": confidence})
        if words:
            cleaned.append({"text": str(line.get("text") or " ".join(w["text"] for w in words)).strip(), "words": words})

    # Lines in time order (stable for equal starts).
    cleaned.sort(key=lambda item: item["words"][0]["start"])

    out: list[dict[str, Any]] = []
    cursor = 0.0
    for line in cleaned:
        words = line["words"]
        # No room left before the end of the song: squeeze the remaining lines in.
        if cursor > duration - MIN_WORD_SEC * len(words):
            cursor = max(0.0, duration - MIN_WORD_SEC * len(words))
            if out and out[-1]["end"] > cursor:
                # Cannot fit: drop this line rather than break the ordering rules.
                continue
        fixed = []
        for index, word in enumerate(words):
            remaining = len(words) - index - 1
            latest_start = duration - MIN_WORD_SEC * (remaining + 1)
            start = min(max(word["start"], cursor, 0.0), max(latest_start, cursor))
            end = max(word["end"], start + MIN_WORD_SEC)
            end = min(end, duration - MIN_WORD_SEC * remaining)
            if end < start:
                end = start
            fixed.append({"text": word["text"], "start": round(start, 3), "end": round(end, 3), "confidence": word["confidence"]})
            cursor = end
        # Rounding must not reintroduce overlaps.
        for index in range(1, len(fixed)):
            if fixed[index]["start"] < fixed[index - 1]["end"]:
                fixed[index]["start"] = fixed[index - 1]["end"]
            if fixed[index]["end"] < fixed[index]["start"]:
                fixed[index]["end"] = fixed[index]["start"]
        if out and fixed[0]["start"] < out[-1]["end"]:
            fixed[0]["start"] = out[-1]["end"]
            if fixed[0]["end"] < fixed[0]["start"]:
                fixed[0]["end"] = fixed[0]["start"]
            for index in range(1, len(fixed)):
                if fixed[index]["start"] < fixed[index - 1]["end"]:
                    fixed[index]["start"] = fixed[index - 1]["end"]
                if fixed[index]["end"] < fixed[index]["start"]:
                    fixed[index]["end"] = fixed[index]["start"]
        cursor = fixed[-1]["end"]
        out.append(
            {
                "id": f"l{len(out) + 1}",
                "start": fixed[0]["start"],
                "end": fixed[-1]["end"],
                "text": line["text"],
                "words": fixed,
            }
        )
    return out


def check_lines(lines: Sequence[dict[str, Any]], duration: float, tolerance: float = 1e-3) -> list[str]:
    """The contract's ordering rules, as a list of problems (empty = fine)."""
    problems: list[str] = []
    previous_end = 0.0
    seen: set[str] = set()
    for li, line in enumerate(lines):
        if line["id"] in seen:
            problems.append(f"line {li}: duplicate id")
        seen.add(line["id"])
        words = line["words"]
        if not words:
            problems.append(f"line {li}: no words")
            continue
        if abs(line["start"] - words[0]["start"]) > tolerance or abs(line["end"] - words[-1]["end"]) > tolerance:
            problems.append(f"line {li}: start/end do not match its words")
        if line["start"] + tolerance < previous_end:
            problems.append(f"line {li}: overlaps the previous line")
        if line["end"] > duration + 0.05:
            problems.append(f"line {li}: ends after the track")
        previous_end = line["end"]
        word_end = line["start"]
        for wi, word in enumerate(words):
            if word["end"] < word["start"] or word["start"] + tolerance < word_end or word["start"] < 0:
                problems.append(f"line {li} word {wi}: bad timing")
            word_end = word["end"]
            if not str(word["text"]).strip():
                problems.append(f"line {li} word {wi}: empty text")
    return problems


# --------------------------------------------------------------------------- confidence


def summarize_confidence(lines: Sequence[dict[str, Any]], *, low: float = 0.25) -> dict[str, float]:
    """Word count, mean confidence, and the share of words that are weak (unknown or under ``low``)."""
    scores = [w["confidence"] for line in lines for w in line["words"] if w.get("confidence") is not None]
    count = sum(len(line["words"]) for line in lines)
    if not count:
        return {"words": 0, "mean": 0.0, "lowFraction": 1.0}
    mean = sum(scores) / len(scores) if scores else 0.0
    weak = sum(1 for line in lines for w in line["words"] if w.get("confidence") is None or w["confidence"] < low)
    return {"words": count, "mean": round(mean, 3), "lowFraction": round(weak / count, 3)}


def decide_status(lines: Sequence[dict[str, Any]], *, min_mean: float = 0.5, max_low_fraction: float = 0.25, low: float = 0.25) -> str:
    """``aligned`` when the timing can be trusted, ``needs_review`` when it should be checked, ``none`` when empty."""
    if not lines:
        return "none"
    summary = summarize_confidence(lines, low=low)
    if summary["mean"] >= min_mean and summary["lowFraction"] <= max_low_fraction:
        return "aligned"
    return "needs_review"

"""Stage ``lyrics``: word-timed lyrics for the lead vocal.

Where the words come from:

* ``lyricsText`` given          -> those lines (source ``provided``)
* ``useLrclib`` and a hit       -> LRCLIB lines (source ``lrclib``), synced or plain
* otherwise                     -> Whisper transcription of the lead vocal (source ``transcribed``)

How they are timed (always one line at a time, see ``align.py``):

* synced lines         -> (LRCLIB, or ``syncedLines`` tapped in the editor) each line's start gives a
                          padded window up to the next line's start; words are aligned inside it
* pasted / plain lines -> transcribe, match the transcript to the lines word by word to get
                          rough windows, align each line inside its window; lines without an
                          anchor are interpolated between their neighbours with low confidence,
                          over the time the lead vocal is sounding and never faster than a
                          plausible rate (weak anchors that would cause a squeeze are dropped,
                          see ``karaoke_stagekit.lyrics_gaps``);
                          if matching fails badly, the whole text is aligned against the whole
                          song in one pass (chunked emissions)
* transcription        -> each Whisper segment is aligned, then words are grouped into lines

Parameters (JSON)::

    { "stage": "lyrics", "attempt": 1, "input": "<lead vocal wav/flac>", "output": "<lyrics.json>",
      "modelsDir": "...", "language": "en" | null, "lyricsText": "..." | null, "useLrclib": false,
      "syncedLines": [{"text": "...", "start": 12.3}, ...] | null   (hand-set starts; win over the rest),
      "title": "...", "artist": "...", "durationSec": 215.3,
      "whisperModel": "large-v3", "computeType": "int8", "batchSize": 2, "device": "cuda" | "cpu" }

``KARAOKE_LRCLIB_STUB`` (a JSON file ``{"status": 200, "body": {...}}``) replaces the network
call to LRCLIB; ``KARAOKE_LRCLIB_URL`` replaces its base address.
"""
from __future__ import annotations

import gc
import json
import math
import os
import re
import time
import warnings
from pathlib import Path
from typing import Any

from karaoke_stagekit import lrclib
from karaoke_stagekit.lyrics_gaps import (
    Side,
    VoiceActivity,
    is_weak_anchor,
    place_run,
    plausible_aligned_line,
    run_fits,
    seconds_needed,
    voiced_seconds,
)
from karaoke_stagekit.lyrics_text import (
    decide_status,
    group_words_into_lines,
    parse_lyrics_text,
    repair_lines,
    split_words,
    spread_words,
    summarize_confidence,
    windows_from_transcript,
)
from karaoke_stagekit.proto import StageFailure, StageIO, looks_like_oom, run_stage_main

SAMPLE_RATE = 16000
ACTIVITY_FRAME_SEC = 0.05  # voice-activity frames for placing unconfirmed lines
SILENCE_RMS = 3e-4  # about -70 dBFS: nothing to transcribe
MATCH_FAILED_BELOW = 0.25  # fraction of lyric words found in the transcript
ACCEPT_UNANCHORED_SCORE = 0.5
INTERPOLATED_CONFIDENCE = 0.1
LRC_PAD_BEFORE = 0.6
LRC_PAD_AFTER = 0.4
# A status of "aligned" needs at least this mean word confidence and at most this share of
# weak words (confidence under LOW_CONFIDENCE). Measured on synthetic speech: right words
# score about 1.0, wrong words 0.0-0.4. Real singing will sit lower; tune on real songs.
STATUS_MIN_MEAN = 0.5
STATUS_MAX_LOW_FRACTION = 0.25
LOW_CONFIDENCE = 0.25


# --------------------------------------------------------------------------- helpers


def _download_failure(exc: BaseException) -> bool:
    text = f"{type(exc).__name__}: {exc}".lower()
    markers = (
        "localentrynotfound",
        "local_files_only",
        "cannot find the requested files",
        "couldn't connect",
        "connection error",
        "connectionerror",
        "max retries exceeded",
        "offline mode",
        "outgoing traffic has been disabled",
        "name resolution",
        "getaddrinfo",
        "timed out",
        "urlopen error",
        "could not be found in huggingface",
        "404 client error",
        "repository not found",
    )
    return any(marker in text for marker in markers)


def _lrclib_fetch_from_stub(path: str) -> lrclib.Fetch:
    def fetch(url: str, headers: dict[str, str], timeout: float) -> tuple[int, bytes]:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        log = data.get("log")
        if log:
            with open(log, "a", encoding="utf-8") as handle:
                handle.write(json.dumps({"url": url, "headers": headers}) + "\n")
        body = data.get("body")
        raw = body.encode("utf-8") if isinstance(body, str) else json.dumps(body).encode("utf-8")
        return int(data.get("status", 200)), raw

    return fetch


def find_lyrics_online(params: dict[str, Any], io: StageIO, duration: float) -> lrclib.LrclibLyrics | None:
    """LRCLIB lookup (opt-in). Emits LRCLIB_MISS and returns None when there is nothing usable."""
    stub = os.environ.get("KARAOKE_LRCLIB_STUB")
    fetch = _lrclib_fetch_from_stub(stub) if stub else None
    base = os.environ.get("KARAOKE_LRCLIB_URL") or lrclib.DEFAULT_BASE_URL
    title, artist = params.get("title"), params.get("artist")
    if not title:
        io.warning("LRCLIB_MISS", "Online lyrics could not be looked up because the song has no title. The lyrics were worked out by listening instead.")
        return None
    try:
        found = lrclib.lookup(title, artist, duration, base_url=base, fetch=fetch)
    except lrclib.LrclibError as exc:
        io.log(f"LRCLIB lookup failed: {exc}")
        io.warning("LRCLIB_MISS", "The online lyrics service could not be reached. The lyrics were worked out by listening to the song instead.")
        return None
    if found is None or not found.has_text:
        io.warning("LRCLIB_MISS", "No lyrics were found online for this song. They were worked out by listening to the song instead.")
        return None
    return found


def _word(text: str, start: float, end: float, confidence: float | None) -> dict[str, Any]:
    return {"text": text, "start": float(start), "end": float(end), "confidence": confidence}


def _tidy_transcribed(word: str) -> str:
    """Whisper writes prose; lyrics do not end in full stops."""
    word = word.strip()
    if word.endswith(".") and not word.endswith(".."):
        word = word[:-1]
    return word


# --------------------------------------------------------------------------- timing strategies


def time_words_in_window(aligner: Any, words: list[str], start: float, end: float) -> tuple[list[dict[str, Any]] | None, float]:
    """Align ``words`` inside a window. Returns (timed words, mean score) or (None, 0)."""
    if aligner is None or not words or end - start < 0.1:
        return None, 0.0
    timings = aligner.align_words(words, start, end)
    if timings is None:
        return None, 0.0
    scores = [t.score for t in timings if t is not None]
    if not scores:
        return None, 0.0
    out: list[dict[str, Any]] = []
    for index, (word, timing) in enumerate(zip(words, timings)):
        if timing is not None:
            out.append(_word(word, timing.start, timing.end, round(timing.score, 3)))
            continue
        # A word with nothing alignable (digits only, symbols): squeeze it between its neighbours.
        before = next((t for t in reversed(timings[:index]) if t is not None), None)
        after = next((t for t in timings[index + 1 :] if t is not None), None)
        lo = before.end if before else start
        hi = after.start if after else end
        out.append(_word(word, lo, max(lo, hi), 0.2))
    return out, sum(scores) / len(scores)


def time_transcript(aligner: Any, segments: list[dict[str, Any]], duration: float) -> tuple[list[dict[str, Any]], list[int]]:
    """Word timings for Whisper's own text. Returns (flat words, indices where a segment starts)."""
    words: list[dict[str, Any]] = []
    breaks: list[int] = []
    for segment in segments:
        tokens = split_words(str(segment.get("text") or ""))
        if not tokens:
            continue
        start = max(0.0, float(segment["start"]) - 0.1)
        end = min(duration, float(segment["end"]) + 0.2)
        timed, _ = time_words_in_window(aligner, tokens, start, end)
        if timed is None:
            timed = spread_words(tokens, float(segment["start"]), float(segment["end"]), 0.3)
        breaks.append(len(words))
        words.extend(timed)
    return words, breaks


def place_unconfirmed_run(
    aligner: Any,
    run: list[Any],
    gap_start: float,
    gap_end: float,
    activity: VoiceActivity | None,
    side: Side | None,
) -> list[list[dict[str, Any]]]:
    """Time a run of unconfirmed lines inside ``[gap_start, gap_end]``.

    The run is first aligned as one piece of text against the whole gap: a line that scores
    well there, at a plausible rate, is kept (with capped confidence). The other lines are
    spread over the voiced time between the kept lines (``place_run``) with low confidence.
    A kept line that would squeeze the guessed lines before it is not kept after all.
    """
    words = [word for w in run for word in w.words]
    search_from = max(0.0, gap_start - 0.05)
    joint, _ = time_words_in_window(aligner, words, search_from, max(gap_end, search_from)) if words else (None, 0.0)
    found: dict[int, list[dict[str, Any]]] = {}
    offset = 0
    for k, w in enumerate(run):
        count = len(w.words)
        part = joint[offset : offset + count] if joint is not None else None
        offset += count
        scores = [x["confidence"] for x in part if x["confidence"] is not None] if part else []
        if (
            part
            and scores
            and sum(scores) / len(scores) >= ACCEPT_UNANCHORED_SCORE
            and float(part[0]["start"]) >= gap_start - 0.05
            and float(part[-1]["end"]) <= gap_end + 0.05
            and plausible_aligned_line(part)
        ):
            for word in part:  # fits well, but nothing in the transcript confirmed the place
                word["confidence"] = min(word["confidence"] or 0.0, 0.6)
            found[k] = part

    out: list[list[dict[str, Any]]] = [[] for _ in run]
    pending: list[int] = []
    cursor = gap_start
    placed_any = False

    def flush(until: float, last: bool) -> None:
        nonlocal cursor
        if not pending:
            return
        if last:
            sub_side = "start" if placed_any else side
        else:
            sub_side = "start" if placed_any or side == "start" else "end"
        parts = place_run([run[k].words for k in pending], cursor, until, activity, confidence=INTERPOLATED_CONFIDENCE, side=sub_side)
        for k, part in zip(pending, parts):
            out[k] = part
        pending.clear()

    for k in range(len(run)):
        part = found.get(k)
        if part is not None:
            first = float(part[0]["start"])
            n_pending = sum(len(run[j].words) for j in pending)
            if first >= cursor - 0.05 and run_fits(n_pending, cursor, first, activity):
                flush(first, last=False)
                out[k] = part
                cursor = max(cursor, float(part[-1]["end"]))
                placed_any = True
                continue
        pending.append(k)
    flush(gap_end, last=True)
    return out


def time_lines_from_windows(
    aligner: Any,
    windows: list[Any],
    duration: float,
    io: StageIO,
    span: tuple[float, float],
    activity: VoiceActivity | None = None,
) -> list[dict[str, Any]]:
    """Pasted lyrics: align each line inside its rough window, in order.

    A line the transcript confirmed (*anchored*) is aligned inside its own padded window.
    A run of lines the transcript did not confirm is placed in the whole stretch between
    the confirmed lines around it (``place_unconfirmed_run``). Guessed words never go
    faster than ``MAX_INTERPOLATED_WPS``: when a run does not fit before the next confirmed
    line at that rate and that line is weak (``is_weak_anchor``), the line joins the run and
    the stretch is extended to the next trustworthy line or the end of the song. An
    anchored line the aligner cannot time at all is unconfirmed too.

    ``activity`` (the lead vocal's voice activity) decides where in a stretch guessed words
    go; without it the whole stretch counts as sung.
    """
    lines: list[dict[str, Any]] = []
    cursor = 0.0
    total = max(1, len(windows))
    demoted: set[int] = set()

    def place_by_estimate(window: Any, not_before: float, not_after: float) -> list[dict[str, Any]]:
        estimate = window.estimate or (not_before, not_after)
        minimum = seconds_needed(len(window.words))
        lo = min(max(float(estimate[0]), not_before), max(not_before, not_after - minimum))
        hi = max(min(float(estimate[1]), not_after), lo + minimum)
        return spread_words(window.words, lo, min(hi, duration), INTERPOLATED_CONFIDENCE)

    def align_anchor(window: Any, not_before: float) -> tuple[list[dict[str, Any]] | None, float]:
        """The anchored line's own alignment, or (None, 0) when the aligner cannot time it."""
        lo = max(float(window.start), not_before - 0.05)
        hi = max(float(window.end), lo)
        timed, score = time_words_in_window(aligner, window.words, lo, hi)
        if timed is None or score < 0.05:
            return None, 0.0
        return timed, score

    def unconfirmed(i: int) -> bool:
        return not windows[i].anchored or i in demoted

    def commit(window: Any, timed: list[dict[str, Any]]) -> None:
        nonlocal cursor
        if timed:
            cursor = max(cursor, float(timed[-1]["end"]))
            lines.append({"text": window.text, "words": timed})

    index = 0
    n = len(windows)
    while index < n:
        window = windows[index]
        if not unconfirmed(index):
            timed, _ = align_anchor(window, cursor)
            if timed is None and aligner is not None:
                demoted.add(index)  # nothing to time it by: it joins the unconfirmed lines
                continue
            commit(window, timed or place_by_estimate(window, cursor, duration))
            index += 1
            io.progress(span[0] + (span[1] - span[0]) * index / total, f"timing line {index} of {total}")
            continue

        # A run of unconfirmed lines, up to the next confirmed line that can hold it back.
        gap_start = cursor
        stop = index
        while stop < n and unconfirmed(stop):
            stop += 1
        next_timed: list[dict[str, Any]] | None = None
        while stop < n:
            candidate = windows[stop]
            timed, score = align_anchor(candidate, cursor)
            if timed is None and aligner is None:
                timed, score = place_by_estimate(candidate, cursor, duration), 0.0
            run_words = sum(len(windows[i].words) for i in range(index, stop))
            if timed is not None:
                anchor_start = float(timed[0]["start"])
                weak = is_weak_anchor(len(candidate.words), score, int(getattr(candidate, "matched", 0) or 0))
                if run_fits(run_words, gap_start, anchor_start, activity) or not weak:
                    next_timed = timed
                    break
                io.log(
                    f"line {stop + 1}: weak anchor at {anchor_start:.1f} s (words={len(candidate.words)}, "
                    f"matched={candidate.matched}, score={score:.2f}) would squeeze {run_words} guessed words "
                    f"into {voiced_seconds(activity, gap_start, anchor_start):.1f} s of singing: treated as unconfirmed"
                )
            demoted.add(stop)
            stop += 1
            while stop < n and unconfirmed(stop):
                stop += 1
        gap_end = float(next_timed[0]["start"]) if next_timed else duration
        run = windows[index:stop]
        has_before, has_after = bool(lines), next_timed is not None
        side: Side | None = "start" if has_before else ("end" if has_after else None)
        run_words = sum(len(w.words) for w in run)
        io.log(
            f"lines {index + 1}-{stop}: {run_words} unconfirmed words in {gap_start:.1f}-{gap_end:.1f} s "
            f"({voiced_seconds(activity, gap_start, gap_end):.1f} s of singing)"
        )
        for w, timed in zip(run, place_unconfirmed_run(aligner, run, gap_start, gap_end, activity, side)):
            commit(w, timed)
        index = stop
        if next_timed is not None:
            commit(windows[stop], next_timed)
            index = stop + 1
        io.progress(span[0] + (span[1] - span[0]) * index / total, f"timing line {index} of {total}")
    return lines


def time_lines_globally(aligner: Any, line_texts: list[str], duration: float) -> list[dict[str, Any]] | None:
    """Fallback: align the complete lyrics against the complete song in one pass."""
    if aligner is None:
        return None
    all_words: list[str] = []
    owners: list[int] = []
    for index, text in enumerate(line_texts):
        for word in split_words(text):
            all_words.append(word)
            owners.append(index)
    timings = aligner.align_words(all_words, 0.0, duration)
    if timings is None:
        return None
    lines: list[dict[str, Any]] = [{"text": text, "words": []} for text in line_texts]
    previous_end = 0.0
    for word, owner, timing in zip(all_words, owners, timings):
        if timing is None:
            lines[owner]["words"].append(_word(word, previous_end, previous_end, 0.2))
            continue
        lines[owner]["words"].append(_word(word, timing.start, timing.end, round(timing.score, 3)))
        previous_end = timing.end
    return [line for line in lines if line["words"]]


def time_lines_from_lrc(aligner: Any, synced: list[tuple[float, str]], duration: float, io: StageIO, span: tuple[float, float]) -> list[dict[str, Any]]:
    """Synced lines (LRCLIB, or starts tapped in the editor): the line timestamp gives the window."""
    lines: list[dict[str, Any]] = []
    cursor = 0.0
    total = max(1, len(synced))
    for index, (line_start, text) in enumerate(synced):
        words = split_words(text)
        if not words or line_start >= duration:
            continue
        next_start = synced[index + 1][0] if index + 1 < len(synced) else duration
        natural_end = line_start + max(2.5, 0.9 * len(words) + 1.5)
        lo = max(0.0, cursor - 0.05, line_start - LRC_PAD_BEFORE)
        if next_start - line_start > 20:
            # An instrumental break follows: do not search all of it.
            hi = min(duration, natural_end)
        else:
            hi = min(duration, max(next_start + LRC_PAD_AFTER, line_start + 1.0))
        timed, score = time_words_in_window(aligner, words, lo, hi)
        if timed is None or score < 0.15:
            # Keep the line where LRCLIB says it starts and spread the words.
            end = min(next_start - 0.05, line_start + 0.45 * len(words) + 0.3, duration)
            timed = spread_words(words, max(line_start, cursor), max(end, line_start + 0.1), 0.3)
        if timed:
            cursor = max(cursor, float(timed[-1]["end"]))
            lines.append({"text": text, "words": timed})
        io.progress(span[0] + (span[1] - span[0]) * (index + 1) / total, f"timing line {index + 1} of {total}")
    return lines


def voice_activity(audio: Any) -> VoiceActivity:
    """Where the lead vocal (16 kHz mono float array) is sounding, in ACTIVITY_FRAME_SEC frames."""
    import numpy as np

    frame = int(ACTIVITY_FRAME_SEC * SAMPLE_RATE)
    count = len(audio) // frame
    if count == 0:
        return VoiceActivity(ACTIVITY_FRAME_SEC, ())
    blocks = np.asarray(audio[: count * frame], dtype=np.float64).reshape(count, frame)
    levels = np.sqrt(np.mean(np.square(blocks), axis=1))
    return VoiceActivity.from_levels(levels.tolist(), ACTIVITY_FRAME_SEC)


# --------------------------------------------------------------------------- models


def load_whisper(params: dict[str, Any], language: str | None, offline: bool) -> Any:
    import whisperx

    name = params.get("whisperModel") or "large-v3"
    device = params.get("device") or "cuda"
    compute_type = params.get("computeType") or "int8"
    if "16" in compute_type:
        raise StageFailure("INTERNAL", "Half precision is not allowed on this graphics card.")
    try:
        return whisperx.load_model(
            name,
            device,
            compute_type=compute_type,
            language=language,
            vad_method="pyannote",
            local_files_only=offline,
            threads=max(1, min(6, (os.cpu_count() or 4) - 1)),
        )
    except Exception as exc:  # noqa: BLE001
        if looks_like_oom(f"{type(exc).__name__}: {exc}"):
            raise
        if _download_failure(exc):
            raise StageFailure(
                "MODEL_DOWNLOAD_FAILED",
                f"The speech model '{name}' is not on this computer yet and could not be downloaded. Check the internet connection and try again.",
                retryable=True,
            ) from exc
        raise


def detect_language(model: Any, audio: Any) -> str:
    """Whisper language detection on the first 30 seconds that actually contain singing."""
    import numpy as np

    window = 30 * SAMPLE_RATE
    level = np.abs(audio)
    loud = np.flatnonzero(level > max(0.02, 0.1 * float(level.max(initial=0.0))))
    start = max(0, int(loud[0]) - SAMPLE_RATE // 2) if loud.size else 0
    start = min(start, max(0, len(audio) - window))
    return str(model.detect_language(audio[start : start + window]))


# --------------------------------------------------------------------------- stage


def run(params: dict[str, Any], io: StageIO) -> dict[str, Any]:
    device = params.get("device") or "cuda"
    offline = os.environ.get("HF_HUB_OFFLINE") == "1"
    started = time.perf_counter()
    warnings.filterwarnings("ignore")

    import numpy as np
    import torch

    if device == "cuda" and not torch.cuda.is_available():
        raise StageFailure("GPU_UNAVAILABLE", "The graphics card could not be used for the lyrics. Run the pipeline 'doctor' command for details.")

    from whisperx.audio import load_audio

    from .align import load_aligner

    input_path = Path(params["input"])
    output_path = Path(params["output"])
    language = (params.get("language") or "").strip().lower() or None

    io.progress(0.02, "reading the lead vocal", force=True)
    audio = load_audio(str(input_path))
    duration = len(audio) / SAMPLE_RATE
    timings: dict[str, float] = {}
    models: dict[str, str] = {}
    model_keys: list[str] = []
    stats: dict[str, Any] = {}

    def finish(status: str, source: str, lines: list[dict[str, Any]], mode: str) -> dict[str, Any]:
        lines = repair_lines(lines, duration)
        if not lines:
            status, source = "none", "none"
        elif status != "none":
            status = decide_status(lines, min_mean=STATUS_MIN_MEAN, max_low_fraction=STATUS_MAX_LOW_FRACTION, low=LOW_CONFIDENCE)
            if stats.get("forcedReview"):
                status = "needs_review"
        summary = summarize_confidence(lines, low=LOW_CONFIDENCE)
        if status == "needs_review":
            io.warning("ALIGNMENT_LOW_CONFIDENCE", "The timing of the lyrics may be off in places. Check it in the lyric editor.")
        data = {"status": status, "source": source, "language": language, "lines": lines, "models": models, "mode": mode, "confidence": summary}
        tmp = output_path.with_name(output_path.name + ".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
        os.replace(tmp, output_path)
        io.progress(1.0, None, force=True)
        vram = round(torch.cuda.max_memory_reserved() / 2**20, 1) if device == "cuda" else None
        return {
            "status": status,
            "source": source,
            "language": language,
            "mode": mode,
            "lines": len(lines),
            "words": summary["words"],
            "meanConfidence": summary["mean"],
            "lowFraction": summary["lowFraction"],
            "models": models,
            "modelKeys": model_keys,
            "device": device,
            "torchPeakReservedMb": vram,
            "seconds": round(time.perf_counter() - started, 2),
            "timings": timings,
            **stats,
        }

    rms = float(np.sqrt(np.mean(np.square(audio, dtype=np.float64)))) if len(audio) else 0.0
    if duration < 0.5 or rms < SILENCE_RMS:
        io.warning("NO_VOCALS_DETECTED", "No singing was found in this song, so it has no lyrics.")
        return finish("none", "none", [], "silent")

    # ---- where the words come from
    provided = parse_lyrics_text(params.get("lyricsText"))
    synced: list[tuple[float, str]] = []
    source = "provided" if provided else "transcribed"
    synced_mode = "lrclib-synced"
    manual = params.get("syncedLines") or []
    if manual:
        # Line starts set by hand in the editor: keep every line where it was tapped, time its words.
        synced = [(max(0.0, float(line["start"])), str(line["text"]).strip()) for line in manual]
        synced = [(start, text) for start, text in synced if text and start < duration]
        source, synced_mode, provided = "provided", "manual-starts", []
        stats["manualLines"] = len(synced)
    if not synced and not provided and params.get("useLrclib"):
        found = find_lyrics_online(params, io, duration)
        if found is not None:
            source = "lrclib"
            close_enough = found.duration is None or abs(found.duration - duration) <= 3.0
            if found.synced and close_enough:
                synced = [(t, text) for t, text in found.synced if t < duration]
            if not synced:
                # Plain text, or timestamps made for a different cut of the song: treat as pasted lyrics.
                provided = found.plain or [text for _, text in found.synced]
            if not synced and not provided:
                source = "transcribed"

    need_transcript = not synced
    segments: list[dict[str, Any]] = []

    # ---- Whisper (only when its text or its language guess is needed)
    if need_transcript or language is None:
        io.progress(0.05, "loading the speech model", force=True)
        t0 = time.perf_counter()
        whisper = load_whisper(params, language, offline)
        timings["whisperLoad"] = round(time.perf_counter() - t0, 2)
        whisper_name = str(params.get("whisperModel") or "large-v3")
        models["lyrics"] = f"whisper {whisper_name} ({params.get('computeType') or 'int8'}, {device})"
        model_keys.append(f"whisper/{whisper_name}")
        if language is None:
            language = detect_language(whisper, audio)
            io.log(f"detected language: {language}")
        if need_transcript:
            io.progress(0.25, "listening to the lyrics", force=True)
            t0 = time.perf_counter()
            batch = int(params.get("batchSize") or 1)
            result = whisper.transcribe(
                audio,
                batch_size=batch,
                language=language,
                progress_callback=lambda pct: io.progress(0.25 + 0.35 * float(pct) / 100.0, "listening to the lyrics"),
            )
            segments = [s for s in result.get("segments") or [] if str(s.get("text") or "").strip()]
            timings["transcribe"] = round(time.perf_counter() - t0, 2)
            stats["segments"] = len(segments)
        # Give the memory back before the alignment model is loaded.
        del whisper
        gc.collect()
        if device == "cuda":
            torch.cuda.empty_cache()

    # ---- alignment model
    aligner = None
    io.progress(0.62, "loading the timing model", force=True)
    t0 = time.perf_counter()
    try:
        aligner = load_aligner(language, device, offline=offline)
    except ValueError as exc:
        if _download_failure(exc) and "no alignment model" not in str(exc):
            raise StageFailure(
                "MODEL_DOWNLOAD_FAILED",
                f"The timing model for this language ({language}) is not on this computer yet and could not be downloaded. Check the internet connection and try again.",
                retryable=True,
            ) from exc
        io.log(f"no alignment model for language {language!r}: word timing will be approximate")
        stats["forcedReview"] = True
    except Exception as exc:  # noqa: BLE001
        if looks_like_oom(f"{type(exc).__name__}: {exc}"):
            raise
        if _download_failure(exc):
            raise StageFailure(
                "MODEL_DOWNLOAD_FAILED",
                f"The timing model for this language ({language}) is not on this computer yet and could not be downloaded. Check the internet connection and try again.",
                retryable=True,
            ) from exc
        raise
    if aligner is not None:
        models["align"] = aligner.model_name
        model_keys.append(f"align/{language}")
        aligner.compute_emissions(audio, progress=lambda f: io.progress(0.64 + 0.08 * f, "preparing the timing"))
        timings["alignPrepare"] = round(time.perf_counter() - t0, 2)

    t0 = time.perf_counter()
    span = (0.74, 0.97)

    # ---- timing
    if synced:
        lines = time_lines_from_lrc(aligner, synced, duration, io, span)
        timings["align"] = round(time.perf_counter() - t0, 2)
        return finish("aligned", source, lines, synced_mode)

    transcript_words, breaks = time_transcript(aligner, segments, duration)
    stats["transcriptWords"] = len(transcript_words)

    if provided:
        windows, match_fraction = windows_from_transcript(provided, transcript_words, duration)
        stats["matchFraction"] = round(match_fraction, 3)
        mode = "provided-windows"
        lines: list[dict[str, Any]] | None = None
        if match_fraction < MATCH_FAILED_BELOW:
            io.log(f"only {match_fraction:.0%} of the lyric words were found in the transcript: aligning the whole text against the whole song")
            lines = time_lines_globally(aligner, provided, duration)
            mode = "provided-global"
            stats["forcedReview"] = True
            if lines is None:
                # Not even that worked: spread the lines over the rough windows.
                lines = [{"text": w.text, "words": spread_words(w.words, w.estimate[0], w.estimate[1], INTERPOLATED_CONFIDENCE)} for w in windows if w.estimate]
                mode = "provided-spread"
        else:
            lines = time_lines_from_windows(aligner, windows, duration, io, span, voice_activity(audio))
        timings["align"] = round(time.perf_counter() - t0, 2)
        if not lines:
            io.warning("ALIGNMENT_FAILED", "The lyrics could not be timed to the song. It will play without lyrics; you can time them in the lyric editor.")
            return finish("none", "none", [], mode)
        return finish("aligned", source, lines, mode)

    # ---- transcription only
    if not transcript_words:
        io.warning("ALIGNMENT_FAILED", "No words could be made out in this song, so it has no lyrics. You can add them in the lyric editor.")
        return finish("none", "none", [], "transcribed")
    for word in transcript_words:
        word["text"] = _tidy_transcribed(str(word["text"]))
    grouped = group_words_into_lines([w for w in transcript_words if w["text"]], hard_breaks=breaks)
    lines = [{"text": " ".join(str(w["text"]) for w in group), "words": group} for group in grouped]
    timings["align"] = round(time.perf_counter() - t0, 2)
    return finish("aligned", "transcribed", lines, "transcribed")


if __name__ == "__main__":
    raise SystemExit(run_stage_main(run))

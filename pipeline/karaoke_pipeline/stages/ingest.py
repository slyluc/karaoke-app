"""Stage ``ingest``: an uploaded file or a YouTube link -> ``work/source.wav`` (44.1 kHz stereo).

Also writes ``work/ingest.json`` with the title, artist, duration and source details, and
``work/thumbnail.jpg`` when a cover image is available.

YouTube downloads go through the yt-dlp command line (``python -m yt_dlp`` in this light
environment). ``KARAOKE_YTDLP_CMD`` (a JSON list) replaces that command; the tests use it
to stub yt-dlp, so no test ever talks to YouTube.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import urllib.parse
from pathlib import Path
from typing import Any

from karaoke_stagekit.proto import StageFailure, StageIO, run_stage_main

SAMPLE_RATE = 44100
MIN_DURATION_SEC = 1.0
_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
_PRIORITY = getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0) | _NO_WINDOW

YOUTUBE_HOSTS = {
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
    "www.youtu.be",
    "youtube-nocookie.com",
    "www.youtube-nocookie.com",
}
_VIDEO_ID = re.compile(r"^[A-Za-z0-9_-]{11}$")


# --------------------------------------------------------------------------- YouTube URL handling


def parse_youtube_url(url: str) -> str:
    """Return the 11-character video id of a single-video YouTube link.

    Raises ``StageFailure(INVALID_URL)`` with a message for the singer otherwise.
    """
    text = (url or "").strip()
    if not text:
        raise StageFailure("INVALID_URL", "No link was given. Paste the link of a YouTube video.")
    if "://" not in text:
        text = "https://" + text
    try:
        parsed = urllib.parse.urlsplit(text)
    except ValueError as exc:
        raise StageFailure("INVALID_URL", "That link could not be read. Copy the video link from YouTube again.") from exc
    host = (parsed.hostname or "").lower()
    if parsed.scheme not in ("http", "https") or host not in YOUTUBE_HOSTS:
        raise StageFailure("INVALID_URL", "That is not a YouTube link. Paste the link of a single YouTube video.")

    query = urllib.parse.parse_qs(parsed.query)
    parts = [p for p in parsed.path.split("/") if p]
    video_id: str | None = None
    if host.endswith("youtu.be"):
        video_id = parts[0] if parts else None
    elif parts and parts[0] == "watch":
        video_id = (query.get("v") or [None])[0]
    elif len(parts) >= 2 and parts[0] in ("shorts", "embed", "live", "v"):
        video_id = parts[1]
    elif parts and parts[0] == "playlist":
        raise StageFailure("INVALID_URL", "That link is a playlist. Open one song and paste the link of that single video.")
    elif not parts and "v" in query:
        video_id = query["v"][0]

    if not video_id or not _VIDEO_ID.match(video_id):
        if "list" in query:
            raise StageFailure("INVALID_URL", "That link is a playlist. Open one song and paste the link of that single video.")
        raise StageFailure("INVALID_URL", "That link does not point to a single YouTube video. Open the video and copy its link.")
    return video_id


def canonical_youtube_url(video_id: str) -> str:
    return f"https://www.youtube.com/watch?v={video_id}"


# --------------------------------------------------------------------------- yt-dlp


def ytdlp_command() -> list[str]:
    override = os.environ.get("KARAOKE_YTDLP_CMD")
    if override:
        try:
            cmd = json.loads(override)
            if isinstance(cmd, list) and cmd and all(isinstance(x, str) for x in cmd):
                return cmd
        except json.JSONDecodeError:
            pass
        return [override]
    return [sys.executable, "-m", "yt_dlp"]


_UNAVAILABLE = (
    "video unavailable",
    "private video",
    "this video is private",
    "has been removed",
    "been terminated",
    "no longer available",
    "not available in your country",
    "not made this video available in your country",
    "blocked it in your country",
    "blocked in your country",
    "geo restricted",
    "geo-restricted",
    "sign in to confirm your age",
    "age-restricted",
    "age restricted",
    "inappropriate for some users",
    "members-only",
    "members only",
    "join this channel",
    "only available to music premium",
    "requires payment",
    "this video is not available",
    "video is unavailable",
    "premieres in",
    "this live event will begin",
    "copyright claim",
    "violating youtube",
)
_INVALID = (
    "is not a valid url",
    "unsupported url",
    "incomplete youtube id",
    "truncated",
    "no video formats found",  # non-video pages
    "unable to recognize",
)
_TRY_UPDATE = (
    "nsig extraction failed",
    "signature extraction failed",
    "unable to extract",
    "no supported javascript runtime",
    "javascript runtime",
    "requested format is not available",
    "please report this issue",
    "failed to extract any player response",
    "challenge solving failed",
)
_BLOCKED = ("confirm you’re not a bot", "confirm you're not a bot", "http error 429", "too many requests")
_NETWORK = (
    "timed out",
    "temporary failure in name resolution",
    "getaddrinfo failed",
    "name or service not known",
    "connection reset",
    "connection refused",
    "network is unreachable",
    "unable to download webpage",
    "http error 5",
    "ssl",
    "connection aborted",
    "remote end closed",
)


def map_ytdlp_failure(stderr_text: str, returncode: int | None = None) -> tuple[str, str, bool]:
    """Map yt-dlp's error output to ``(ErrorCode name, message for the singer, retryable)``."""
    errors = [line for line in (stderr_text or "").splitlines() if "error" in line.lower()]
    low = "\n".join(errors or (stderr_text or "").splitlines()[-5:]).lower()

    if any(marker in low for marker in _UNAVAILABLE):
        if "country" in low or "geo" in low:
            return "VIDEO_UNAVAILABLE", "This video is not available in your country, so it cannot be downloaded.", False
        if "age" in low or "inappropriate" in low:
            return "VIDEO_UNAVAILABLE", "This video is age-restricted and cannot be downloaded. Try another upload of the song, or upload the audio file instead.", False
        if "private" in low or "members" in low or "join this channel" in low or "premium" in low or "payment" in low:
            return "VIDEO_UNAVAILABLE", "This video is private or for members only, so it cannot be downloaded.", False
        if "premieres" in low or "live event" in low:
            return "VIDEO_UNAVAILABLE", "This video has not started yet. Try again once it is available.", False
        return "VIDEO_UNAVAILABLE", "This video is not available on YouTube any more. Try another link for the song.", False
    if any(marker in low for marker in _INVALID):
        return "INVALID_URL", "That link does not point to a YouTube video that can be downloaded. Open the video and copy its link again.", False
    if any(marker in low for marker in _BLOCKED):
        return (
            "DOWNLOAD_FAILED",
            "YouTube is refusing downloads from this computer right now. Wait a while and try again, or upload the audio file instead.",
            True,
        )
    if any(marker in low for marker in _TRY_UPDATE):
        return (
            "DOWNLOAD_FAILED",
            "YouTube changed something and the downloader could not cope. Update the downloader (see 'Updating yt-dlp' in pipeline/README.md) and try again, or upload the audio file instead.",
            True,
        )
    if any(marker in low for marker in _NETWORK):
        return "DOWNLOAD_FAILED", "The download failed because of a network problem. Check the internet connection and try again.", True
    return "DOWNLOAD_FAILED", "The video could not be downloaded. Try again, or upload the audio file instead.", True


def _run_ytdlp(args: list[str], *, cwd: Path, on_line=None, timeout: float | None = None) -> tuple[int, str, str]:  # noqa: ANN001
    cmd = ytdlp_command() + args
    env = dict(os.environ)
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        cwd=str(cwd),
        env=env,
        creationflags=_PRIORITY,
    )
    import threading

    err_lines: list[str] = []

    def pump() -> None:
        assert proc.stderr is not None
        for raw in proc.stderr:
            line = raw.decode("utf-8", errors="replace").rstrip()
            err_lines.append(line)
            print(f"yt-dlp: {line}", file=sys.stderr, flush=True)

    thread = threading.Thread(target=pump, daemon=True)
    thread.start()
    out_lines: list[str] = []
    assert proc.stdout is not None
    for raw in proc.stdout:
        line = raw.decode("utf-8", errors="replace").rstrip("\r\n")
        out_lines.append(line)
        if on_line:
            on_line(line)
    try:
        proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()
        return 124, "\n".join(out_lines), "\n".join(err_lines) + "\nERROR: timed out"
    thread.join(timeout=5)
    return proc.returncode, "\n".join(out_lines), "\n".join(err_lines)


_TITLE_NOISE = re.compile(
    r"\s*[\(\[\{][^\)\]\}]*\b(official|video|audio|lyrics?|lyric video|visuali[sz]er|hd|hq|4k|remaster(ed)?|mv|m/v|explicit|clean|full song|music video)\b[^\)\]\}]*[\)\]\}]",
    re.IGNORECASE,
)


def clean_title(text: str) -> str:
    text = _TITLE_NOISE.sub("", text or "")
    return re.sub(r"\s+", " ", text).strip(" -|")


def title_artist_from_metadata(meta: dict[str, Any]) -> tuple[str, str | None]:
    """Best title and artist from yt-dlp metadata."""
    track = (meta.get("track") or "").strip()
    artist = (meta.get("artist") or "").strip()
    if not artist and isinstance(meta.get("artists"), list) and meta["artists"]:
        artist = ", ".join(str(a) for a in meta["artists"][:3])
    raw_title = (meta.get("title") or meta.get("fulltitle") or "").strip()
    if track:
        return clean_title(track) or track, (artist or None)
    title = clean_title(raw_title) or raw_title or "Untitled"
    for separator in (" - ", " – ", " — ", " | "):
        if separator in title:
            left, right = title.split(separator, 1)
            if left.strip() and right.strip():
                return right.strip(), (artist or left.strip())
    if not artist:
        uploader = (meta.get("channel") or meta.get("uploader") or "").strip()
        uploader = re.sub(r"\s*-\s*Topic$", "", uploader)
        uploader = re.sub(r"VEVO$", "", uploader).strip()
        artist = uploader
    return title, (artist or None)


def ingest_youtube(params: dict[str, Any], io: StageIO, work: Path) -> dict[str, Any]:
    url = params["source"].get("url") or ""
    max_duration = int(params.get("maxDurationSec") or 600)
    video_id = parse_youtube_url(url)
    watch_url = canonical_youtube_url(video_id)

    download_dir = work / "download"
    if download_dir.exists():
        shutil.rmtree(download_dir, ignore_errors=True)
    download_dir.mkdir(parents=True, exist_ok=True)

    common = ["--ignore-config", "--js-runtimes", "node", "--no-playlist", "--no-warnings", "--socket-timeout", "30", "--retries", "3"]
    cache_dir = params.get("cacheDir")
    if cache_dir:
        common += ["--cache-dir", str(cache_dir)]

    io.progress(0.02, "looking the video up", force=True)
    code, out, err = _run_ytdlp(common + ["--skip-download", "--dump-single-json", watch_url], cwd=download_dir, timeout=180)
    if code != 0:
        error_code, message, retryable = map_ytdlp_failure(err, code)
        raise StageFailure(error_code, message, retryable=retryable)
    try:
        meta = json.loads(out.strip().splitlines()[-1]) if out.strip() else {}
    except json.JSONDecodeError as exc:
        raise StageFailure("DOWNLOAD_FAILED", "The video details could not be read. Try again.", retryable=True) from exc
    if not isinstance(meta, dict):
        raise StageFailure("DOWNLOAD_FAILED", "The video details could not be read. Try again.", retryable=True)

    if meta.get("_type") in ("playlist", "multi_video"):
        raise StageFailure("INVALID_URL", "That link is a playlist. Open one song and paste the link of that single video.")
    live_status = str(meta.get("live_status") or "")
    if meta.get("is_live") or live_status in ("is_live", "is_upcoming", "post_live"):
        raise StageFailure("UNSUPPORTED_MEDIA", "Live streams cannot be turned into karaoke tracks. Try again after the stream has ended, or use another video.")
    duration = meta.get("duration")
    if isinstance(duration, (int, float)) and duration > max_duration:
        raise StageFailure(
            "TOO_LONG",
            f"This video is {_minutes(duration)} long. The limit is {_minutes(max_duration)}; it can be raised in the settings.",
        )

    def on_line(line: str) -> None:
        match = re.search(r"KPROG\s+([0-9.]+)%", line)
        if match:
            io.progress(0.05 + 0.55 * float(match.group(1)) / 100.0, "downloading")

    io.progress(0.05, "downloading", force=True)
    args = common + [
        "-f",
        "bestaudio/best",
        "--max-filesize",
        "800M",
        "--no-part",
        "--no-mtime",
        "--newline",
        "--progress",
        "--progress-template",
        "download:KPROG %(progress._percent_str)s",
        "--write-thumbnail",
        "--convert-thumbnails",
        "jpg",
        "-o",
        "source.%(ext)s",
        watch_url,
    ]
    code, out, err = _run_ytdlp(args, cwd=download_dir, on_line=on_line, timeout=1800)
    if code != 0:
        error_code, message, retryable = map_ytdlp_failure(err, code)
        raise StageFailure(error_code, message, retryable=retryable)

    media = [p for p in download_dir.iterdir() if p.is_file() and p.stem == "source" and p.suffix.lower() not in (".jpg", ".jpeg", ".png", ".webp", ".json", ".part", ".ytdl")]
    if not media:
        raise StageFailure("DOWNLOAD_FAILED", "The download finished but no audio arrived. Try again, or upload the audio file instead.", retryable=True)
    media_path = max(media, key=lambda p: p.stat().st_size)

    thumbnail = None
    for candidate in (download_dir / "source.jpg", download_dir / "source.jpeg"):
        if candidate.is_file() and candidate.stat().st_size > 0:
            shutil.copyfile(candidate, work / "thumbnail.jpg")
            thumbnail = "thumbnail.jpg"
            break

    info = convert_to_wav(media_path, work / "source.wav", io, max_duration, progress_span=(0.62, 0.98))
    shutil.rmtree(download_dir, ignore_errors=True)

    title, artist = title_artist_from_metadata(meta)
    return {
        "title": params.get("title") or title,
        "artist": params.get("artist") or artist,
        "source": {"kind": "youtube", "url": url, "videoId": str(meta.get("id") or video_id), "filename": None},
        "thumbnail": thumbnail,
        **info,
    }


# --------------------------------------------------------------------------- ffmpeg


def _minutes(seconds: float) -> str:
    seconds = int(round(seconds))
    return f"{seconds // 60}:{seconds % 60:02d} minutes"


def _require_tool(name: str) -> str:
    exe = shutil.which(name)
    if not exe:
        raise StageFailure("INTERNAL", f"{name} was not found. Install FFmpeg and make sure it is on PATH (see pipeline/README.md).")
    return exe


def probe_media(path: Path) -> dict[str, Any]:
    """ffprobe facts about a media file; raises UNSUPPORTED_MEDIA when it has no audio."""
    ffprobe = _require_tool("ffprobe")
    try:
        out = subprocess.run(
            [ffprobe, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", str(path)],
            capture_output=True,
            timeout=120,
            creationflags=_NO_WINDOW,
        )
    except subprocess.TimeoutExpired as exc:
        raise StageFailure("UNSUPPORTED_MEDIA", "This file could not be read as audio. Try an MP3, M4A, WAV or FLAC file.") from exc
    try:
        data = json.loads(out.stdout.decode("utf-8", errors="replace") or "{}")
    except json.JSONDecodeError:
        data = {}
    streams = data.get("streams") or []
    audio = [s for s in streams if s.get("codec_type") == "audio"]
    if out.returncode != 0 or not audio:
        raise StageFailure("UNSUPPORTED_MEDIA", "This file does not contain audio that can be read. Try an MP3, M4A, WAV or FLAC file.")
    fmt = data.get("format") or {}
    duration = None
    for value in (fmt.get("duration"), audio[0].get("duration")):
        try:
            duration = float(value)
            break
        except (TypeError, ValueError):
            continue
    tags = {str(k).lower(): str(v) for k, v in (fmt.get("tags") or {}).items()}
    for key, value in (audio[0].get("tags") or {}).items():
        tags.setdefault(str(key).lower(), str(value))
    cover = next((s for s in streams if s.get("codec_type") == "video" and (s.get("disposition") or {}).get("attached_pic")), None)
    return {"duration": duration, "tags": tags, "hasCover": cover is not None, "audioStreams": len(audio)}


def convert_to_wav(src: Path, dst: Path, io: StageIO, max_duration: int, *, progress_span: tuple[float, float]) -> dict[str, Any]:
    """Decode ``src`` to 44.1 kHz stereo 16-bit WAV at ``dst`` (written atomically)."""
    import soundfile as sf

    ffmpeg = _require_tool("ffmpeg")
    facts = probe_media(src)
    duration = facts["duration"]
    if duration is not None and duration > max_duration + 0.5:
        raise StageFailure(
            "TOO_LONG",
            f"This song is {_minutes(duration)} long. The limit is {_minutes(max_duration)}; it can be raised in the settings.",
        )

    tmp = dst.with_name(dst.name + ".tmp")
    cmd = [
        ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
        "-i", str(src),
        "-map", "0:a:0", "-vn", "-sn", "-dn",
        "-ac", "2", "-ar", str(SAMPLE_RATE), "-c:a", "pcm_s16le",
        # Refuse to decode far past the limit even when the container lies about its length.
        "-t", str(max_duration + 5),
        "-f", "wav", "-progress", "pipe:1", "-nostats",
        str(tmp),
    ]  # fmt: skip
    proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=_PRIORITY)
    lo, hi = progress_span
    assert proc.stdout is not None
    for raw in proc.stdout:
        line = raw.decode("utf-8", errors="replace").strip()
        if line.startswith("out_time_us=") and duration:
            try:
                done = int(line.split("=", 1)[1]) / 1_000_000
            except ValueError:
                continue
            io.progress(lo + (hi - lo) * min(1.0, done / duration), "converting the audio")
    stderr = proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else ""
    proc.wait()
    if proc.returncode != 0 or not tmp.is_file():
        if tmp.exists():
            tmp.unlink()
        if "no space left" in stderr.lower():
            raise StageFailure("DISK_FULL", "The disk is full. Free some space and try again.", retryable=True)
        print(stderr, file=sys.stderr)
        raise StageFailure("UNSUPPORTED_MEDIA", "This file could not be decoded as audio. Try an MP3, M4A, WAV or FLAC file.")

    info = sf.info(str(tmp))
    seconds = info.frames / float(info.samplerate or SAMPLE_RATE)
    if info.samplerate != SAMPLE_RATE or info.channels != 2:
        tmp.unlink()
        raise StageFailure("INTERNAL", f"Audio conversion produced {info.samplerate} Hz / {info.channels} channels instead of 44.1 kHz stereo.")
    if seconds < MIN_DURATION_SEC:
        tmp.unlink()
        raise StageFailure("UNSUPPORTED_MEDIA", "This file has less than a second of audio in it.")
    if seconds > max_duration + 0.5:
        tmp.unlink()
        raise StageFailure(
            "TOO_LONG",
            f"This song is longer than {_minutes(max_duration)}, which is the limit. The limit can be raised in the settings.",
        )
    os.replace(tmp, dst)
    return {"durationSec": round(seconds, 6), "frames": int(info.frames), "sampleRate": SAMPLE_RATE, "tags": facts["tags"], "hasCover": facts["hasCover"]}


def extract_cover(src: Path, dst: Path) -> bool:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return False
    tmp = dst.with_name("cover.tmp.jpg")
    try:
        out = subprocess.run(
            [ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", str(src), "-an", "-map", "0:v:0", "-frames:v", "1", "-vf", "scale='min(640,iw)':-2", str(tmp)],
            capture_output=True,
            timeout=60,
            creationflags=_NO_WINDOW,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    if out.returncode == 0 and tmp.is_file() and tmp.stat().st_size > 0:
        os.replace(tmp, dst)
        return True
    if tmp.exists():
        tmp.unlink()
    return False


def ingest_upload(params: dict[str, Any], io: StageIO, work: Path) -> dict[str, Any]:
    upload = params["source"].get("uploadPath")
    if not upload:
        raise StageFailure("UNSUPPORTED_MEDIA", "No uploaded file came with this job. Upload the song again.")
    src = Path(upload)
    if not src.is_file():
        raise StageFailure("UNSUPPORTED_MEDIA", "The uploaded file could not be found. Upload the song again.")
    if src.stat().st_size == 0:
        raise StageFailure("UNSUPPORTED_MEDIA", "The uploaded file is empty. Upload the song again.")
    max_duration = int(params.get("maxDurationSec") or 600)

    io.progress(0.02, "reading the file", force=True)
    info = convert_to_wav(src, work / "source.wav", io, max_duration, progress_span=(0.05, 0.95))
    tags = info.get("tags") or {}
    thumbnail = None
    if info.get("hasCover") and extract_cover(src, work / "thumbnail.jpg"):
        thumbnail = "thumbnail.jpg"

    stem = re.sub(r"[_]+", " ", src.stem).strip() or "Uploaded song"
    title = params.get("title") or (tags.get("title") or "").strip() or stem
    artist = params.get("artist") or (tags.get("artist") or tags.get("album_artist") or "").strip() or None
    return {
        "title": title,
        "artist": artist,
        "source": {"kind": "upload", "url": None, "videoId": None, "filename": src.name},
        "thumbnail": thumbnail,
        **info,
    }


# --------------------------------------------------------------------------- entry point


def run(params: dict[str, Any], io: StageIO) -> dict[str, Any]:
    work = Path(params["workDir"])
    work.mkdir(parents=True, exist_ok=True)
    kind = params["source"].get("kind")
    if kind == "youtube":
        result = ingest_youtube(params, io, work)
    elif kind == "upload":
        result = ingest_upload(params, io, work)
    else:
        raise StageFailure("INTERNAL", f"Unknown source kind: {kind!r}")
    result.pop("tags", None)
    result.pop("hasCover", None)
    tmp = work / "ingest.json.tmp"
    tmp.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, work / "ingest.json")
    io.progress(1.0, None, force=True)
    return result


if __name__ == "__main__":
    raise SystemExit(run_stage_main(run))

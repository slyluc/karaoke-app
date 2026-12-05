"""Stage ``ingest``: uploads for real (ffmpeg), YouTube against a stubbed yt-dlp."""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf

from karaoke_contracts import ErrorCode
from karaoke_pipeline.stageproc import run_child
from karaoke_pipeline.stages import ingest
from karaoke_stagekit.proto import StageFailure


def run_ingest(tmp_path: Path, source: dict, **extra) -> tuple:
    work = tmp_path / "work"
    params = {"stage": "ingest", "attempt": 1, "workDir": str(work), "source": source, "maxDurationSec": 600, **extra}
    progress: list[float] = []
    outcome = run_child("runner", "karaoke_pipeline.stages.ingest", params, models_dir=None, offline=True, on_progress=lambda p, m: progress.append(p))
    return outcome, work, progress


# --------------------------------------------------------------------------- URL parsing


@pytest.mark.parametrize(
    "url",
    [
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        "https://youtube.com/watch?v=dQw4w9WgXcQ&t=42s",
        "https://m.youtube.com/watch?v=dQw4w9WgXcQ",
        "https://music.youtube.com/watch?v=dQw4w9WgXcQ&feature=share",
        "https://youtu.be/dQw4w9WgXcQ?si=abc",
        "youtu.be/dQw4w9WgXcQ",
        "https://www.youtube.com/shorts/dQw4w9WgXcQ",
        "https://www.youtube.com/embed/dQw4w9WgXcQ",
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLxyz&index=3",  # video inside a playlist: the video is used
    ],
)
def test_single_video_links_are_accepted(url: str) -> None:
    assert ingest.parse_youtube_url(url) == "dQw4w9WgXcQ"


@pytest.mark.parametrize(
    ("url", "needle"),
    [
        ("https://www.youtube.com/playlist?list=PLxyz", "playlist"),
        ("https://www.youtube.com/@somechannel", "single YouTube video"),
        ("https://vimeo.com/12345", "not a YouTube link"),
        ("file:///C:/Windows/win.ini", "not a YouTube link"),
        ("http://127.0.0.1:8443/api/tracks", "not a YouTube link"),
        ("https://www.youtube.com/watch?v=short", "single YouTube video"),
        ("", "No link"),
        ("not a link at all", "not a YouTube link"),
    ],
)
def test_other_links_are_rejected_in_plain_words(url: str, needle: str) -> None:
    with pytest.raises(StageFailure) as info:
        ingest.parse_youtube_url(url)
    assert info.value.code == ErrorCode.INVALID_URL.value
    assert needle in info.value.message


# --------------------------------------------------------------------------- yt-dlp failure mapping

YTDLP_FAILURES = [
    ("ERROR: [youtube] abc: Video unavailable. This video is no longer available because the uploader has closed their YouTube account", "VIDEO_UNAVAILABLE", False),
    ("ERROR: [youtube] abc: Private video. Sign in if you've been granted access to this video", "VIDEO_UNAVAILABLE", False),
    ("ERROR: [youtube] abc: Video unavailable. The uploader has not made this video available in your country", "VIDEO_UNAVAILABLE", False),
    ("ERROR: [youtube] abc: Sign in to confirm your age. This video may be inappropriate for some users.", "VIDEO_UNAVAILABLE", False),
    ("ERROR: [youtube] abc: This video has been removed for violating YouTube's Terms of Service", "VIDEO_UNAVAILABLE", False),
    ("ERROR: [youtube] abc: Join this channel to get access to members-only content like this video", "VIDEO_UNAVAILABLE", False),
    ("ERROR: [youtube] abc: Premieres in 3 hours", "VIDEO_UNAVAILABLE", False),
    ("ERROR: [generic] 'nonsense' is not a valid URL", "INVALID_URL", False),
    ("ERROR: Unsupported URL: https://www.youtube.com/feed/trending", "INVALID_URL", False),
    ("ERROR: [youtube:truncated_id] abc: Incomplete YouTube ID abc. URL https://youtu.be/abc looks truncated.", "INVALID_URL", False),
    ("ERROR: [youtube] abc: Unable to download webpage: <urlopen error [Errno 11001] getaddrinfo failed>", "DOWNLOAD_FAILED", True),
    ("ERROR: unable to download video data: HTTP Error 403: Forbidden", "DOWNLOAD_FAILED", True),
    ("ERROR: [youtube] abc: Sign in to confirm you’re not a bot. Use --cookies-from-browser", "DOWNLOAD_FAILED", True),
    ("WARNING: nsig extraction failed\nERROR: [youtube] abc: Requested format is not available. Use --list-formats", "DOWNLOAD_FAILED", True),
    ("ERROR: [youtube] abc: No supported JavaScript runtime could be found", "DOWNLOAD_FAILED", True),
    ("ERROR: The read operation timed out", "DOWNLOAD_FAILED", True),
    ("something completely unexpected", "DOWNLOAD_FAILED", True),
    ("", "DOWNLOAD_FAILED", True),
]


@pytest.mark.parametrize(("stderr", "code", "retryable"), YTDLP_FAILURES)
def test_ytdlp_failures_map_to_error_codes(stderr: str, code: str, retryable: bool) -> None:
    got_code, message, got_retryable = ingest.map_ytdlp_failure(stderr, 1)
    assert got_code == code
    assert ErrorCode(got_code)  # a real contract code
    assert got_retryable is retryable
    assert message and "ERROR" not in message and "Traceback" not in message


def test_update_hint_for_extractor_breakage() -> None:
    _, message, _ = ingest.map_ytdlp_failure("ERROR: [youtube] abc: nsig extraction failed: Some formats may be missing", 1)
    assert "Update the downloader" in message


# --------------------------------------------------------------------------- titles


def test_title_and_artist_from_metadata() -> None:
    f = ingest.title_artist_from_metadata
    assert f({"title": "The Test Tones - Demo Song (Official Video)", "uploader": "x"}) == ("Demo Song", "The Test Tones")
    assert f({"title": "whatever", "track": "Real Title", "artist": "Real Artist"}) == ("Real Title", "Real Artist")
    assert f({"title": "Just A Title [Lyrics]", "channel": "Some Band - Topic"}) == ("Just A Title", "Some Band")
    assert f({"title": "", "uploader": ""}) == ("Untitled", None)


# --------------------------------------------------------------------------- uploads (real ffmpeg)


def test_upload_is_normalised_to_44k_stereo_wav(tmp_path: Path, demo_mix: Path) -> None:
    outcome, work, progress = run_ingest(tmp_path, {"kind": "upload", "uploadPath": str(demo_mix)})
    assert outcome.ok, outcome.describe_failure()
    info = sf.info(str(work / "source.wav"))
    assert (info.samplerate, info.channels, info.subtype) == (44100, 2, "PCM_16")
    assert abs(info.frames / 44100 - 32.0) < 0.01
    meta = json.loads((work / "ingest.json").read_text(encoding="utf-8"))
    assert meta["title"] == "demo mix"
    assert meta["artist"] is None
    assert meta["source"] == {"kind": "upload", "url": None, "videoId": None, "filename": "demo_mix.flac"}
    assert abs(meta["durationSec"] - 32.0) < 0.01
    assert progress and progress[-1] == 1.0
    assert not list(work.glob("*.tmp"))


def test_upload_mono_48k_with_tags_and_overrides(tmp_path: Path) -> None:
    src = tmp_path / "My_Song.wav"
    t = np.arange(48000 * 3) / 48000.0
    sf.write(str(src), (0.3 * np.sin(2 * np.pi * 440 * t)).astype("float32"), 48000, subtype="PCM_24")
    outcome, work, _ = run_ingest(tmp_path, {"kind": "upload", "uploadPath": str(src)}, artist="Chosen Artist")
    assert outcome.ok, outcome.describe_failure()
    data, sr = sf.read(str(work / "source.wav"), always_2d=True)
    assert sr == 44100 and data.shape[1] == 2
    assert abs(len(data) / sr - 3.0) < 0.01
    assert np.allclose(data[:, 0], data[:, 1])
    assert outcome.result["title"] == "My Song"
    assert outcome.result["artist"] == "Chosen Artist"


def test_upload_that_is_not_audio(tmp_path: Path) -> None:
    src = tmp_path / "notes.mp3"
    src.write_text("this is not audio at all\n" * 50, encoding="utf-8")
    outcome, work, _ = run_ingest(tmp_path, {"kind": "upload", "uploadPath": str(src)})
    assert not outcome.ok
    assert outcome.fail["code"] == "UNSUPPORTED_MEDIA"
    assert outcome.fail["retryable"] is False
    assert not (work / "source.wav").exists()


def test_upload_missing_and_empty(tmp_path: Path) -> None:
    outcome, _, _ = run_ingest(tmp_path, {"kind": "upload", "uploadPath": str(tmp_path / "gone.mp3")})
    assert outcome.fail["code"] == "UNSUPPORTED_MEDIA" and "could not be found" in outcome.fail["message"]
    empty = tmp_path / "empty.wav"
    empty.write_bytes(b"")
    outcome, _, _ = run_ingest(tmp_path, {"kind": "upload", "uploadPath": str(empty)})
    assert outcome.fail["code"] == "UNSUPPORTED_MEDIA" and "empty" in outcome.fail["message"]


def test_upload_over_the_duration_limit(tmp_path: Path, demo_mix: Path) -> None:
    outcome, work, _ = run_ingest(tmp_path, {"kind": "upload", "uploadPath": str(demo_mix)}, maxDurationSec=10)
    assert not outcome.ok
    assert outcome.fail["code"] == "TOO_LONG"
    assert "0:32 minutes" in outcome.fail["message"] and "0:10 minutes" in outcome.fail["message"]
    assert not (work / "source.wav").exists()


# --------------------------------------------------------------------------- YouTube (stubbed yt-dlp)

URL = "https://www.youtube.com/watch?v=abcdefghijk"


def test_youtube_download_with_stub(tmp_path: Path, fake_ytdlp_env) -> None:
    log = fake_ytdlp_env("ok")
    outcome, work, progress = run_ingest(tmp_path, {"kind": "youtube", "url": URL + "&list=PL1"}, cacheDir=str(tmp_path / "cache"))
    assert outcome.ok, outcome.describe_failure()
    info = sf.info(str(work / "source.wav"))
    assert (info.samplerate, info.channels) == (44100, 2)
    assert outcome.result["title"] == "Demo Song"
    assert outcome.result["artist"] == "The Test Tones"
    assert outcome.result["source"] == {"kind": "youtube", "url": URL + "&list=PL1", "videoId": "abcdefghijk", "filename": None}
    assert outcome.result["thumbnail"] == "thumbnail.jpg"
    assert (work / "thumbnail.jpg").stat().st_size > 0
    assert not (work / "download").exists()
    assert any(0.05 <= p < 0.62 for p in progress) and progress == sorted(progress)

    calls = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]
    assert len(calls) == 2
    for args in calls:
        assert args[args.index("--js-runtimes") + 1] == "node"
        assert "--no-playlist" in args and "--ignore-config" in args
        # Only the canonical single-video URL is handed to yt-dlp, never the playlist form.
        assert args[-1] == URL


@pytest.mark.parametrize(
    ("mode", "code", "retryable"),
    [
        ("unavailable", "VIDEO_UNAVAILABLE", False),
        ("private", "VIDEO_UNAVAILABLE", False),
        ("geo", "VIDEO_UNAVAILABLE", False),
        ("age", "VIDEO_UNAVAILABLE", False),
        ("network", "DOWNLOAD_FAILED", True),
        ("extractor", "DOWNLOAD_FAILED", True),
        ("bot", "DOWNLOAD_FAILED", True),
        ("dlfail", "DOWNLOAD_FAILED", True),
        ("long", "TOO_LONG", False),
        ("live", "UNSUPPORTED_MEDIA", False),
        ("playlist", "INVALID_URL", False),
    ],
)
def test_youtube_failures_with_stub(tmp_path: Path, fake_ytdlp_env, mode: str, code: str, retryable: bool) -> None:
    fake_ytdlp_env(mode)
    outcome, work, _ = run_ingest(tmp_path, {"kind": "youtube", "url": URL})
    assert not outcome.ok
    assert outcome.fail["code"] == code
    assert outcome.fail["retryable"] is retryable
    assert not (work / "source.wav").exists()
    assert not (work / "ingest.json").exists()


def test_youtube_bad_link_never_reaches_ytdlp(tmp_path: Path, fake_ytdlp_env) -> None:
    log = fake_ytdlp_env("ok")
    outcome, _, _ = run_ingest(tmp_path, {"kind": "youtube", "url": "https://www.youtube.com/playlist?list=PL123"})
    assert outcome.fail["code"] == "INVALID_URL"
    assert not log.exists()


def test_upload_with_tags_and_cover_art(tmp_path: Path, demo_mix: Path) -> None:
    import shutil
    import subprocess

    cover = tmp_path / "cover.jpg"
    tagged = tmp_path / "tagged.flac"
    ffmpeg = shutil.which("ffmpeg")
    subprocess.run([ffmpeg, "-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=64x64", "-frames:v", "1", str(cover)], check=True)
    subprocess.run(
        [ffmpeg, "-nostdin", "-loglevel", "error", "-y", "-t", "3", "-i", str(demo_mix), "-i", str(cover), "-map", "0:a", "-map", "1:v",
         "-c:a", "flac", "-c:v", "mjpeg", "-disposition:v", "attached_pic", "-metadata", "title=Tagged Title", "-metadata", "artist=Tagged Artist", str(tagged)],
        check=True,
    )  # fmt: skip
    outcome, work, _ = run_ingest(tmp_path, {"kind": "upload", "uploadPath": str(tagged)})
    assert outcome.ok, outcome.describe_failure()
    assert outcome.result["title"] == "Tagged Title"
    assert outcome.result["artist"] == "Tagged Artist"
    assert outcome.result["thumbnail"] == "thumbnail.jpg"
    assert (work / "thumbnail.jpg").read_bytes()[:2] == b"\xff\xd8"

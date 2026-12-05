"""A stand-in for the yt-dlp command line, for tests. Never touches the network.

Behaviour is chosen with ``FAKE_YTDLP_MODE``:

    ok           metadata + "download" (copies FAKE_YTDLP_MEDIA to source.flac, writes source.jpg)
    long         metadata says the video lasts 2 hours
    live         metadata says it is a live stream
    playlist     metadata is a playlist
    unavailable / private / geo / age / network / extractor / bot / badurl
                 fail the metadata call with the stderr yt-dlp really prints
    dlfail       metadata works, the download fails with HTTP 403

Every call's arguments are appended to FAKE_YTDLP_LOG (one JSON list per line) when set.
"""
from __future__ import annotations

import json
import os
import shutil
import sys

ERRORS = {
    "unavailable": "ERROR: [youtube] abcdefghijk: Video unavailable. This video is no longer available because the uploader has closed their YouTube account",
    "private": "ERROR: [youtube] abcdefghijk: Private video. Sign in if you've been granted access to this video",
    "geo": "ERROR: [youtube] abcdefghijk: Video unavailable. The uploader has not made this video available in your country",
    "age": "ERROR: [youtube] abcdefghijk: Sign in to confirm your age. This video may be inappropriate for some users.",
    "network": "ERROR: [youtube] abcdefghijk: Unable to download webpage: <urlopen error [Errno 11001] getaddrinfo failed> (caused by URLError)",
    "extractor": "WARNING: [youtube] abcdefghijk: nsig extraction failed: Some formats may be missing\nERROR: [youtube] abcdefghijk: Requested format is not available. Use --list-formats for a list of available formats",
    "bot": "ERROR: [youtube] abcdefghijk: Sign in to confirm you’re not a bot. Use --cookies-from-browser or --cookies for the authentication.",
    "badurl": "ERROR: [generic] 'nonsense' is not a valid URL",
}


def main() -> int:
    args = sys.argv[1:]
    mode = os.environ.get("FAKE_YTDLP_MODE", "ok")
    log = os.environ.get("FAKE_YTDLP_LOG")
    if log:
        with open(log, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(args) + "\n")

    if "--version" in args:
        print("0000.00.00-fake")
        return 0

    if mode in ERRORS:
        sys.stderr.write(ERRORS[mode] + "\n")
        return 1

    video_id = "abcdefghijk"
    for arg in args:
        if "watch?v=" in arg:
            video_id = arg.split("watch?v=", 1)[1][:11]

    if "--dump-single-json" in args:
        meta = {
            "id": video_id,
            "title": "The Test Tones - Demo Song (Official Video)",
            "duration": 32,
            "is_live": False,
            "live_status": "not_live",
            "uploader": "TheTestTonesVEVO",
            "channel": "The Test Tones",
            "thumbnail": "https://example.invalid/thumb.jpg",
        }
        if mode == "long":
            meta["duration"] = 7200
        if mode == "live":
            meta.update({"is_live": True, "live_status": "is_live", "duration": None})
        if mode == "playlist":
            meta = {"_type": "playlist", "id": "PL123", "title": "A playlist", "entries": []}
        if mode == "music":
            meta.update({"track": "Demo Song", "artist": "The Test Tones", "title": "Demo Song"})
        sys.stdout.write(json.dumps(meta) + "\n")
        return 0

    # Download call.
    if mode == "dlfail":
        sys.stderr.write("ERROR: unable to download video data: HTTP Error 403: Forbidden\n")
        return 1
    media = os.environ["FAKE_YTDLP_MEDIA"]
    for step in (10.0, 55.5, 100.0):
        sys.stdout.write(f"KPROG {step:5.1f}%\n")
        sys.stdout.flush()
    shutil.copyfile(media, "source" + os.path.splitext(media)[1])
    if "--write-thumbnail" in args:
        # A tiny valid JPEG (16x16 px grey square, made with ffmpeg).
        jpeg = bytes.fromhex(
            "ffd8ffe000104a46494600010200000100010000fffe000f4c61766336322e302e31303000ffdb0043000814141714171b1b1b1b1b1b201e20212121"
            "202020202121212424242a2a2a2424242121242428282a2a2e2f2e2b2b2a2b2f2f3232323c3c3939464648565667ffc4004a00010000000000000000"
            "000000000000000001010000000000000000000000000000000110010000000000000000000000000000000011010000000000000000000000000000"
            "0000ffc00011080010001003012200021100031100ffda000c03010002110311003f000003ffd9"
        )
        with open("source.jpg", "wb") as handle:
            handle.write(jpeg)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

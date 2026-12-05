"""Generate every fixture under ``contracts/fixtures`` deterministically.

    uv run --project contracts --extra tools python contracts/tools/make_fixtures.py

Produces:
- tracks/trk_demo00000001  a 32 s synthetic song: three stems, word-timed placeholder lyrics, pitch.
                           The lead stem has a click on every word start, so highlight timing can be checked by ear.
- tracks/trk_demo00000002  an 8 s degraded track: no lyrics, no backing stem, no pitch.
- audio/demo_mix.flac      the full mix of the demo song (input for pipeline plumbing tests).
- ws/<type>.json           one valid envelope for every WebSocket message type.
- pipeline/<scenario>.ndjson  canned pipeline runs.
- requests/, rest/         sample request and response bodies.
"""
from __future__ import annotations

import json
import math
import shutil
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import soundfile as sf

from karaoke_contracts import fake_pipeline
from karaoke_contracts import models as m
from karaoke_contracts import ws
from karaoke_contracts.base import Model
from karaoke_contracts.paths import DEMO_INSTRUMENTAL_TRACK_ID, DEMO_TRACK_ID, FIXTURES_DIR
from karaoke_contracts.validate import validate_track

SR = 44100
BEAT = 0.5  # 120 BPM
HOP_MS = 16.0
CREATED = datetime(2026, 12, 5, 12, 0, 0, tzinfo=timezone.utc)
STEM_PEAK = 0.5  # -6 dBFS per stem

# (start seconds, backing voice?, [(word, beats, MIDI note), ...])
SONG: list[tuple[float, bool, list[tuple[str, float, int]]]] = [
    (4.0, False, [("Testing", 1, 60), ("one", 1, 62), ("two", 1, 64), ("three", 1, 65)]),
    (7.0, False, [("Every", 1, 67), ("word", 0.5, 65), ("should", 0.5, 64), ("light", 1, 62), ("on", 0.5, 64), ("time", 1, 60)]),
    (10.5, True, [("Backing", 1, 64), ("voices", 1, 65), ("join", 0.5, 67), ("in", 0.5, 69), ("here", 1, 67)]),
    (13.5, True, [("Singing", 1, 72), ("softly", 1, 71), ("side", 0.5, 69), ("by", 0.5, 67), ("side", 1, 65)]),
    # 15.5 - 22.0: instrumental break
    (22.0, False, [("After", 1, 60), ("the", 0.5, 62), ("break", 1, 64), ("we", 0.5, 65), ("sing", 0.5, 67), ("again", 1, 69)]),
    (25.0, True, [("Slide", 1, 69), ("the", 0.5, 67), ("faders", 1, 65), ("hear", 1, 64), ("them", 0.5, 62), ("change", 1, 60)]),
    (28.5, True, [("This", 0.5, 60), ("is", 0.5, 60), ("the", 0.5, 62), ("final", 1, 64), ("line", 2, 67)]),
]
DURATION = 32.0
SOUNDING = 0.9  # fraction of a word's slot that is voiced


def midi_hz(note: float) -> float:
    return 440.0 * 2 ** ((note - 69) / 12)


def envelope(n: int, attack: float = 0.01, release: float = 0.04) -> np.ndarray:
    env = np.ones(n)
    a, r = min(int(attack * SR), n // 2), min(int(release * SR), n // 2)
    if a:
        env[:a] = np.linspace(0, 1, a)
    if r:
        env[-r:] = np.linspace(1, 0, r)
    return env


def voice(freq: float, seconds: float) -> np.ndarray:
    n = int(seconds * SR)
    t = np.arange(n) / SR
    tone = 0.6 * np.sin(2 * np.pi * freq * t) + 0.25 * np.sin(2 * np.pi * 2 * freq * t) + 0.15 * np.sin(2 * np.pi * 3 * freq * t)
    return tone * envelope(n)


def add(buffer: np.ndarray, start: float, signal: np.ndarray, left: float = 1.0, right: float = 1.0) -> None:
    i = int(round(start * SR))
    j = min(i + len(signal), len(buffer))
    if j <= i:
        return
    buffer[i:j, 0] += signal[: j - i] * left
    buffer[i:j, 1] += signal[: j - i] * right


def normalise(buffer: np.ndarray) -> np.ndarray:
    peak = float(np.max(np.abs(buffer))) or 1.0
    return (buffer * (STEM_PEAK / peak)).astype(np.float32)


def build_lines() -> list[m.Line]:
    lines = []
    for index, (start, _, words) in enumerate(SONG, start=1):
        cursor, built = start, []
        for text, beats, _ in words:
            slot = beats * BEAT
            built.append(m.Word(text=text, start=round(cursor, 4), end=round(cursor + slot * SOUNDING, 4), confidence=1.0))
            cursor += slot
        lines.append(m.Line(id=f"l{index}", start=built[0].start, end=built[-1].end, text=" ".join(w.text for w in built), words=built))
    return lines


def render_instrumental(seconds: float, rng: np.random.Generator) -> np.ndarray:
    out = np.zeros((int(seconds * SR), 2))
    bass_notes = [45, 45, 41, 43]  # A2 A2 F2 G2, one per beat
    for beat in range(int(seconds / BEAT)):
        t0 = beat * BEAT
        n = int(0.42 * SR)
        t = np.arange(n) / SR
        bass = np.sin(2 * np.pi * midi_hz(bass_notes[beat % 4]) * t) * np.exp(-t * 6) * envelope(n, 0.004, 0.02)
        add(out, t0, bass * 0.7)
        hat = rng.standard_normal(int(0.02 * SR))
        hat = np.diff(hat, prepend=0.0) * np.exp(-np.arange(len(hat)) / (0.005 * SR))
        add(out, t0 + BEAT / 2, hat * 0.12, left=0.6, right=1.0)
    t = np.arange(len(out)) / SR
    tremolo = 0.75 + 0.25 * np.sin(2 * np.pi * 0.5 * t)
    pad_left = sum(np.sin(2 * np.pi * midi_hz(n) * t) for n in (57, 60, 64)) * 0.05 * tremolo
    pad_right = sum(np.sin(2 * np.pi * midi_hz(n) * 1.003 * t) for n in (57, 60, 64)) * 0.05 * tremolo
    out[:, 0] += pad_left
    out[:, 1] += pad_right
    return normalise(out)


def render_voices(seconds: float, rng: np.random.Generator) -> tuple[np.ndarray, np.ndarray]:
    lead = np.zeros((int(seconds * SR), 2))
    backing = np.zeros_like(lead)
    for start, has_backing, words in SONG:
        cursor = start
        for _, beats, note in words:
            slot = beats * BEAT
            add(lead, cursor, voice(midi_hz(note), slot * SOUNDING))
            click = rng.standard_normal(int(0.002 * SR)) * 0.8
            add(lead, cursor, click)
            if has_backing:
                harmony = voice(midi_hz(note + 4), slot * SOUNDING)
                add(backing, cursor, harmony, left=1.0, right=0.7)
                add(backing, cursor, voice(midi_hz(note + 4) * 1.004, slot * SOUNDING), left=0.7, right=1.0)
            cursor += slot
    return normalise(lead), normalise(backing)


def pitch_contour(lines: list[m.Line], seconds: float) -> list[float]:
    notes = [note for _, _, words in SONG for _, _, note in words]
    spans = [(w.start, w.end, midi_hz(n)) for w, n in zip((w for line in lines for w in line.words), notes)]
    frames = math.ceil(seconds * 1000 / HOP_MS)
    f0 = []
    for i in range(frames):
        t = (i + 0.5) * HOP_MS / 1000
        f0.append(next((round(hz, 2) for a, b, hz in spans if a <= t < b), 0.0))
    return f0


def write_flac(path: Path, data: np.ndarray) -> float:
    path.parent.mkdir(parents=True, exist_ok=True)
    sf.write(str(path), data, SR, format="FLAC", subtype="PCM_16")
    return round(20 * math.log10(float(np.max(np.abs(data))) or 1e-9), 2)


def write_json(path: Path, data: Model | dict | list) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    body = data.to_json_dict() if isinstance(data, Model) else data
    path.write_text(json.dumps(body, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")


def make_demo_track() -> m.Track:
    rng = np.random.default_rng(20261205)
    track_dir = FIXTURES_DIR / "tracks" / DEMO_TRACK_ID
    instrumental = render_instrumental(DURATION, rng)
    lead, backing = render_voices(DURATION, rng)
    peaks = {
        "instrumental": write_flac(track_dir / "stems" / "instrumental.flac", instrumental),
        "lead": write_flac(track_dir / "stems" / "lead.flac", lead),
        "backing": write_flac(track_dir / "stems" / "backing.flac", backing),
    }
    write_flac(FIXTURES_DIR / "audio" / "demo_mix.flac", np.clip(instrumental + lead + backing, -1.0, 1.0))

    lines = build_lines()
    write_json(track_dir / "pitch.json", m.PitchData(hop_ms=HOP_MS, f0=pitch_contour(lines, DURATION)))
    track = m.Track(
        id=DEMO_TRACK_ID,
        title="Demo song (synthetic)",
        artist="The Test Tones",
        duration_sec=DURATION,
        language="en",
        created_at=CREATED,
        source=m.TrackSource(kind="upload", filename="demo_mix.flac"),
        audio=m.Audio(
            loudness_lufs=None,
            stems=m.Stems(
                instrumental=m.Stem(path="stems/instrumental.flac", peak_db=peaks["instrumental"]),
                lead=m.Stem(path="stems/lead.flac", peak_db=peaks["lead"]),
                backing=m.Stem(path="stems/backing.flac", peak_db=peaks["backing"]),
            ),
        ),
        lyrics=m.Lyrics(status=m.LyricsStatus.ALIGNED, source=m.LyricsSource.PROVIDED, revision=0, offset_ms=0, lines=lines),
        pitch=m.PitchRef(path="pitch.json", hop_ms=HOP_MS),
        pipeline=m.PipelineInfo(models={"separate": "synthetic", "split_vocals": "synthetic", "lyrics": "synthetic"}),
    )
    write_json(track_dir / "track.json", track)
    return track


def make_instrumental_track() -> m.Track:
    rng = np.random.default_rng(7)
    seconds = 8.0
    track_dir = FIXTURES_DIR / "tracks" / DEMO_INSTRUMENTAL_TRACK_ID
    instrumental = render_instrumental(seconds, rng)
    lead = np.zeros((int(seconds * SR), 2))
    for i, note in enumerate((60, 64, 67, 72, 67, 64)):
        add(lead, 1.0 + i, voice(midi_hz(note), 0.8))
    lead = normalise(lead)
    peaks = (
        write_flac(track_dir / "stems" / "instrumental.flac", instrumental),
        write_flac(track_dir / "stems" / "lead.flac", lead),
    )
    track = m.Track(
        id=DEMO_INSTRUMENTAL_TRACK_ID,
        title="Demo: no lyrics, no backing stem",
        artist=None,
        duration_sec=seconds,
        language=None,
        created_at=datetime(2026, 12, 5, 11, 0, 0, tzinfo=timezone.utc),
        source=m.TrackSource(kind="youtube", url="https://www.youtube.com/watch?v=demo0000002", video_id="demo0000002"),
        audio=m.Audio(
            stems=m.Stems(
                instrumental=m.Stem(path="stems/instrumental.flac", peak_db=peaks[0]),
                lead=m.Stem(path="stems/lead.flac", peak_db=peaks[1]),
                backing=None,
            )
        ),
        lyrics=m.Lyrics(status=m.LyricsStatus.NONE, source=m.LyricsSource.NONE),
        pitch=None,
        pipeline=m.PipelineInfo(
            models={"separate": "synthetic"},
            warnings=["BACKING_SPLIT_FAILED: lead and backing could not be separated.", "ALIGNMENT_FAILED: no lyrics could be timed."],
        ),
    )
    write_json(track_dir / "track.json", track)
    return track


def make_requests(demo: m.Track) -> tuple[m.JobRequest, m.PipelineRequest]:
    youtube = m.JobRequest(source=m.YoutubeSource(url="https://www.youtube.com/watch?v=demo0000001"))
    upload = m.JobRequest(
        source=m.UploadSource(upload_id="upl_demo00000001"),
        lyrics_text="\n".join(line.text for line in demo.lyrics.lines),
        language="en",
        title="Demo song (synthetic)",
        artist="The Test Tones",
    )
    write_json(FIXTURES_DIR / "requests" / "job.youtube.json", youtube)
    write_json(FIXTURES_DIR / "requests" / "job.upload.json", upload)
    pipeline_youtube = m.PipelineRequest(track_id="trk_fixture00001", job=youtube, models_dir="C:/karaoke/data/models")
    pipeline_upload = m.PipelineRequest(
        track_id="trk_fixture00002", job=upload, upload_path="C:/karaoke/data/uploads/upl_demo00000001/demo_mix.flac",
        models_dir="C:/karaoke/data/models",
    )
    pipeline_realign = m.PipelineRequest(
        track_id=DEMO_TRACK_ID, job=upload, models_dir="C:/karaoke/data/models", only_stages=[m.Stage.LYRICS, m.Stage.FINALIZE]
    )
    write_json(FIXTURES_DIR / "requests" / "pipeline.youtube.json", pipeline_youtube)
    write_json(FIXTURES_DIR / "requests" / "pipeline.upload.json", pipeline_upload)
    write_json(FIXTURES_DIR / "requests" / "pipeline.realign.json", pipeline_realign)
    return youtube, pipeline_youtube


def make_pipeline_runs(pipeline_request: m.PipelineRequest) -> None:
    out_dir = FIXTURES_DIR / "pipeline"
    out_dir.mkdir(parents=True, exist_ok=True)
    for scenario in ("success", "fallback", "fail-download", "fail-oom"):
        events = [e for e in fake_pipeline.iter_events(pipeline_request, scenario) if isinstance(e, Model)]
        text = "".join(json.dumps(e.to_json_dict(), separators=(",", ":")) + "\n" for e in events)
        (out_dir / f"{scenario}.ndjson").write_text(text, encoding="utf-8", newline="\n")


def make_rest_samples(demo: m.Track, other: m.Track, job_request: m.JobRequest) -> m.Job:
    rest = FIXTURES_DIR / "rest"
    running = m.Job(
        id="job_demo00000001", status=m.JobStatus.RUNNING, stage=m.Stage.SEPARATE, progress=0.24, message="chunk 7 of 20",
        request=job_request, created_at=CREATED, updated_at=CREATED,
    )
    failed = running.model_copy(update={
        "id": "job_demo00000002", "status": m.JobStatus.FAILED, "message": None,
        "error": m.ErrorInfo(code=m.ErrorCode.GPU_OOM, message="Ran out of GPU memory at every fallback step.", stage=m.Stage.SEPARATE, retryable=True),
    })
    write_json(rest / "tracks.json", m.TrackList(tracks=[m.TrackSummary.from_track(demo), m.TrackSummary.from_track(other)]))
    write_json(rest / "job.running.json", running)
    write_json(rest / "job.failed.json", failed)
    write_json(rest / "jobs.json", m.JobList(jobs=[running, failed]))
    write_json(rest / "create-job.accepted.json", m.CreateJobResponse(job=running))
    write_json(rest / "create-job.existing.json", m.CreateJobResponse(existing_track_id=other.id))
    write_json(rest / "upload.json", m.UploadResponse(upload_id="upl_demo00000001", filename="demo_mix.flac", size_bytes=1234567))
    write_json(rest / "lyrics-update.json", m.LyricsUpdate(base_revision=0, offset_ms=-40, lines=demo.lyrics.lines[:2]))
    write_json(rest / "realign.json", m.RealignRequest(lyrics_text="Testing one two three\nEvery word should light on time", language="en"))
    write_json(rest / "session.json", m.SessionInfo(
        join_url="https://192.168.1.20:8443/m/?t=devtoken", setup_url="http://192.168.1.20:8080/setup",
        join_qr_svg="<svg xmlns=\"http://www.w3.org/2000/svg\"/>", setup_qr_svg="<svg xmlns=\"http://www.w3.org/2000/svg\"/>",
        lan_ip="192.168.1.20", port=8443, setup_port=8080, token="devtoken",
    ))
    write_json(rest / "settings.json", m.Settings())
    write_json(rest / "health.json", m.Health(
        status="ok", server_version="0.1.0", disk_free_gb=72.5,
        gpu=m.GpuInfo(name="NVIDIA GeForce GTX 1060 6GB", vram_total_mb=6144, vram_free_mb=5300),
        pipeline=m.PipelineHealth(ok=True),
    ))
    write_json(rest / "error.json", m.ApiError(error=m.ErrorInfo(code=m.ErrorCode.NOT_FOUND, message="no track trk_missing00001")))
    write_json(rest / "doctor.json", m.DoctorReport(
        ok=True, gpu=m.GpuInfo(name="NVIDIA GeForce GTX 1060 6GB", vram_total_mb=6144, vram_free_mb=5300),
        checks=[m.DoctorCheck(name="torch sm_61", ok=True, detail="2.8.0+cu126"), m.DoctorCheck(name="ffmpeg", ok=True)],
    ))
    return running


def make_ws_samples(demo: m.Track, running: m.Job) -> None:
    host, phone = "cli_host0001", "cli_phone001"
    ts = 1765000000000
    room = ws.RoomState(
        host_connected=True, host_epoch=1, max_mics=4,
        phones=[ws.PhoneInfo(client_id=phone, name="Sam", color="#ff5c8a", mic=ws.MicStatus.LIVE)],
    )
    completed = running.model_copy(update={"status": m.JobStatus.COMPLETED, "stage": None, "progress": 1.0, "message": None, "track_id": demo.id})
    error = m.ErrorInfo(code=m.ErrorCode.VIDEO_UNAVAILABLE, message="This video is not available.", stage=m.Stage.INGEST)
    failed = running.model_copy(update={"status": m.JobStatus.FAILED, "stage": m.Stage.INGEST, "error": error})
    sdp = "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n"

    # type -> (from, to, payload)
    samples: dict[str, tuple[str, str | None, Model]] = {
        "hello": ("server", phone, ws.Hello(client_id=phone, role=ws.Role.PHONE, name="Sam", color="#ff5c8a", server_ms=ts, room=room)),
        "error": ("server", phone, ws.WsError(code=m.ErrorCode.ROOM_FULL, message="all 4 microphone slots are in use", reply_to="rtc.offer")),
        "time.ping": (phone, None, ws.TimePing(t0=1765000000123.0)),
        "time.pong": ("server", phone, ws.TimePong(t0=1765000000123.0, server_ms=ts + 130)),
        "room.state": ("server", None, room),
        "job.progress": ("server", None, ws.JobProgress(job_id=running.id, stage=m.Stage.SEPARATE, index=2, count=6, progress=0.35, overall=0.225, message="chunk 7 of 20")),
        "job.updated": ("server", None, ws.JobUpdated(job=running)),
        "job.completed": ("server", None, ws.JobCompleted(job_id=running.id, track_id=demo.id, job=completed)),
        "job.failed": ("server", None, ws.JobFailed(job_id=running.id, error=error, job=failed)),
        "tracks.changed": ("server", None, ws.TracksChanged(reason="added", track_id=demo.id)),
        "playback.state": (host, None, ws.PlaybackState(track_id=demo.id, status=ws.PlaybackStatus.PLAYING, position_sec=12.18, at_server_ms=ts, rate=1.0, lyrics_revision=0)),
        "playback.command": (phone, host, ws.PlaybackCommand(action=ws.PlaybackAction.SEEK, position_sec=22.0)),
        "mixer.state": (host, None, ws.MixerState(stems=ws.StemGains(instrumental=1.0, lead=0.0, backing=0.6), mics={phone: ws.MicChannel()})),
        "mixer.command": (phone, host, ws.MixerCommand(path="stems.backing", value=0.4)),
        "queue.state": ("server", None, ws.QueueState(items=[ws.QueueItem(queue_id="q_demo0001", track_id=demo.id, title=demo.title, artist=demo.artist, requested_by="Sam", requested_by_id=phone)])),
        "queue.command": (phone, None, ws.QueueCommand(action=ws.QueueAction.ADD, track_id=demo.id)),
        "mic.state": (phone, None, ws.MicStateMsg(status=ws.MicStatus.LIVE, muted=False, constraints=ws.MicConstraints(echo_cancellation=False, noise_suppression=False, auto_gain_control=False))),
        "mic.level": (host, phone, ws.MicLevel(rms=0.12, peak=0.48, clipping=False, latency_ms=42.0)),
        "mic.panic": (phone, host, ws.MicPanic()),
        "pitch.frames": (phone, host, ws.PitchFrames(start_server_ms=float(ts), hop_ms=20.0, f0=[261.6, 262.1, 0.0, 293.7, 294.0], rms=[0.1, 0.12, 0.01, 0.11, 0.1])),
        "rtc.offer": (phone, host, ws.RtcOffer(conn_id=1, sdp=sdp)),
        "rtc.answer": (host, phone, ws.RtcAnswer(conn_id=1, sdp=sdp + "a=ptime:10\r\n")),
        "rtc.ice": (phone, host, ws.RtcIce(conn_id=1, candidate=ws.IceCandidate(candidate="candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host", sdp_mid="0", sdp_m_line_index=0, username_fragment="abcd"))),
        "rtc.hangup": ("server", phone, ws.RtcHangup(conn_id=None, reason="host_left")),
        "score.update": (host, None, ws.ScoreUpdate(track_id=demo.id, client_id=phone, line_id="l3", line_pct=0.82, points=820, total=2450, streak=3)),
        "score.final": (host, None, ws.ScoreFinal(track_id=demo.id, results=[ws.ScoreResult(client_id=phone, name="Sam", total=5200, accuracy_pct=0.76, rank=1)])),
    }
    missing = set(ws.WS_EVENTS) - set(samples)
    assert not missing, f"no sample for {missing}"
    out_dir = FIXTURES_DIR / "ws"
    for type_, (sender, to, payload) in samples.items():
        envelope = ws.Envelope(type=type_, ts=ts, from_=sender, to=to, payload=payload.to_json_dict())
        write_json(out_dir / f"{type_}.json", envelope)


def main() -> None:
    for name in ("tracks", "audio", "ws", "pipeline", "requests", "rest"):
        shutil.rmtree(FIXTURES_DIR / name, ignore_errors=True)
    demo = make_demo_track()
    other = make_instrumental_track()
    job_request, pipeline_request = make_requests(demo)
    make_pipeline_runs(pipeline_request)
    running = make_rest_samples(demo, other, job_request)
    make_ws_samples(demo, running)

    for track in (demo, other):
        problems = validate_track(track, track_dir=FIXTURES_DIR / "tracks" / track.id, check_audio=True)
        assert not problems, problems
    files = sum(1 for p in FIXTURES_DIR.rglob("*") if p.is_file())
    print(f"wrote {files} fixture files under {FIXTURES_DIR}")


if __name__ == "__main__":
    main()

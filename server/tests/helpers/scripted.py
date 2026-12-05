"""The fake pipeline with one deliberate misbehaviour, chosen by KARAOKE_TEST_MODE.

It is built from the fake pipeline's own `iter_events` and `materialize_track`, so the
event stream is the contract's; only the marked spot differs.

    no-terminal        exits 0 after the first stage, without `done` or `error`
    done-no-manifest   says `done` but writes no track.json
    done-then-linger   a full successful run that then never exits
    error-then-linger  reports an error and then never exits
    wrong-track        says `done` for another track id
    done-exit-1        a full successful run that exits with code 1
    noisy              a successful run with junk on stdout and stderr in between
"""
import argparse
import os
import sys
import time
from pathlib import Path

from karaoke_contracts.fake_pipeline import _emit, iter_events, materialize_track
from karaoke_contracts.models import ErrorCode, EvDone, EvError, EvStageDone, PipelineRequest

parser = argparse.ArgumentParser()
sub = parser.add_subparsers(dest="command", required=True)
run = sub.add_parser("run")
run.add_argument("--request", required=True, type=Path)
run.add_argument("--workdir", required=True, type=Path)
args = parser.parse_args()

mode = os.environ.get("KARAOKE_TEST_MODE", "")
request = PipelineRequest.model_validate_json(args.request.read_text(encoding="utf-8"))
print(f"scripted pipeline: mode={mode}", file=sys.stderr, flush=True)


def linger() -> None:
    while True:
        time.sleep(1)


for event in iter_events(request, "success"):
    if isinstance(event, EvDone):
        if mode != "done-no-manifest":
            materialize_track(request, args.workdir)
        if mode == "wrong-track":
            event = EvDone(track_id="trk_someoneelse1")
    _emit(event)
    if isinstance(event, EvStageDone):
        if mode == "no-terminal":
            sys.exit(0)
        if mode == "error-then-linger":
            _emit(EvError(stage=event.stage, code=ErrorCode.NO_VOCALS_DETECTED, message="No singing was found in this song.", retryable=False))
            linger()
        if mode == "noisy":
            sys.stdout.write("\n   \n")
            sys.stdout.write("x" * (2 * 1024 * 1024) + "\n")  # longer than the server's line buffer
            sys.stdout.write('{"event": "progress", "stage": "nonsense", "progress": 7}\n')  # JSON, but not an event
            sys.stdout.flush()
            sys.stderr.buffer.write(b"caf\xe9 \xff\xfe not utf-8\n")
            sys.stderr.flush()

if mode == "done-then-linger":
    linger()
sys.exit(1 if mode == "done-exit-1" else 0)

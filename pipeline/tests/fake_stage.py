"""A stage child that misbehaves on request, for testing the runner without a GPU.

Started by the runner like a real stage (``python -m tests.fake_stage --params ...``).
``params["fake"]`` picks the behaviour:

    ok        report progress, write params["output"] if given, succeed
    oom       raise the exception torch raises when CUDA memory runs out
    hardoom   print that message on stderr and die without reporting (native crash)
    crash     die silently with a non-zero exit code
    error     fail with UNSUPPORTED_MEDIA
    nomodel   fail with MODEL_DOWNLOAD_FAILED
    warn      succeed after sending a warning
    slow      report progress, sleep params["sleep"] seconds, succeed
    garbage   print junk on stdout before succeeding (must not corrupt the protocol)

Each attempt is appended to params["log"] (one JSON object per line) when given.
"""
from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path
from typing import Any

from karaoke_stagekit.proto import StageFailure, StageIO, run_stage_main


def run(params: dict[str, Any], io: StageIO) -> dict[str, Any]:
    kind = params.get("fake", "ok")
    if params.get("log"):
        with open(params["log"], "a", encoding="utf-8") as handle:
            handle.write(json.dumps({k: params.get(k) for k in ("stage", "attempt", "fake", "label", "device", "segmentSize")}) + "\n")
    io.progress(0.1, "starting", force=True)
    if kind == "oom":
        raise RuntimeError("CUDA out of memory. Tried to allocate 1.20 GiB (GPU 0; 6.00 GiB total capacity; 4.61 GiB already allocated)")
    if kind == "hardoom":
        sys.stderr.write("RuntimeError: CUDA error: out of memory\nCUDA kernel errors might be asynchronously reported\n")
        sys.stderr.flush()
        os._exit(1)
    if kind == "crash":
        os._exit(5)
    if kind == "error":
        raise StageFailure("UNSUPPORTED_MEDIA", "This file cannot be used.")
    if kind == "nomodel":
        raise StageFailure("MODEL_DOWNLOAD_FAILED", "The model could not be downloaded.", retryable=True)
    if kind == "warn":
        io.warning("LRCLIB_MISS", "No lyrics were found online for this song.")
    if kind == "garbage":
        print("a library printed this to stdout")
        os.write(1, b"and this went straight to file descriptor 1\n")
        sys.stderr.write(" 45%|####5     | 9/20 [00:41<00:50,  4.6s/it]\n")
        sys.stderr.flush()
    if kind == "slow":
        time.sleep(float(params.get("sleep", 3)))
    if params.get("output"):
        Path(params["output"]).write_text("done", encoding="utf-8")
    io.progress(1.0, None, force=True)
    return {"label": params.get("label"), "attempt": params.get("attempt"), "offline": os.environ.get("HF_HUB_OFFLINE") == "1"}


if __name__ == "__main__":
    raise SystemExit(run_stage_main(run))

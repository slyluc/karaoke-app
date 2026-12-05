"""Command line: ``python -m karaoke_pipeline run|doctor|fetch-models``."""
from __future__ import annotations

import argparse
import sys
from pathlib import Path


def _utf8_streams() -> None:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace", newline="\n")  # type: ignore[union-attr]
        except Exception:  # noqa: BLE001
            pass


def main(argv: list[str] | None = None) -> int:
    _utf8_streams()
    parser = argparse.ArgumentParser(prog="karaoke_pipeline", description="Karaoke ML pipeline")
    sub = parser.add_subparsers(dest="command", required=True)

    run_parser = sub.add_parser("run", help="process one song (NDJSON events on stdout)")
    run_parser.add_argument("--request", required=True, type=Path, help="PipelineRequest JSON file")
    run_parser.add_argument("--workdir", required=True, type=Path, help="track directory to produce")

    sub.add_parser("doctor", help="check the environment and print a DoctorReport as JSON")

    fetch = sub.add_parser("fetch-models", help="download every model the pipeline can use (one time)")
    fetch.add_argument("--models-dir", type=Path, default=None)
    fetch.add_argument("--minimal", action="store_true", help="only the first-choice models, no fallbacks")
    fetch.add_argument("--languages", default="en,da", help="alignment languages to fetch, comma separated")

    args = parser.parse_args(argv)
    if args.command == "doctor":
        from .doctor import main as doctor_main

        return doctor_main()
    if args.command == "run":
        from .runner import run

        return run(args.request, args.workdir)
    if args.command == "fetch-models":
        from .fetch import main as fetch_main

        languages = [x.strip() for x in args.languages.split(",") if x.strip()]
        return fetch_main(args.models_dir, minimal=args.minimal, languages=languages)
    parser.error("unknown command")
    return 2

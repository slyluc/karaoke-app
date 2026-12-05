"""Locations of the contract assets that live next to the package."""
from __future__ import annotations

from pathlib import Path

CONTRACTS_DIR = Path(__file__).resolve().parent.parent
FIXTURES_DIR = CONTRACTS_DIR / "fixtures"
SCHEMAS_DIR = CONTRACTS_DIR / "schemas"
TS_DIR = CONTRACTS_DIR / "ts"

DEMO_TRACK_ID = "trk_demo00000001"
DEMO_INSTRUMENTAL_TRACK_ID = "trk_demo00000002"


def fixture_track_dir(track_id: str = DEMO_TRACK_ID) -> Path:
    return FIXTURES_DIR / "tracks" / track_id

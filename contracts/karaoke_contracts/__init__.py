"""Shared contracts for the local karaoke app.

    from karaoke_contracts import Track, Job, parse_pipeline_event
    from karaoke_contracts.ws import WS_EVENTS, PlaybackState
    from karaoke_contracts.hub import Hub
    from karaoke_contracts.validate import validate_track
"""
from .base import Model
from .models import *  # noqa: F401,F403
from .models import CONTRACTS_VERSION, SCHEMA_VERSION
from .paths import CONTRACTS_DIR, FIXTURES_DIR, SCHEMAS_DIR

__all__ = ["Model", "CONTRACTS_VERSION", "SCHEMA_VERSION", "CONTRACTS_DIR", "FIXTURES_DIR", "SCHEMAS_DIR"]
__version__ = CONTRACTS_VERSION

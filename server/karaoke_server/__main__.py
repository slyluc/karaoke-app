"""``python -m karaoke_server`` (or the ``karaoke-server`` command) starts the server."""
from __future__ import annotations

from .run import main

if __name__ == "__main__":
    raise SystemExit(main())

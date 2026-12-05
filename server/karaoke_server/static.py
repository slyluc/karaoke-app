"""Hosting the two built frontends.

    /      the player (host screen)   <- web/player/dist
    /m/    the phone page             <- web/mobile/dist   (built with Vite `base: "/m/"`)

Both are single-page apps: a path that is not a file falls back to ``index.html``. When a
build is missing a friendly page says so instead of a bare error. The folders are looked
at on every request, so a build that appears later is served without a restart.
"""
from __future__ import annotations

from dataclasses import dataclass
from html import escape
from pathlib import Path, PurePosixPath

from fastapi import APIRouter, Request
from fastapi.responses import FileResponse, HTMLResponse, RedirectResponse, Response

from .config import Config
from .errors import not_found

# Explicit types: the Windows registry sometimes maps .js to text/plain, which browsers
# refuse for module scripts.
CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".map": "application/json",
    ".webmanifest": "application/manifest+json",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    ".wasm": "application/wasm",
    ".txt": "text/plain; charset=utf-8",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".wav": "audio/wav",
    ".flac": "audio/flac",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
}

CACHE_FOREVER = "public, max-age=31536000, immutable"
CACHE_REVALIDATE = "no-cache"
HASHED_DIRS = ("assets",)  # Vite puts content-hashed files here


@dataclass(frozen=True)
class Frontend:
    title: str  # what a person would call it
    dist: Path
    mount: str  # "/" or "/m/"
    source: str  # project folder, for the build hint
    env_name: str


def _placeholder(frontend: Frontend) -> str:
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Karaoke: not installed yet</title>
<style>
:root {{ color-scheme: light dark; }}
body {{ margin: 0; font: 17px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }}
main {{ max-width: 38rem; margin: 0 auto; padding: 2rem 1rem; }}
h1 {{ font-size: 1.5rem; line-height: 1.25; }}
code {{ word-break: break-all; }}
.box {{ border: 1px solid #8884; border-radius: .75rem; padding: .8rem 1rem; margin: 1rem 0; background: #8882; }}
</style>
</head>
<body>
<main>
<h1>{escape(frontend.title)} is not installed yet</h1>
<p>The karaoke server is running, but this page has not been built on the karaoke computer.
Nothing is broken: one step of the installation is still missing.</p>
<div class="box">
<p><strong>What to do</strong></p>
<p>On the karaoke computer, run the setup script again, or build this page by hand:</p>
<p><code>cd {escape(frontend.source)}</code><br><code>npm install</code><br><code>npm run build</code></p>
<p>Then reload this page. The server does not need a restart.</p>
</div>
<p>For whoever is installing: the server looks for <code>{escape(str(frontend.dist / "index.html"))}</code>.
Another folder can be set with <code>{escape(frontend.env_name)}</code>.</p>
<p><a href="/api/health">Server status</a> · <a href="/setup">Phone setup page</a></p>
</main>
</body>
</html>
"""


def _safe_parts(relative: str) -> tuple[str, ...] | None:
    """Path segments that are safe to look up inside a build folder, or None."""
    if "\\" in relative or "\x00" in relative or ":" in relative:
        return None
    parts = tuple(part for part in PurePosixPath(relative).parts if part != "/")
    for part in parts:
        if part.startswith(".") or part[-1] in ". " or "~" in part:
            return None
    return parts


def _serve(frontend: Frontend, relative: str) -> Response:
    dist = frontend.dist
    index = dist / "index.html"
    parts = _safe_parts(relative)
    if parts is None:
        raise not_found("That file is not part of the karaoke pages.")
    # An address without a file extension is a page of the app; one with an extension is a file.
    wants_page = not parts or relative.endswith("/") or "." not in parts[-1]

    if not index.is_file():
        if wants_page:
            return HTMLResponse(_placeholder(frontend), status_code=503, headers={"Cache-Control": "no-store"})
        raise not_found("That file is not part of the karaoke pages.")

    if parts:
        root = dist.resolve()
        target = (root / Path(*parts)).resolve()
        if target.is_relative_to(root) and target.is_file():
            hashed = parts[0] in HASHED_DIRS
            return FileResponse(
                target,
                media_type=CONTENT_TYPES.get(target.suffix.lower(), "application/octet-stream"),
                headers={"Cache-Control": CACHE_FOREVER if hashed else CACHE_REVALIDATE},
            )
    if not wants_page:
        # A missing script or image must be a 404, not the HTML page in disguise.
        raise not_found("That file is not part of the karaoke pages.")
    # Single-page app: every other address is the app itself.
    return FileResponse(index, media_type=CONTENT_TYPES[".html"], headers={"Cache-Control": CACHE_REVALIDATE})


def create_router(config: Config) -> APIRouter:
    """Routes for both frontends. Include this router last: it ends in a catch-all."""
    router = APIRouter()
    player = Frontend("The karaoke screen", config.player_dist, "/", r"web\player", "KARAOKE_PLAYER_DIST")
    mobile = Frontend("The phone page", config.mobile_dist, "/m/", r"web\mobile", "KARAOKE_MOBILE_DIST")

    @router.api_route("/m", methods=["GET", "HEAD"], include_in_schema=False)
    async def mobile_without_slash(request: Request) -> Response:
        query = request.url.query
        return RedirectResponse("/m/" + (f"?{query}" if query else ""), status_code=307)

    @router.api_route("/m/{path:path}", methods=["GET", "HEAD"], include_in_schema=False)
    async def mobile_page(path: str) -> Response:
        return _serve(mobile, path)

    @router.api_route("/{path:path}", methods=["GET", "HEAD"], include_in_schema=False)
    async def player_page(path: str) -> Response:
        first = path.split("/", 1)[0]
        if first in ("api", "media", "ws"):
            raise not_found("That address does not exist on the karaoke server.")
        return _serve(player, path)

    return router

"""Pages that are open to the LAN: the certificate setup page and the CA download."""
from __future__ import annotations

import asyncio

from fastapi import APIRouter, Request
from fastapi.responses import HTMLResponse, Response

from .access import access_of
from .setup_page import qr_svg, render_setup_page
from .state import ServerState

router = APIRouter()

CA_DOWNLOAD_NAME = "karaoke-ca"


def _state(request: Request) -> ServerState:
    return request.app.state.karaoke


@router.api_route("/setup", methods=["GET", "HEAD"])
@router.api_route("/setup/", methods=["GET", "HEAD"], include_in_schema=False)
async def setup_page(request: Request) -> HTMLResponse:
    state = _state(request)
    access = access_of(request)
    certificates = await asyncio.to_thread(state.certificates)
    # Only someone who already has the room token (or sits at the karaoke computer) is shown the join link.
    may_join = access.local or access.token_ok
    join_url = state.join_url() if may_join else None
    html = render_setup_page(
        ca_name=certificates.ca_name,
        lan_ip=state.lan_ip(),
        https_port=state.config.https_port,
        join_url=join_url,
        join_qr=qr_svg(join_url) if join_url else None,
        user_agent=request.headers.get("user-agent", ""),
        secure=access.secure,
    )
    return HTMLResponse(html, headers={"Cache-Control": "no-store"})


@router.api_route("/ca.crt", methods=["GET", "HEAD"])
async def ca_der(request: Request) -> Response:
    """The CA in DER form. Plain, an iPhone offers to install it as a profile; with
    ``?download=1`` it is sent as a file to save, which is what Android's settings need."""
    certificates = await asyncio.to_thread(_state(request).certificates)
    body = await asyncio.to_thread(certificates.ca_der.read_bytes)
    if "download" in request.query_params:
        return Response(
            body,
            media_type="application/octet-stream",
            headers={"Content-Disposition": f'attachment; filename="{CA_DOWNLOAD_NAME}.crt"', "Cache-Control": "no-store"},
        )
    return Response(body, media_type="application/x-x509-ca-cert", headers={"Cache-Control": "no-store"})


@router.api_route("/ca.pem", methods=["GET", "HEAD"])
async def ca_pem(request: Request) -> Response:
    certificates = await asyncio.to_thread(_state(request).certificates)
    body = await asyncio.to_thread(certificates.ca_pem.read_bytes)
    return Response(
        body,
        media_type="application/x-pem-file",
        headers={"Content-Disposition": f'attachment; filename="{CA_DOWNLOAD_NAME}.pem"', "Cache-Control": "no-store"},
    )

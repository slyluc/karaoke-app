"""Pages that are open to the LAN: the certificate setup page and the CA download."""
from __future__ import annotations

import asyncio
import secrets
import time
from html import escape

from fastapi import APIRouter, Request
from fastapi.responses import HTMLResponse, Response, RedirectResponse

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


def tv_pairing_page(message: str = "", *, enabled: bool = True, status: int = 200) -> HTMLResponse:
    form = """<form method="post" action="/tv">
        <label for="code">Six-digit code from the PC</label>
        <input id="code" name="code" type="text" inputmode="numeric" pattern="[0-9]{6}"
          maxlength="6" minlength="6" autocomplete="off" required autofocus aria-describedby="message">
        <button type="submit">Connect TV</button>
    </form>""" if enabled else "<p>Enable <strong>TV screen</strong> on the PC, then reload this page.</p>"
    return HTMLResponse("""<!doctype html><html lang="en"><head><meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1"><title>Karaoke TV</title>
      <style>body{background:#121322;color:#faf8f3;font:24px sans-serif;margin:0;padding:5vh 8vw}
      main{max-width:680px;margin:auto}h1{font-size:48px}label,input,button{display:block;width:100%;box-sizing:border-box}
      input{font-size:42px;letter-spacing:.25em;padding:16px;margin:16px 0;border-radius:12px;border:2px solid #999}
      button{font-size:28px;padding:20px;border-radius:12px;background:#d9ff82;color:#141524;border:0;cursor:pointer}
      input:focus,button:focus{outline:4px solid #aebcff;outline-offset:4px}
      #message{color:#ffcf9f}</style></head><body><main><h1>Karaoke on your TV</h1>
      <p>On your PC, open <strong>TV screen</strong> to find the pairing code.</p>
      <p id="message" role="alert">""" + escape(message) + "</p>" + form + "</main></body></html>",
      # Native form POSTs use Origin: null under no-referrer, which the access
      # middleware correctly rejects. Preserve the same-origin form Origin here.
      status_code=status, headers={"Cache-Control": "no-store", "Referrer-Policy": "same-origin"})


@router.api_route("/tv", methods=["GET", "HEAD", "POST"])
@router.api_route("/tv/", methods=["GET", "HEAD", "POST"], include_in_schema=False)
async def tv_pair(request: Request) -> Response:
    control = _state(request).access
    if not control.tv_token or not control.tv_code:
        return tv_pairing_page(enabled=False)
    if access_of(request).tv:
        return RedirectResponse("/", status_code=303)
    if request.method != "POST":
        return tv_pairing_page()
    # Global limit prevents brute force even across different client addresses.
    now = time.monotonic()
    control.tv_attempts[:] = [at for at in control.tv_attempts if now - at < 60]
    if len(control.tv_attempts) >= 5:
        response = tv_pairing_page("Too many attempts. Wait one minute and try again.", status=429)
        response.headers["Retry-After"] = "60"
        return response
    control.tv_attempts.append(now)
    async with request.form(max_files=0, max_fields=1, max_part_size=1024) as form:
        code = str(form.get("code", "")).strip()
    if not control.tv_code or not control.tv_token:
        return tv_pairing_page(enabled=False)
    if not secrets.compare_digest(code.encode(), control.tv_code.encode()):
        return tv_pairing_page("That code did not match. Check the six digits on the PC.", status=400)
    response = RedirectResponse("/", status_code=303, headers={"Cache-Control": "no-store"})
    response.set_cookie("karaoke_tv", control.tv_token, httponly=True, samesite="strict", path="/")
    return response

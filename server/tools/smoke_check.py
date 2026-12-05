"""Real-start check: launch the server as its own process and talk to both listeners.

    uv run --project server python server/tools/smoke_check.py [--data-dir DIR] [--real-pipeline]

It binds to 127.0.0.1 only (so Windows shows no firewall question), uses a throw-away data
directory and, unless --real-pipeline is given, the contracts' fake pipeline. Checks:

  1. http://localhost:8080/api/health answers
  2. https://localhost:8443/api/health answers when the generated CA is the only trusted root
  3. the setup page renders and offers the CA
  4. /api/session gives a join link with the room token
  5. a WebSocket host connection gets `hello`, and a (fake) job runs to `job.completed`
  6. Ctrl+Break stops the server cleanly, even with the socket open, and frees both ports

Exit code 0 means every check passed.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

HTTP_PORT = int(os.environ.get("KARAOKE_HTTP_PORT", "8080"))
HTTPS_PORT = int(os.environ.get("KARAOKE_HTTPS_PORT", "8443"))
results: list[tuple[bool, str, str]] = []


def record(ok: bool, name: str, evidence: str) -> None:
    results.append((ok, name, evidence))
    print(f"{'PASS' if ok else 'FAIL'}  {name}: {evidence}", flush=True)


def port_open(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.5)
        return sock.connect_ex(("127.0.0.1", port)) == 0


def fetch(url: str, context: ssl.SSLContext | None = None, data: bytes | None = None) -> tuple[int, dict[str, str], bytes]:
    request = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"} if data else {})
    try:
        with urllib.request.urlopen(request, timeout=10, context=context) as response:
            return response.status, {k.lower(): v for k, v in response.headers.items()}, response.read()
    except urllib.error.HTTPError as exc:
        return exc.code, {k.lower(): v for k, v in exc.headers.items()}, exc.read()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--data-dir", type=Path, help="data directory to use (default: a temporary one, removed afterwards)")
    parser.add_argument("--real-pipeline", action="store_true", help="use the configured pipeline instead of the fake one (skips the job check)")
    args = parser.parse_args()

    for port in (HTTP_PORT, HTTPS_PORT):
        if port_open(port):
            print(f"Port {port} is already in use: stop the running karaoke server first.")
            return 2

    temporary = args.data_dir is None
    data_dir = (args.data_dir or Path(tempfile.mkdtemp(prefix="karaoke-smoke-"))).resolve()
    data_dir.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ, KARAOKE_DATA_DIR=str(data_dir), KARAOKE_BIND_HOST="127.0.0.1", PYTHONIOENCODING="utf-8")
    if not args.real_pipeline:
        env["KARAOKE_PIPELINE_CMD"] = json.dumps([sys.executable, "-m", "karaoke_contracts.fake_pipeline"])
        env["KARAOKE_FAKE_STEP_SEC"] = "0.02"
    log_path = data_dir / "smoke-server.log"
    flags = subprocess.CREATE_NEW_PROCESS_GROUP if sys.platform == "win32" else 0

    with open(log_path, "w", encoding="utf-8") as log_file:
        server = subprocess.Popen(
            [sys.executable, "-m", "karaoke_server"], env=env, stdout=log_file, stderr=subprocess.STDOUT, creationflags=flags
        )
        try:
            started = time.time()
            while time.time() - started < 60 and server.poll() is None and not (port_open(HTTP_PORT) and port_open(HTTPS_PORT)):
                time.sleep(0.1)
            if server.poll() is not None or not port_open(HTTPS_PORT):
                record(False, "server starts", f"exit code {server.poll()}, see {log_path}")
                return 1
            record(True, "server starts", f"both ports open after {time.time() - started:.1f} s (pid {server.pid})")

            # 1. plain HTTP on localhost
            status, _, body = fetch(f"http://localhost:{HTTP_PORT}/api/health")
            health = json.loads(body)
            record(status == 200 and "status" in health, "http health", f"{status} {json.dumps(health, separators=(',', ':'))[:160]}")

            # 2. HTTPS, trusting only the generated CA
            ca_path = data_dir / "certs" / "ca.pem"
            context = ssl.create_default_context(cafile=str(ca_path))
            status, _, body = fetch(f"https://localhost:{HTTPS_PORT}/api/health", context)
            record(status == 200, "https health with the generated CA as trust root", f"{status} status={json.loads(body).get('status')} verify_mode={context.verify_mode.name} check_hostname={context.check_hostname}")
            try:
                fetch(f"https://localhost:{HTTPS_PORT}/api/health", ssl.create_default_context())
                record(False, "https is refused without the CA", "the system trust store accepted the certificate?!")
            except (ssl.SSLError, urllib.error.URLError) as exc:
                record(True, "https is refused without the CA", type(getattr(exc, "reason", exc)).__name__)
            status, _, _ = fetch(f"https://127.0.0.1:{HTTPS_PORT}/api/health", context)
            record(status == 200, "https by IP address (IP-type SAN)", f"{status} for https://127.0.0.1:{HTTPS_PORT}")

            # 3. setup page and CA download
            status, headers, body = fetch(f"http://localhost:{HTTP_PORT}/setup")
            page = body.decode("utf-8")
            record(
                status == 200 and "Set up your phone for karaoke" in page and "Certificate Trust Settings" in page,
                "setup page renders",
                f"{status} {headers.get('content-type')} {len(body)} bytes, title found",
            )
            status, headers, body = fetch(f"http://localhost:{HTTP_PORT}/ca.crt")
            record(status == 200 and body == (data_dir / "certs" / "ca.crt").read_bytes(), "CA download", f"{status} {headers.get('content-type')} {len(body)} bytes")

            # 4. session
            status, _, body = fetch(f"http://localhost:{HTTP_PORT}/api/session")
            session = json.loads(body)
            record(status == 200 and session["joinUrl"].endswith(session["token"]), "session", f"{status} joinUrl={session['joinUrl'].split('?')[0]}?t=<token> lanIp={session['lanIp']}")

            # 4b. the two web pages: the built page, or the "not installed yet" page when there is no build
            for name, url, ctx in (
                ("karaoke screen at /", f"http://localhost:{HTTP_PORT}/", None),
                ("phone page at /m/", f"https://localhost:{HTTPS_PORT}/m/", context),
            ):
                status, headers, body = fetch(url, ctx)
                text = body.decode("utf-8", errors="replace")
                placeholder = status == 503 and "is not installed yet" in text
                kind = "built page" if status == 200 else "placeholder page (no build found)" if placeholder else "unexpected answer"
                record(status == 200 or placeholder, name, f"{status} {headers.get('content-type')} {kind}")

            # 5. WebSocket and a job
            from websockets.sync.client import connect

            with connect(f"wss://localhost:{HTTPS_PORT}/ws?role=host", ssl=context, open_timeout=10) as live:
                hello = json.loads(live.recv(timeout=10))
                record(hello["type"] == "hello" and hello["payload"]["role"] == "host", "websocket hello over wss", f"type={hello['type']} clientId={hello['payload']['clientId']}")
                if not args.real_pipeline:
                    request = json.dumps({"source": {"kind": "youtube", "url": "https://www.youtube.com/watch?v=demo0000001"}}).encode()
                    status, _, body = fetch(f"http://localhost:{HTTP_PORT}/api/jobs", data=request)
                    job_id = json.loads(body)["job"]["id"]
                    seen: list[str] = []
                    deadline = time.time() + 60
                    while time.time() < deadline and "job.completed" not in seen and "job.failed" not in seen:
                        seen.append(json.loads(live.recv(timeout=30))["type"])
                    status, _, body = fetch(f"https://localhost:{HTTPS_PORT}/api/tracks", context)
                    tracks = json.loads(body)["tracks"]
                    record("job.completed" in seen and len(tracks) == 1, "job through the real listeners", f"{job_id}: {seen.count('job.progress')} progress events then {seen[-1]}; library has {len(tracks)} track")

                # 6. clean stop with the socket still open
                stop_started = time.time()
                if sys.platform == "win32":
                    server.send_signal(signal.CTRL_BREAK_EVENT)
                else:
                    server.send_signal(signal.SIGTERM)
                try:
                    code = server.wait(timeout=30)
                except subprocess.TimeoutExpired:
                    code = None
                close_code = None
                try:
                    live.recv(timeout=2)
                except Exception as exc:  # the server said goodbye
                    close_code = getattr(getattr(exc, "rcvd", None), "code", None)
                freed = not port_open(HTTP_PORT) and not port_open(HTTPS_PORT)
                record(code == 0 and freed, "clean stop", f"exit code {code} after {time.time() - stop_started:.1f} s, socket closed with {close_code}, ports freed: {freed}")
        finally:
            if server.poll() is None:
                server.kill()
                server.wait(timeout=10)

    failed = [name for ok, name, _ in results if not ok]
    if failed:
        print(f"\n{len(failed)} check(s) failed: {', '.join(failed)}\n--- server log ({log_path}) ---")
        print(log_path.read_text(encoding="utf-8", errors="replace")[-4000:])
    else:
        print(f"\nAll {len(results)} checks passed.")
    if temporary:
        shutil.rmtree(data_dir, ignore_errors=True)
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())

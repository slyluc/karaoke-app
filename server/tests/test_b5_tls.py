"""B5: certificates, the plain-HTTP listener, the setup page, /api/session and LAN detection."""
from __future__ import annotations

import ipaddress
import ssl
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import ExtendedKeyUsageOID
from karaoke_contracts import models as m

from karaoke_server import certs
from karaoke_server.access import host_name
from karaoke_server.certs import desired_names, ensure_certificates
from karaoke_server.netinfo import LocalAddresses, machine_addresses, machine_ipv4_addresses, normalize_ip, pick_lan_ip
from karaoke_server.run import RedactToken, StartupError, banner, bind_listener, make_ssl_context
from karaoke_server.setup_page import detect_platform, qr_svg

from .conftest import HTTP, LOCAL_ADDR, PHONE_ADDR, Harness

LAN_IP = "192.168.1.20"
IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1"
IPHONE_CHROME = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1"
ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"


def load_cert(path: Path) -> x509.Certificate:
    return x509.load_pem_x509_certificate(path.read_bytes())


def handshake(server_context: ssl.SSLContext, ca_pem: Path, server_name: str) -> dict:
    """A complete TLS handshake in memory: the client trusts only our CA and checks the name."""
    client_context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    client_context.load_verify_locations(cafile=str(ca_pem))
    assert client_context.verify_mode == ssl.CERT_REQUIRED and client_context.check_hostname
    to_server, to_client = ssl.MemoryBIO(), ssl.MemoryBIO()
    client = client_context.wrap_bio(to_client, to_server, server_hostname=server_name)
    server = server_context.wrap_bio(to_server, to_client, server_side=True)
    for _ in range(20):
        done = 0
        for side in (client, server):
            try:
                side.do_handshake()
                done += 1
            except ssl.SSLWantReadError:
                pass
        if done == 2:
            return {"cert": client.getpeercert(), "version": client.version()}
    raise AssertionError("handshake did not finish")


# --------------------------------------------------------------------------- certificates


def test_leaf_certificate_follows_the_rules(tmp_path: Path) -> None:
    folder = tmp_path / "certs with space"
    result = ensure_certificates(folder, hostname="Karaoke-PC", ipv4_addresses=["192.168.1.20", "10.0.0.5"])
    assert result.ca_created and result.leaf_issued
    ca, leaf = load_cert(result.ca_pem), load_cert(result.leaf_cert)

    # subject alternative names: host names as DNS entries, addresses as IP entries
    san = leaf.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
    assert set(san.get_values_for_type(x509.DNSName)) == {"localhost", "karaoke-pc", "karaoke-pc.local"}
    assert set(san.get_values_for_type(x509.IPAddress)) == {
        ipaddress.ip_address("127.0.0.1"), ipaddress.ip_address("::1"),
        ipaddress.ip_address("192.168.1.20"), ipaddress.ip_address("10.0.0.5"),
    }
    assert result.dns_names == ("localhost", "karaoke-pc", "karaoke-pc.local")
    assert result.ip_addresses == ("127.0.0.1", "::1", "192.168.1.20", "10.0.0.5")

    # extended key usage, key, signature, validity
    eku = leaf.extensions.get_extension_for_class(x509.ExtendedKeyUsage).value
    assert list(eku) == [ExtendedKeyUsageOID.SERVER_AUTH]
    public_key = leaf.public_key()
    assert isinstance(public_key, rsa.RSAPublicKey) and public_key.key_size >= 2048
    assert isinstance(leaf.signature_hash_algorithm, hashes.SHA256)
    lifetime = leaf.not_valid_after_utc - leaf.not_valid_before_utc
    assert timedelta(days=300) < lifetime <= timedelta(days=825)
    now = datetime.now(timezone.utc)
    assert leaf.not_valid_before_utc < now < leaf.not_valid_after_utc
    assert leaf.extensions.get_extension_for_class(x509.BasicConstraints).value.ca is False
    usage = leaf.extensions.get_extension_for_class(x509.KeyUsage).value
    assert usage.digital_signature and usage.key_encipherment and not usage.key_cert_sign

    # signed by our CA, which is a real CA certificate
    leaf.verify_directly_issued_by(ca)
    ca.verify_directly_issued_by(ca)
    assert leaf.issuer == ca.subject
    ca_constraints = ca.extensions.get_extension_for_class(x509.BasicConstraints)
    assert ca_constraints.critical and ca_constraints.value.ca and ca_constraints.value.path_length == 0
    assert ca.extensions.get_extension_for_class(x509.KeyUsage).value.key_cert_sign
    ca_key = ca.public_key()
    assert isinstance(ca_key, rsa.RSAPublicKey) and ca_key.key_size >= 2048
    assert isinstance(ca.signature_hash_algorithm, hashes.SHA256)
    assert result.ca_name == "Karaoke Local CA (karaoke-pc)"

    # the files: PEM and DER forms of the CA are the same certificate; the key fits the leaf
    assert x509.load_der_x509_certificate(result.ca_der.read_bytes()) == ca
    key = serialization.load_pem_private_key(result.leaf_key.read_bytes(), password=None)
    assert isinstance(key, rsa.RSAPrivateKey) and key.public_key().public_numbers() == public_key.public_numbers()
    assert sorted(p.name for p in folder.iterdir()) == ["ca.crt", "ca.key", "ca.pem", "server.key", "server.pem"]

    # and a TLS client that trusts only this CA accepts the server under each of its names
    context = make_ssl_context(result)
    for name in ("localhost", "127.0.0.1", "192.168.1.20", "10.0.0.5", "karaoke-pc", "karaoke-pc.local"):
        assert handshake(context, result.ca_pem, name)["version"] in ("TLSv1.2", "TLSv1.3"), name
    with pytest.raises(ssl.SSLCertVerificationError):
        handshake(context, result.ca_pem, "192.168.1.99")
    with pytest.raises(ssl.SSLCertVerificationError):
        handshake(context, result.ca_pem, "example.com")


def test_ca_is_kept_and_the_leaf_follows_the_addresses(tmp_path: Path) -> None:
    first = ensure_certificates(tmp_path, hostname="pc", ipv4_addresses=["192.168.1.20"])
    ca_bytes, ca_key_bytes = first.ca_pem.read_bytes(), (tmp_path / "ca.key").read_bytes()
    leaf_serial = load_cert(first.leaf_cert).serial_number

    same = ensure_certificates(tmp_path, hostname="pc", ipv4_addresses=["192.168.1.20"])
    assert not same.ca_created and not same.leaf_issued
    assert load_cert(same.leaf_cert).serial_number == leaf_serial, "nothing changed, nothing re-issued"

    moved = ensure_certificates(tmp_path, hostname="pc", ipv4_addresses=["192.168.1.77", "192.168.56.1"])
    assert not moved.ca_created and moved.leaf_issued
    assert first.ca_pem.read_bytes() == ca_bytes and (tmp_path / "ca.key").read_bytes() == ca_key_bytes, "phones keep trusting the same CA"
    leaf = load_cert(moved.leaf_cert)
    assert leaf.serial_number != leaf_serial
    assert moved.ip_addresses == ("127.0.0.1", "::1", "192.168.1.77", "192.168.56.1")
    leaf.verify_directly_issued_by(load_cert(moved.ca_pem))
    context = make_ssl_context(moved)
    handshake(context, moved.ca_pem, "192.168.1.77")
    with pytest.raises(ssl.SSLCertVerificationError):
        handshake(context, moved.ca_pem, "192.168.1.20")

    renamed = ensure_certificates(tmp_path, hostname="party-pc", ipv4_addresses=["192.168.1.77", "192.168.56.1"])
    assert renamed.leaf_issued and not renamed.ca_created and "party-pc" in renamed.dns_names


def test_leaf_is_renewed_before_it_expires_and_repaired_when_damaged(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    first = ensure_certificates(tmp_path, hostname="pc", ipv4_addresses=["192.168.1.20"])
    ca_bytes = first.ca_pem.read_bytes()
    real_now = certs._now

    monkeypatch.setattr(certs, "_now", lambda: real_now() + timedelta(days=certs.LEAF_VALID_DAYS - 40))
    assert not ensure_certificates(tmp_path, hostname="pc", ipv4_addresses=["192.168.1.20"]).leaf_issued
    monkeypatch.setattr(certs, "_now", lambda: real_now() + timedelta(days=certs.LEAF_VALID_DAYS - 20))
    renewed = ensure_certificates(tmp_path, hostname="pc", ipv4_addresses=["192.168.1.20"])
    assert renewed.leaf_issued and not renewed.ca_created and renewed.ca_pem.read_bytes() == ca_bytes
    monkeypatch.setattr(certs, "_now", real_now)

    (tmp_path / "server.key").unlink()
    assert ensure_certificates(tmp_path, hostname="pc", ipv4_addresses=["192.168.1.20"]).leaf_issued
    (tmp_path / "server.pem").write_text("not a certificate", encoding="utf-8")
    assert ensure_certificates(tmp_path, hostname="pc", ipv4_addresses=["192.168.1.20"]).leaf_issued
    (tmp_path / "ca.crt").unlink()
    repaired = ensure_certificates(tmp_path, hostname="pc", ipv4_addresses=["192.168.1.20"])
    assert not repaired.ca_created and not repaired.leaf_issued and repaired.ca_der.is_file()

    # Without its private key the CA cannot sign anything: a new one is made (and phones must install it).
    (tmp_path / "ca.key").unlink()
    replaced = ensure_certificates(tmp_path, hostname="pc", ipv4_addresses=["192.168.1.20"])
    assert replaced.ca_created and replaced.leaf_issued and replaced.ca_pem.read_bytes() != ca_bytes
    load_cert(replaced.leaf_cert).verify_directly_issued_by(load_cert(replaced.ca_pem))


def test_names_that_go_into_the_certificate() -> None:
    assert desired_names("Karaoke-PC", ["192.168.1.20"]) == (["localhost", "karaoke-pc", "karaoke-pc.local"], ["127.0.0.1", "::1", "192.168.1.20"])
    assert desired_names("pc.home.lan", []) == (["localhost", "pc.home.lan"], ["127.0.0.1", "::1"])
    assert desired_names("Bjørn's PC", [])[0] == ["localhost"], "a name a certificate cannot hold is left out"
    assert desired_names("blåbær", [])[0] == ["localhost", "xn--blbr-roah", "xn--blbr-roah.local"]
    dns, ips = desired_names("pc", ["10.0.0.5", "10.0.0.5"], ("Karaoke.LAN", "192.168.5.5", "not valid!"))
    assert dns == ["localhost", "pc", "pc.local", "karaoke.lan"] and ips == ["127.0.0.1", "::1", "10.0.0.5", "192.168.5.5"]


def test_the_server_certificate_covers_this_machine(make_server: Callable[..., Harness]) -> None:
    server = make_server(lan_ip_override=LAN_IP, extra_hosts=("karaoke.lan",)).start()
    result = server.state.certificates()
    assert result.leaf_cert.parent == server.config.certs_dir
    for address in machine_ipv4_addresses():
        assert address in result.ip_addresses, "every local IPv4 address is in the certificate"
    assert LAN_IP in result.ip_addresses and "karaoke.lan" in result.dns_names and "localhost" in result.dns_names
    context = make_ssl_context(result)
    handshake(context, result.ca_pem, "localhost")
    handshake(context, result.ca_pem, LAN_IP)


# --------------------------------------------------------------------------- session and QR codes


def test_session_info(make_server: Callable[..., Harness]) -> None:
    server = make_server(lan_ip_override=LAN_IP).start()
    response = server.local.get("/api/session")
    assert response.status_code == 200
    session = m.SessionInfo.model_validate(response.json())
    assert session.token == server.token and len(session.token) >= 16
    assert session.lan_ip == LAN_IP and session.port == 8443 and session.setup_port == 8080
    assert session.join_url == f"https://{LAN_IP}:8443/m/?t={server.token}"
    assert session.setup_url == f"http://{LAN_IP}:8080/setup?t={server.token}"

    for svg, text in ((session.join_qr_svg, session.join_url), (session.setup_qr_svg, session.setup_url)):
        root = ET.fromstring(svg)
        assert root.tag.endswith("svg") and root.get("viewBox") and root.get("width") == root.get("height")
        assert svg == qr_svg(text), "the code is the QR code of exactly that link"
        assert "#ffffff" in svg.lower() or "#fff" in svg.lower(), "white background, so it scans on a dark page"
    assert session.join_qr_svg != session.setup_qr_svg

    # local only, even with the token
    refused = server.phone().get("/api/session")
    assert refused.status_code == 403 and refused.json()["error"]["code"] == "FORBIDDEN"
    assert server.client().get("/api/session").status_code == 401
    # the host page on the plain listener gets it too
    assert server.client(LOCAL_ADDR, base_url=HTTP).get("/api/session").json()["token"] == server.token

    old = server.token
    server.restart()
    assert server.local.get("/api/session").json()["token"] != old, "a new token at every start"


def test_banner_shows_where_to_go(make_server: Callable[..., Harness]) -> None:
    server = make_server(lan_ip_override=LAN_IP).start()
    text = banner(server.state)
    assert "http://localhost:8080/" in text and f"http://{LAN_IP}:8080/setup" in text and f"https://{LAN_IP}:8443/m/?t=" in text
    local_only = make_server(bind_host="127.0.0.1")
    local_only.config = local_only.config.with_changes(data_dir=local_only.config.data_dir.with_name("data dir 2"))
    assert "cannot connect" in banner(local_only.start().state)


def test_a_busy_port_is_explained_in_plain_words() -> None:
    holder = None
    try:
        holder = bind_listener("127.0.0.1", 8443, "the secure karaoke address", "KARAOKE_HTTPS_PORT")
    except StartupError:
        pass  # something else already has the port: it is busy either way
    try:
        with pytest.raises(StartupError) as refused:
            bind_listener("127.0.0.1", 8443, "the secure karaoke address", "KARAOKE_HTTPS_PORT")
        message = str(refused.value)
        assert "Cannot open port 8443 for the secure karaoke address" in message and "KARAOKE_HTTPS_PORT" in message
        assert "already in use" in message or "another program is using it" in message
    finally:
        if holder is not None:
            holder.close()


def test_the_room_token_is_kept_out_of_log_lines() -> None:
    import logging

    redact = RedactToken()
    record = logging.LogRecord("uvicorn.error", logging.INFO, __file__, 1, '%s - "WebSocket %s" [accepted]', ("198.51.100.50:40000", "/ws?role=phone&t=SECRETtoken_-1&name=Sam"), None)
    assert redact.filter(record) and record.getMessage() == '198.51.100.50:40000 - "WebSocket /ws?role=phone&t=***&name=Sam" [accepted]'
    record = logging.LogRecord("x", logging.INFO, __file__, 1, "join link %s", ("https://192.168.1.20:8443/m/?t=abcDEF",), None)
    assert redact.filter(record) and record.getMessage() == "join link https://192.168.1.20:8443/m/?t=***"
    record = logging.LogRecord("x", logging.INFO, __file__, 1, "track %s added", ("trk_demo00000001",), None)
    assert redact.filter(record) and record.getMessage() == "track trk_demo00000001 added"


# --------------------------------------------------------------------------- the plain-HTTP listener


def test_plain_listener_gives_other_devices_only_the_setup_page(make_server: Callable[..., Harness]) -> None:
    server = make_server(lan_ip_override=LAN_IP).start()
    ca = load_cert(server.state.certificates().ca_pem)
    phone = server.client(PHONE_ADDR, base_url=HTTP)  # no token: anyone on the Wi-Fi

    page = phone.get("/setup", headers={"User-Agent": IPHONE})
    assert page.status_code == 200 and page.headers["content-type"].startswith("text/html")
    html = page.text
    for needed in (
        "Safari", "Profile Downloaded", "Certificate Trust Settings", "full trust",  # iPhone
        "Security &amp; privacy", "More security settings", "Encryption &amp; credentials",
        "Install a certificate", "CA certificate", "screen lock",  # Android
        "same Wi-Fi", "guest Wi-Fi", "client isolation", "DHCP reservation",  # network
        'href="/ca.crt"', 'href="/ca.crt?download=1"', 'href="/ca.pem"',
        "Karaoke Local CA",
    ):
        assert needed in html, needed
    assert "<script" not in html and "http://" not in html.replace(f"http://{LAN_IP}", ""), "self-contained page"
    assert server.token not in html and "/m/?t=" not in html, "the join link is not given to just anyone"
    assert f"https://{LAN_IP}:8443/m/" in html, "but the page says where the join code leads"
    assert phone.head("/setup").status_code == 200

    # arriving from the setup QR code (which carries the token): the join link and its QR code are there
    invited = phone.get(f"/setup?t={server.token}", headers={"User-Agent": ANDROID})
    join_url = f"https://{LAN_IP}:8443/m/?t={server.token}"
    assert f'href="{join_url}"' in invited.text and qr_svg(join_url) in invited.text
    assert server.token not in phone.get("/setup?t=wrong").text

    # the CA, in both forms
    inline = phone.get("/ca.crt")
    assert inline.status_code == 200 and inline.headers["content-type"] == "application/x-x509-ca-cert"
    assert "content-disposition" not in inline.headers, "an iPhone offers to install it as a profile"
    assert x509.load_der_x509_certificate(inline.content) == ca
    download = phone.get("/ca.crt?download=1")
    assert download.headers["content-type"] == "application/octet-stream"
    assert download.headers["content-disposition"] == 'attachment; filename="karaoke-ca.crt"'
    assert download.content == inline.content
    pem = phone.get("/ca.pem")
    assert pem.status_code == 200 and x509.load_pem_x509_certificate(pem.content) == ca
    assert pem.headers["content-disposition"] == 'attachment; filename="karaoke-ca.pem"'
    assert b"PRIVATE KEY" not in pem.content + inline.content

    # Root leads to TV pairing; other pages lead to setup. API and media stay closed.
    for path in ("/", "/m/", "/m/?t=" + server.token, "/index.html", "/anything/else"):
        redirect = phone.get(path)
        assert redirect.status_code == 302 and redirect.headers["location"] == ("/tv" if path == "/" else "/setup"), path
    for path in ("/api/health", "/api/tracks", "/api/session", "/media/trk_demo00000001/stems/lead.flac", "/ca.key", "/server.key"):
        with_token = server.client(PHONE_ADDR, base_url=HTTP, token=server.token).get(path)
        if path.startswith(("/api", "/media")):
            assert with_token.status_code == 403 and with_token.json()["error"]["code"] == "FORBIDDEN", path
        else:
            assert with_token.status_code == 302, path
    assert server.client(PHONE_ADDR, base_url=HTTP, token=server.token).post("/api/jobs", json={}).status_code == 403
    assert phone.post("/setup").status_code == 403


def test_plain_listener_serves_the_whole_app_to_this_computer(make_server: Callable[..., Harness]) -> None:
    server = make_server(lan_ip_override=LAN_IP).start()
    host = server.client(LOCAL_ADDR, base_url=HTTP)
    assert host.get("/api/health").status_code == 200
    assert host.get("/api/tracks").json() == {"tracks": []}
    assert host.put("/api/settings", json=m.Settings(max_duration_sec=300).to_json_dict()).status_code == 200
    page = host.get("/setup")
    assert page.status_code == 200 and f"/m/?t={server.token}" in page.text, "at the karaoke computer the join link is shown"


def test_setup_page_on_the_secure_listener_and_per_phone(make_server: Callable[..., Harness]) -> None:
    server = make_server(lan_ip_override=LAN_IP).start()
    secure = server.client(PHONE_ADDR).get("/setup")
    assert secure.status_code == 200 and "already trusts" in secure.text
    assert server.client(PHONE_ADDR).get("/ca.pem").status_code == 200

    phone = server.client(PHONE_ADDR, base_url=HTTP)
    iphone = phone.get("/setup", headers={"User-Agent": IPHONE}).text
    assert "<details open>\n<summary><h2>iPhone or iPad" in iphone and "<details>\n<summary><h2>Android" in iphone
    assert "Please open this page in Safari" not in iphone
    android = phone.get("/setup", headers={"User-Agent": ANDROID}).text
    assert "<details>\n<summary><h2>iPhone or iPad" in android and "<details open>\n<summary><h2>Android" in android
    assert "Please open this page in Safari" in phone.get("/setup", headers={"User-Agent": IPHONE_CHROME}).text
    desktop = phone.get("/setup", headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"}).text
    assert desktop.count("<details open>") == 2, "unknown device: both sets of steps are shown"

    assert detect_platform(IPHONE) == ("ios", False) and detect_platform(IPHONE_CHROME) == ("ios", True)
    assert detect_platform(ANDROID) == ("android", False) and detect_platform("") == ("other", False)


# --------------------------------------------------------------------------- addresses


def test_choosing_the_lan_address() -> None:
    assert pick_lan_ip(["10.8.0.2", "192.168.1.20"], "192.168.1.20") == "192.168.1.20"
    assert pick_lan_ip(["169.254.10.10", "192.168.1.20"], None) == "192.168.1.20", "home-network addresses first"
    assert pick_lan_ip(["100.64.0.7", "192.168.1.20"], "100.64.0.7") == "192.168.1.20", "a VPN default route does not win"
    assert pick_lan_ip(["100.64.0.7"], "100.64.0.7") == "100.64.0.7"
    assert pick_lan_ip(["169.254.10.10", "203.0.113.9"], None) == "203.0.113.9"
    assert pick_lan_ip(["169.254.10.10"], None) == "169.254.10.10"
    assert pick_lan_ip([], None) == "127.0.0.1"


def test_local_address_detection(make_server: Callable[..., Harness]) -> None:
    assert normalize_ip("::ffff:192.168.1.20") == "192.168.1.20"
    assert normalize_ip("fe80::1%12") == "fe80::1" and normalize_ip("[::1]") == "::1"
    assert normalize_ip("testclient") is None and normalize_ip(None) is None

    local = LocalAddresses()
    for address in ("127.0.0.1", "127.8.9.10", "::1", "::ffff:127.0.0.1", *machine_addresses()):
        assert local.is_local(address), address
    for address in ("198.51.100.50", "192.0.2.1", "testclient", "", None, "2001:db8::1"):
        assert not local.is_local(address), address
    assert {"127.0.0.1", "::1"} <= machine_addresses()
    assert all(ipaddress.ip_address(a).version == 4 and not a.startswith("127.") for a in machine_ipv4_addresses())

    assert host_name("192.168.1.20:8443") == "192.168.1.20" and host_name("[::1]:8080") == "::1"
    assert host_name("LocalHost") == "localhost" and host_name("karaoke-pc:8443") == "karaoke-pc" and host_name(None) is None

    server = make_server(lan_ip_override=LAN_IP).start()
    assert server.state.lan_ip() == LAN_IP and server.state.hub.lan_ip == LAN_IP, "KARAOKE_LAN_IP overrides detection"
    detected = make_server()
    detected.config = detected.config.with_changes(data_dir=detected.config.data_dir.with_name("data dir 2"))
    detected.start()
    assert detected.state.lan_ip() in {*machine_ipv4_addresses(), "127.0.0.1"}

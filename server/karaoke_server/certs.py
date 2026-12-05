"""Local HTTPS certificates.

Phones only allow microphone use on secure pages, so the server has its own tiny
certificate authority:

- a **root CA**, created once and then kept for good. Each phone installs and trusts it
  once (the setup page explains how);
- a **leaf certificate** for the server itself, signed by that CA and issued again
  whenever the machine's addresses change or it nears its end date. Because the CA stays
  the same, phones never have to repeat the setup.

The leaf follows the rules Apple enforces for certificates from user-installed CAs:
subject alternative names (IP-type entries for addresses), serverAuth extended key usage,
SHA-256 signature, RSA 2048 or larger, valid for at most 825 days.

Nothing here touches the operating system's trust store.
"""
from __future__ import annotations

import ipaddress
import logging
import os
import re
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path

from cryptography import x509
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

log = logging.getLogger("karaoke.certs")

CA_KEY_FILE = "ca.key"
CA_PEM_FILE = "ca.pem"
CA_DER_FILE = "ca.crt"
LEAF_KEY_FILE = "server.key"
LEAF_CERT_FILE = "server.pem"

CA_KEY_BITS = 3072
LEAF_KEY_BITS = 2048
CA_VALID_DAYS = 3650
LEAF_VALID_DAYS = 397  # well inside Apple's 825-day limit
MAX_LEAF_VALID_DAYS = 825
RENEW_BEFORE_DAYS = 30

_DNS_LABEL_RE = re.compile(r"^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$")
_lock = threading.Lock()


@dataclass(frozen=True)
class CertificateSet:
    ca_pem: Path
    ca_der: Path
    leaf_cert: Path
    leaf_key: Path
    ca_name: str
    ca_created: bool  # a new CA was made in this call: phones must (re)install it
    leaf_issued: bool  # a new leaf was issued in this call
    dns_names: tuple[str, ...]
    ip_addresses: tuple[str, ...]


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _write_private(path: Path, data: bytes) -> None:
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{time.monotonic_ns()}.tmp")
    tmp.write_bytes(data)
    os.replace(tmp, path)


def dns_name_or_none(name: str) -> str | None:
    """A host name in the form a certificate accepts (ASCII, lower-case), or None."""
    name = name.strip().strip(".").lower()
    if not name:
        return None
    try:
        name = name.encode("idna").decode("ascii")
    except UnicodeError:
        return None
    if len(name) > 253 or not all(_DNS_LABEL_RE.match(label) for label in name.split(".")):
        return None
    return name


def desired_names(hostname: str, ipv4_addresses: list[str], extra_hosts: tuple[str, ...] = ()) -> tuple[list[str], list[str]]:
    """The names and addresses the leaf must cover: ``(dns_names, ip_addresses)``."""
    dns: list[str] = ["localhost"]
    ips: list[str] = ["127.0.0.1", "::1"]

    def add_ip(text: str) -> bool:
        try:
            ip = str(ipaddress.ip_address(text.strip().strip("[]")))
        except ValueError:
            return False
        if ip not in ips:
            ips.append(ip)
        return True

    host = dns_name_or_none(hostname)
    if host and host != "localhost":
        dns.append(host)
        if "." not in host:
            dns.append(f"{host}.local")
    for address in ipv4_addresses:
        add_ip(address)
    for extra in extra_hosts:
        if not add_ip(extra):
            name = dns_name_or_none(extra)
            if name and name not in dns:
                dns.append(name)
    return dns, ips


# --------------------------------------------------------------------------- the CA


def _new_key(bits: int) -> rsa.RSAPrivateKey:
    return rsa.generate_private_key(public_exponent=65537, key_size=bits)


def _key_pem(key: rsa.RSAPrivateKey) -> bytes:
    return key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    )


def _load_key(path: Path) -> rsa.RSAPrivateKey | None:
    try:
        key = serialization.load_pem_private_key(path.read_bytes(), password=None)
    except (OSError, ValueError, TypeError):
        return None
    return key if isinstance(key, rsa.RSAPrivateKey) else None


def _load_cert(path: Path) -> x509.Certificate | None:
    try:
        return x509.load_pem_x509_certificate(path.read_bytes())
    except (OSError, ValueError):
        return None


def _same_key(key: rsa.RSAPrivateKey, cert: x509.Certificate) -> bool:
    public = cert.public_key()
    return isinstance(public, rsa.RSAPublicKey) and public.public_numbers() == key.public_key().public_numbers()


def _create_ca(hostname: str) -> tuple[rsa.RSAPrivateKey, x509.Certificate]:
    key = _new_key(CA_KEY_BITS)
    label = dns_name_or_none(hostname) or "this computer"
    name = x509.Name(
        [
            x509.NameAttribute(NameOID.COMMON_NAME, f"Karaoke Local CA ({label})"[:64]),
            x509.NameAttribute(NameOID.ORGANIZATION_NAME, "Karaoke app (home network only)"),
        ]
    )
    now = _now()
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(days=1))
        .not_valid_after(now + timedelta(days=CA_VALID_DAYS))
        .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=False, content_commitment=False, key_encipherment=False, data_encipherment=False,
                key_agreement=False, key_cert_sign=True, crl_sign=True, encipher_only=False, decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
        .sign(key, hashes.SHA256())
    )
    return key, cert


def ensure_ca(certs_dir: Path, hostname: str) -> tuple[rsa.RSAPrivateKey, x509.Certificate, bool]:
    """Load the root CA, creating it only when there is none that can be used."""
    certs_dir.mkdir(parents=True, exist_ok=True)
    key_path, pem_path, der_path = certs_dir / CA_KEY_FILE, certs_dir / CA_PEM_FILE, certs_dir / CA_DER_FILE
    key, cert = _load_key(key_path), _load_cert(pem_path)
    usable = (
        key is not None
        and cert is not None
        and _same_key(key, cert)
        and cert.not_valid_after_utc - _now() > timedelta(days=RENEW_BEFORE_DAYS)
    )
    created = False
    if not usable:
        if key_path.exists() or pem_path.exists():
            log.warning(
                "The certificate authority in %s is missing a part, damaged or about to expire. "
                "A new one is being created: every phone has to install the new certificate (see the setup page).",
                certs_dir,
            )
        key, cert = _create_ca(hostname)
        _write_private(key_path, _key_pem(key))
        _write_private(pem_path, cert.public_bytes(serialization.Encoding.PEM))
        created = True
        log.info("created a new certificate authority: %s", cert.subject.rfc4514_string())
    assert key is not None and cert is not None
    der = cert.public_bytes(serialization.Encoding.DER)
    if not der_path.exists() or der_path.read_bytes() != der:
        _write_private(der_path, der)
    return key, cert, created


# --------------------------------------------------------------------------- the leaf


def certificate_names(cert: x509.Certificate) -> tuple[set[str], set[str]]:
    """``(dns_names, ip_addresses)`` from a certificate's subject alternative names."""
    try:
        san = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
    except x509.ExtensionNotFound:
        return set(), set()
    return set(san.get_values_for_type(x509.DNSName)), {str(ip) for ip in san.get_values_for_type(x509.IPAddress)}


def _leaf_is_current(
    leaf: x509.Certificate | None,
    leaf_key: rsa.RSAPrivateKey | None,
    ca_cert: x509.Certificate,
    dns_names: list[str],
    ip_addresses: list[str],
) -> bool:
    if leaf is None or leaf_key is None or not _same_key(leaf_key, leaf):
        return False
    try:
        leaf.verify_directly_issued_by(ca_cert)
    except (ValueError, TypeError, InvalidSignature):
        return False
    now = _now()
    if leaf.not_valid_before_utc > now or leaf.not_valid_after_utc - now < timedelta(days=RENEW_BEFORE_DAYS):
        return False
    have_dns, have_ips = certificate_names(leaf)
    return have_dns == set(dns_names) and have_ips == set(ip_addresses)


def _issue_leaf(
    ca_key: rsa.RSAPrivateKey, ca_cert: x509.Certificate, dns_names: list[str], ip_addresses: list[str]
) -> tuple[rsa.RSAPrivateKey, x509.Certificate]:
    key = _new_key(LEAF_KEY_BITS)
    common_name = next((name for name in dns_names if name != "localhost"), "localhost")
    now = _now()
    san = [x509.DNSName(name) for name in dns_names] + [x509.IPAddress(ipaddress.ip_address(ip)) for ip in ip_addresses]
    cert = (
        x509.CertificateBuilder()
        .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, common_name[:64])]))
        .issuer_name(ca_cert.subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(hours=1))
        .not_valid_after(now + timedelta(days=LEAF_VALID_DAYS))
        .add_extension(x509.SubjectAlternativeName(san), critical=False)
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True, content_commitment=False, key_encipherment=True, data_encipherment=False,
                key_agreement=False, key_cert_sign=False, crl_sign=False, encipher_only=False, decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
        .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_cert.public_key()), critical=False)  # type: ignore[arg-type]
        .sign(ca_key, hashes.SHA256())
    )
    return key, cert


def ensure_certificates(
    certs_dir: Path, *, hostname: str, ipv4_addresses: list[str], extra_hosts: tuple[str, ...] = ()
) -> CertificateSet:
    """Make sure a CA exists and the leaf covers exactly today's names and addresses."""
    with _lock:
        ca_key, ca_cert, ca_created = ensure_ca(certs_dir, hostname)
        dns_names, ip_addresses = desired_names(hostname, ipv4_addresses, extra_hosts)
        leaf_key_path, leaf_cert_path = certs_dir / LEAF_KEY_FILE, certs_dir / LEAF_CERT_FILE
        leaf_issued = False
        if not _leaf_is_current(_load_cert(leaf_cert_path), _load_key(leaf_key_path), ca_cert, dns_names, ip_addresses):
            leaf_key, leaf = _issue_leaf(ca_key, ca_cert, dns_names, ip_addresses)
            _write_private(leaf_key_path, _key_pem(leaf_key))
            _write_private(leaf_cert_path, leaf.public_bytes(serialization.Encoding.PEM))
            leaf_issued = True
            log.info("issued a server certificate for %s", ", ".join([*dns_names, *ip_addresses]))
        common_name = ca_cert.subject.get_attributes_for_oid(NameOID.COMMON_NAME)
        return CertificateSet(
            ca_pem=certs_dir / CA_PEM_FILE,
            ca_der=certs_dir / CA_DER_FILE,
            leaf_cert=leaf_cert_path,
            leaf_key=leaf_key_path,
            ca_name=str(common_name[0].value) if common_name else "Karaoke Local CA",
            ca_created=ca_created,
            leaf_issued=leaf_issued,
            dns_names=tuple(dns_names),
            ip_addresses=tuple(ip_addresses),
        )

import http.client
import ipaddress
import socket
import time
import urllib.parse


class UnsafeURLError(ValueError):
    pass


def validate_public_url(raw_url: str) -> str:
    url, _, _ = resolve_public_url(raw_url)
    return url


def resolve_public_url(raw_url: str) -> tuple[str, str, int]:
    if not isinstance(raw_url, str) or not raw_url or len(raw_url) > 2048:
        raise UnsafeURLError("URL must be between 1 and 2048 characters")
    if any(ord(character) <= 32 or ord(character) >= 127 for character in raw_url):
        raise UnsafeURLError("Use an ASCII URL with percent-encoded paths and queries")
    try:
        parsed = urllib.parse.urlsplit(raw_url)
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
    except ValueError as exc:
        raise UnsafeURLError("Invalid URL") from exc
    if parsed.scheme not in ("http", "https"):
        raise UnsafeURLError("Only HTTP and HTTPS URLs are allowed")
    if not parsed.hostname or parsed.username is not None or parsed.password is not None:
        raise UnsafeURLError("A valid URL with a hostname is required")
    if parsed.port is not None and parsed.port != (443 if parsed.scheme == "https" else 80):
        raise UnsafeURLError("Only standard HTTP/HTTPS ports are allowed")

    hostname = parsed.hostname.lower()
    if hostname in ("localhost", "localhost.localdomain") or "%" in hostname or "\\" in hostname:
        raise UnsafeURLError("Internal hostnames are not allowed")

    addresses = []
    try:
        for item in socket.getaddrinfo(hostname, port, type=socket.SOCK_STREAM):
            addresses.append(item[4][0])
    except socket.gaierror as exc:
        raise UnsafeURLError("Hostname could not be resolved") from exc
    if not addresses:
        raise UnsafeURLError("Hostname has no resolvable address")

    for address in addresses:
        ip = ipaddress.ip_address(address)
        if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
            ip = ip.ipv4_mapped
        if not ip.is_global or ip.is_multicast or ip.is_reserved:
            raise UnsafeURLError("Private or non-public network addresses are not allowed")

    address = next((candidate for candidate in addresses if ":" not in candidate), addresses[0])
    return parsed._replace(path=parsed.path or "/", fragment="").geturl(), address, port


def check_url(raw_url: str, timeout: float = 8.0) -> dict:
    started = time.perf_counter()
    url, address, port = resolve_public_url(raw_url)
    parsed = urllib.parse.urlsplit(url)
    connection_class = http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection
    connection = connection_class(parsed.hostname, port, timeout=timeout)
    # Keep the hostname for Host and TLS verification while connecting to the vetted IP.
    connection._create_connection = lambda endpoint, *args: socket.create_connection(
        (address, endpoint[1]), *args
    )
    target = parsed.path + ("?" + parsed.query if parsed.query else "")
    status = None
    error = None
    try:
        connection.request("GET", target, headers={"User-Agent": "CloudPulse-Monitor/1.0"})
        status = connection.getresponse().status
        if not 200 <= status < 400:
            error = f"HTTP {status}"
    except TimeoutError:
        error = "Request timeout"
    except (OSError, http.client.HTTPException, ValueError):
        error = "Connection failure"
    finally:
        connection.close()
    return {"up": error is None, "status": status,
            "response_ms": int((time.perf_counter() - started) * 1000), "error": error}

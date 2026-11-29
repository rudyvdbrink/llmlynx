"""URL checks before a page is opened or a file is downloaded.

The egress proxy is the real boundary: it refuses private, loopback and LAN
addresses for every request, redirects included. These checks give the model
a clear reason instead of a failed page load. Same ranges as
tools/egress/squid.conf.
"""

import asyncio
import ipaddress
import socket
from urllib.parse import urlsplit, urlunsplit


class ToolError(Exception):
    """An error whose message is meant for the model."""


PRIVATE = [
    ipaddress.ip_network(net)
    for net in (
        "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
        "192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/4", "240.0.0.0/4",
        "::/128", "::1/128", "fc00::/7", "fe80::/10", "ff00::/8",
    )
]


def is_private(address: str) -> bool:
    try:
        ip = ipaddress.ip_address(address)
    except ValueError:
        return True
    # An IPv4 address written as IPv6 (::ffff:10.0.0.1)
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    return any(ip in net for net in PRIVATE)


def parse_url(raw: str) -> str:
    """The URL as text to open, or a ToolError: http or https, without credentials."""
    raw = (raw or "").strip()
    try:
        parts = urlsplit(raw)
    except ValueError:
        raise ToolError(f"Not a valid URL: {raw}") from None
    if parts.scheme not in ("http", "https") or not parts.hostname:
        if not parts.scheme:
            raise ToolError(f"Not a valid URL: {raw}")
        raise ToolError("Only http and https URLs can be opened.")
    if parts.username or parts.password:
        raise ToolError("URLs with a user name or password cannot be opened.")
    path = parts.path or "/"
    return urlunsplit((parts.scheme, parts.netloc, path, parts.query, parts.fragment))


async def check_url(raw: str) -> str:
    """The URL to open, or a ToolError saying why it cannot be opened."""
    url = parse_url(raw)
    host = urlsplit(url).hostname or ""
    try:
        ipaddress.ip_address(host)
        addresses = [host]
    except ValueError:
        try:
            infos = await asyncio.get_running_loop().getaddrinfo(host, None, type=socket.SOCK_STREAM)
        except (socket.gaierror, OSError):
            raise ToolError(f"Could not find the server for {host}.") from None
        addresses = [info[4][0] for info in infos]
    if not addresses:
        raise ToolError(f"Could not find the server for {host}.")
    if any(is_private(a) for a in addresses):
        raise ToolError(f"{host} is on a private network, which agents cannot open.")
    return url


def host_of(url: str) -> str:
    try:
        return (urlsplit(url).hostname or "").lower()
    except ValueError:
        return ""

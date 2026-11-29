import pytest

from urlcheck import ToolError, check_url, is_private, parse_url


def test_parse_url_normalizes():
    assert parse_url(" https://Example.com ") == "https://Example.com/"
    assert parse_url("http://a.example/b?c=1#d") == "http://a.example/b?c=1#d"


@pytest.mark.parametrize("raw", ["", "nope", "ftp://a.example/x", "file:///etc/passwd", "javascript:alert(1)"])
def test_parse_url_refuses_other_schemes(raw):
    with pytest.raises(ToolError):
        parse_url(raw)


def test_parse_url_refuses_credentials():
    with pytest.raises(ToolError, match="user name"):
        parse_url("https://user:pw@a.example/")


@pytest.mark.parametrize(
    "address",
    ["127.0.0.1", "10.1.2.3", "172.16.5.5", "192.168.1.1", "169.254.1.1", "100.64.0.1", "0.0.0.0", "198.18.0.1", "224.0.0.1", "::1", "fe80::1", "fc00::1", "::ffff:10.0.0.1", "not-an-ip"],
)
def test_private(address):
    assert is_private(address)


@pytest.mark.parametrize("address", ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"])
def test_public(address):
    assert not is_private(address)


@pytest.mark.asyncio
async def test_check_url_private_hosts():
    for raw in ["http://127.0.0.1/", "http://10.0.0.1:8080/x", "http://[::1]/", "http://localhost/"]:
        with pytest.raises(ToolError, match="private network"):
            await check_url(raw)


@pytest.mark.asyncio
async def test_check_url_public_ip_literal():
    assert await check_url("https://1.1.1.1/dns") == "https://1.1.1.1/dns"


@pytest.mark.asyncio
async def test_check_url_unknown_host():
    with pytest.raises(ToolError, match="Could not find the server"):
        await check_url("https://no-such-host.invalid/")

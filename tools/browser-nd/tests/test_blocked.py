from blocked import blocked_reason, is_challenge, refused


def test_cloudflare_challenge():
    assert is_challenge("Just a moment...", "", "")
    assert is_challenge("", "Enable JavaScript and cookies to continue", "")
    assert is_challenge("", "", '<script src="/cdn-cgi/challenge-platform/h/b/orchestrate"></script>')


def test_datadome_and_px():
    assert is_challenge("", "", "https://geo.captcha-delivery.com/captcha/")
    assert is_challenge("", "Press & Hold to confirm you are a human", "")


def test_normal_page():
    assert not is_challenge("Lynx - Wikipedia", "The lynx is a genus of cats.", "<html><body>text</body></html>")
    assert blocked_reason(200, "Lynx", "The lynx is a cat.", "<html>") is None


def test_statuses():
    assert "403" in blocked_reason(403, "Forbidden", "Forbidden", "<html>")
    assert "429" in blocked_reason(429, "", "slow down", "<html>")
    assert "empty" in blocked_reason(200, "", "", "")
    assert "challenge" in blocked_reason(200, "Just a moment...", "", "")


def test_refused_downloads():
    assert refused(401, "image/jpeg", b"\xff\xd8")
    assert refused(403, "text/html", b"<html>")
    assert refused(200, "text/html", b"<html><title>Just a moment...</title></html>")
    assert not refused(200, "image/jpeg", b"\xff\xd8\xff")
    assert not refused(200, "text/html", b"<html><body>a normal page</body></html>")
    assert not refused(404, "text/html", b"")

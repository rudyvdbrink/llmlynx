import base64
import io

import pytest

import cover
import redact
from redact import Redactor, Secret

SECRETS = [Secret("EMAIL_ADDRESS", "john.doe@example.com"), Secret("EMAIL_PASSWORD", "S3cr3t-Pa55"), Secret("USER", "john.doe")]


@pytest.fixture
def secrets():
    token = redact.CURRENT.set(Redactor(SECRETS))
    yield
    redact.CURRENT.reset(token)


def test_exact_matches_become_placeholders_longest_first():
    r = Redactor(SECRETS)
    assert r.text("Mail john.doe@example.com, pw S3cr3t-Pa55, user john.doe") == (
        "Mail [secret:EMAIL_ADDRESS], pw [secret:EMAIL_PASSWORD], user [secret:USER]"
    )
    # An email address in any case; anything else only as it is
    assert r.text("JOHN.DOE@EXAMPLE.COM, John.Doe@Example.com") == "[secret:EMAIL_ADDRESS], [secret:EMAIL_ADDRESS]"
    assert r.text("s3cr3t-pa55") == "s3cr3t-pa55"


def test_a_secret_as_urls_html_and_json_write_it():
    r = Redactor(SECRETS + [Secret("QUOTED", 'pa"ss/wörd & co')])
    assert r.text("https://x.test/login?login_hint=john.doe%40example.com&next=%2F") == (
        "https://x.test/login?login_hint=[secret:EMAIL_ADDRESS]&next=%2F"
    )
    assert r.text("mailto:JOHN.DOE%40EXAMPLE.COM") == "mailto:[secret:EMAIL_ADDRESS]"
    assert r.text("john.doe&#64;example.com john.doe&#x40;example.com") == "[secret:EMAIL_ADDRESS] [secret:EMAIL_ADDRESS]"
    assert r.text('{"p":"pa\\"ss\\/w\\u00f6rd & co"} {"p":"pa\\"ss/wörd & co"}') == '{"p":"[secret:QUOTED]"} {"p":"[secret:QUOTED]"}'
    assert r.text("q=pa%22ss%2Fw%C3%B6rd+%26+co pa&quot;ss/wörd &amp; co") == "q=[secret:QUOTED] [secret:QUOTED]"
    # Where it is in a text, as the screenshot covering finds it
    assert r.find("Hi JOHN.DOE@EXAMPLE.COM!") == [(3, 23, "EMAIL_ADDRESS")]


def test_runs_with_percent_escapes_are_checked_decoded():
    r = Redactor(SECRETS)
    assert r.text("see https://x.test/u?e=john.doe%2540example.com&lang=en%2Dgb ok") == (
        "see https://x.test/u?e=[secret:EMAIL_ADDRESS]&lang=en%2Dgb ok"
    )
    assert r.text("p=%53%33%63%72%33%74%2D%50%61%35%35") == "p=[secret:EMAIL_PASSWORD]"
    assert r.text("https://x.test/a%20b?c=d") == "https://x.test/a%20b?c=d"


def test_placeholders_are_never_replaced_again():
    r = Redactor([Secret("E", "e"), Secret("X", "secret")])
    once = r.text("see the secret")
    assert once == "s[secret:E][secret:E] th[secret:E] [secret:X]"
    assert r.text(once) == once


def test_no_secrets_changes_nothing():
    r = Redactor([])
    assert not r and r.text("anything") == "anything" and r.find("anything") == []


def test_parse_takes_dicts_and_objects_and_skips_the_rest():
    class Item:
        handle, value = "B", "two"

    assert redact.parse([{"handle": "A", "value": "one"}, Item(), {"handle": "", "value": "x"}, "junk", None]) == [
        Secret("A", "one"),
        Secret("B", "two"),
    ]


def test_cut_redacts_before_it_cuts(secrets):
    # Cut first, "john.do…" would leave part of the secret
    assert redact.cut("Signed in as john.doe@example.com today", 20) == "Signed in as [secre…"
    assert "john" not in redact.cut("x" * 10 + "john.doe@example.com", 15)


def test_a_secret_over_lines_of_a_snapshot():
    token = redact.CURRENT.set(Redactor(SECRETS[:2]))
    snapshot = "\n".join(
        [
            'heading "Top" [h1]',
            "Welcome back,",
            "john.doe",
            "@example.com",
            '  link "S3cr3t" [e3]',
            "  -Pa55 is your password",
        ]
    )
    out = redact.across_lines(redact.text(snapshot))
    assert "john" not in out and "example.com" not in out and "S3cr3t" not in out and "Pa55" not in out
    assert out.splitlines() == [
        'heading "Top" [h1]',
        "Welcome back,",
        "[secret:EMAIL_ADDRESS]",
        '  link "[secret:EMAIL_PASSWORD]" [e3]',
        "   is your password",
    ]
    redact.CURRENT.reset(token)


def test_a_secret_inside_a_longer_one_split_over_lines(secrets):
    # Each line is taken out of on its own first: the shorter secret goes, the rest of the longer one stays
    assert redact.across_lines(redact.text("john.doe\n@example.com")) == "[secret:USER]\n@example.com"


def test_a_secret_over_list_items_and_link_names():
    token = redact.CURRENT.set(Redactor(SECRETS[:2]))
    snapshot = "\n".join(["list", '  - Signed in as john.', '  link "doe@example.com" [e4] -> https://x.test/me', "  - S3cr3t", "  - -Pa55"])
    out = redact.across_lines(snapshot)
    assert "john" not in out and "example.com\"" not in out and "S3cr3t" not in out and "Pa55" not in out
    assert out.splitlines() == ["list", "  - Signed in as [secret:EMAIL_ADDRESS]", '  link "" [e4] -> https://x.test/me', "  - [secret:EMAIL_PASSWORD]"]
    redact.CURRENT.reset(token)


def test_lines_without_secrets_are_left_as_they_are(secrets):
    text = "one\n  two\n\nthree"
    assert redact.across_lines(text) == text


def test_boxes_of_one_secret_on_a_line_are_joined():
    boxes = [cover.Box(10, 20, 30, 16, "A"), cover.Box(41, 20, 50, 16, "A"), cover.Box(10, 60, 30, 16, "A"), cover.Box(92, 20, 5, 16, "B")]
    merged = cover.merge(boxes)
    assert [(b.x, b.y, b.w, b.h, b.handle) for b in merged] == [(10, 20, 81, 16, "A"), (92, 20, 5, 16, "B"), (10, 60, 30, 16, "A")]


def test_verdict():
    assert cover.verdict(cover.Found()) is None
    assert "could not be read" in cover.verdict(cover.Found(gaps=["an iframe could not be read"]))
    # A hidden field with a secret matters only with a canvas on the screen
    assert cover.verdict(cover.Found(hidden=["PIN"])) is None
    assert "PIN" in cover.verdict(cover.Found(hidden=["PIN"], canvases=1))


def test_paint_covers_the_boxes_in_the_image_pixels():
    from PIL import Image

    image = Image.new("RGB", (200, 100), (255, 255, 255))
    out = io.BytesIO()
    image.save(out, "JPEG")
    data = base64.b64encode(out.getvalue()).decode()
    # A viewport of half the image's size: boxes double
    painted = Image.open(io.BytesIO(base64.b64decode(cover.paint(data, [cover.Box(10, 10, 40, 20, "EMAIL")], (100, 50)))))
    assert painted.size == (200, 100)
    assert sum(painted.getpixel((24, 24))) < 100  # inside, doubled
    assert sum(painted.getpixel((150, 80))) > 700  # outside

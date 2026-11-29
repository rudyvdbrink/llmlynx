from download import cookie_matches
from page import PageInfo, describe, paged


def test_paged():
    assert paged("abcdef", 0, 10) == "abcdef"
    assert paged("abcdef", 0, 4) == "abcd\n\n[Characters 0 to 4 of 6. Call again with start=4 for more.]"
    assert paged("abcdef", 4, 4) == "ef"
    assert paged("abcdef", 9, 4) == "The page has 6 characters; start=9 is past the end."


def test_describe():
    assert describe(PageInfo("https://a.example/", "A", 200)) == "Title: A\nURL: https://a.example/"
    assert describe(PageInfo("https://a.example/", "", 404)).endswith("The site answered with status 404.")


def test_cookie_matches():
    assert cookie_matches(".example.com", "www.example.com")
    assert cookie_matches("example.com", "example.com")
    assert cookie_matches("example.com", "shop.example.com")
    assert not cookie_matches(".example.com", "example.org")
    assert not cookie_matches("", "example.com")
    assert not cookie_matches("ample.com", "example.com")

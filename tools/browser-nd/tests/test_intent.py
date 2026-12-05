"""The model's words for an element, against what the snapshot shows (see intent.py)."""


from intent import Found, find, fits, words
from snapshot import Entry, Ref


def test_words_that_tell_elements_apart():
    assert words("the Move to archive button") == ["move", "archive"]
    assert words("e52") == [] and words("click the button") == []
    assert words("Rudy's email") == ["rudy", "email"]


def test_words_that_fit():
    assert fits("the message title", 'button "Move to archive"') is False
    assert fits("Rudy's reply", "clickable region showing Rudyvdbrink@gmail.com Jeff Test email from Jeff") is True
    assert fits("Send", 'button "Send"') is True
    assert fits("archived mails", 'link "Archive"') is True
    assert fits("the message body", 'textbox "Subject"') is False
    assert fits("password field", 'textbox "Password" value="***"') is True
    assert fits("button", 'button "Move to archive"') is False
    # Words that tell nothing apart fit only the element named just that, such as a mail's recipient field
    assert fits("To", 'textbox "To" Composer: New message', name="To") is True
    assert fits('textbox "To"', 'textbox "To"', name="To") is True
    assert fits("To", 'textbox "Subject"', name="Subject") is False
    assert fits("To", 'button "Move to archive"', name="Move to archive") is False
    assert fits("the", 'button "Send"', name="Send") is False


def entries():
    return {
        "e1": Entry(Ref(1), "link", "Archive"),
        "e2": Entry(Ref(2), "button", "Move to archive"),
        "e3": Entry(Ref(3), "clickable", "", text="Rudy, Jeff"),
    }


def test_find_by_words():
    texts = [("Test email from Jeff", Ref(9)), ("Inbox", Ref(10)), ("Inbox", Ref(11))]
    assert find("Archive", entries(), texts) == Found(ref="e1")
    assert find("rudy, jeff", entries(), texts) == Found(ref="e3")
    assert find('"Test email from Jeff"', entries(), texts) == Found(text="Test email from Jeff", node=Ref(9))
    # Part of a text, when nothing shows the words whole
    assert find("email from Jeff", entries(), texts) == Found(text="Test email from Jeff", node=Ref(9))
    assert find("Inbox", entries(), texts) == ['the text "Inbox"', 'the text "Inbox"']
    assert find("archive", {"e2": entries()["e2"], "e4": Entry(Ref(4), "button", "Archive all")}, []) == [
        'button "Move to archive" [e2]',
        'button "Archive all" [e4]',
    ]
    assert find("Outbox", entries(), texts) == []


def test_a_snapshot_line_as_the_words():
    from intent import parse

    assert parse('button "Subscribe"') == (None, "Subscribe")
    assert parse("clickable [e4]") == ("e4", "")
    assert parse('button "Send" [e12]') == ("e12", "Send")
    assert parse("e7") == ("e7", "")
    assert parse("the Send button") == (None, "the Send button")
    assert parse("the button") == (None, "")

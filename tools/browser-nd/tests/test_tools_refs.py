"""What browser_click and browser_type do with a ref: refuse one that is old, changed or not what the model's words
say, and find an element by the words alone (see tools.py, intent.py)."""

import pytest

from snapshot import Entry, Ref
from test_tools_frames import clicks, setup
from urlcheck import ToolError


def mail_page(session):
    """Refs as a snapshot of a mail list gave them: an archive button, and a row known by its text."""
    book = session.book
    archive = book.issue(Entry(Ref(7), "button", "Move to archive", label='button "Move to archive"'))
    row = book.issue(Entry(Ref(8), "clickable", "", text="Test email from Jeff", label="clickable Rudy, Jeff Test email from Jeff"))
    star = book.issue(Entry(Ref(9), "button", "", label='button ""', context="Test email from Jeff"))
    session.shown = {ref: book.entries[ref] for ref in (archive, row, star)}
    session.texts = [("Rudy, Jeff", Ref(80)), ("Inbox", Ref(81)), ("Inbox", Ref(82))]
    return archive, row, star


def page_setup(**main):
    t, session, log = setup(main={"points": {7: [[60, 30]], 8: [[300, 30]], 9: [[20, 30]], 80: [[250, 30]]}, **main})
    refs = mail_page(session)
    return t, session, log, refs


@pytest.fixture
def quiet(monkeypatch):
    """Leaves out the settling and the snapshot after an action; keeps what the action says about itself."""
    said = {}

    async def nothing(*args, **kwargs):
        return None

    async def result(session, max_chars, **kwargs):
        said.update(kwargs)
        return []

    def apply(t):
        monkeypatch.setattr(t, "_after_action", nothing)
        monkeypatch.setattr(t, "_result", result)
        return said

    return apply


@pytest.mark.asyncio
async def test_a_ref_that_does_not_match_the_words_is_not_clicked(quiet):
    t, session, log, (archive, row, star) = page_setup(names={7: "Move to archive", 8: ""}, texts={8: "Rudy, Jeff Test email from Jeff 4:53 PM"})
    quiet(t)
    with pytest.raises(ToolError, match='e1 is button "Move to archive", which does not match "message title". Nothing was done'):
        await t.click(archive, "u1", "chat", 10_000, element="message title")
    assert clicks(log) == []
    await t.click(row, "u1", "chat", 10_000, element="the email from Jeff")
    assert clicks(log) == [(300, 30)]


@pytest.mark.asyncio
async def test_an_element_without_words_of_its_own_is_known_by_what_holds_it(quiet):
    t, session, log, (_, _, star) = page_setup(names={9: ""})
    quiet(t)
    with pytest.raises(ToolError, match="does not match"):
        await t.click(star, "u1", "chat", 10_000, element="star of the invoice")
    await t.click(star, "u1", "chat", 10_000, element="star of Test email from Jeff")
    assert clicks(log) == [(20, 30)]


@pytest.mark.asyncio
async def test_old_and_changed_refs_are_not_used(quiet):
    t, session, log, (archive, row, _) = page_setup(names={7: "Delete forever", 8: ""}, texts={8: "Promotion: 50% off"})
    quiet(t)
    # The page changed the element since the snapshot
    with pytest.raises(ToolError, match='e1 has changed since the snapshot: it was button "Move to archive", it now shows "Delete forever"'):
        await t.click(archive, "u1", "chat", 10_000, element="Move to archive")
    with pytest.raises(ToolError, match="e2 has changed since the snapshot"):
        await t.click(row, "u1", "chat", 10_000, element="Test email from Jeff")
    # A newer snapshot gave the element a new ref
    newer = session.book.issue(Entry(Ref(7), "button", "Delete forever"))
    with pytest.raises(ToolError, match=f'e1 has changed since that snapshot: that element is now {newer}, button "Delete forever"'):
        await t.click(archive, "u1", "chat", 10_000, element="Move to archive")
    # A ref of an earlier page
    session.book.new_document()
    with pytest.raises(ToolError, match="e1 was on an earlier page"):
        await t.click(archive, "u1", "chat", 10_000, element="Move to archive")
    with pytest.raises(ToolError, match="Unknown ref e99"):
        session.book.issue(Entry(Ref(5), "link", "Home"))
        await t.click("e99", "u1", "chat", 10_000, element="Home")
    assert clicks(log) == []


@pytest.mark.asyncio
async def test_click_by_words_alone(quiet):
    t, session, log, _ = page_setup(names={7: "Move to archive"})
    said = quiet(t)
    # A text the snapshot shows, with no ref of its own
    await t.click("", "u1", "chat", 10_000, element="Rudy, Jeff")
    assert clicks(log) == [(250, 30)] and said["extra"] == ['Clicked the text "Rudy, Jeff".'] and said["note_unchanged"]
    # An element with a ref, by its name
    await t.click("", "u1", "chat", 10_000, element="move to archive")
    assert clicks(log)[-1] == (60, 30) and said["extra"] == ['Clicked button "Move to archive" [e1].']
    with pytest.raises(ToolError, match='More than one element shows "Inbox"'):
        await t.click("", "u1", "chat", 10_000, element="Inbox")
    with pytest.raises(ToolError, match='Nothing in the newest snapshot shows "Outbox"'):
        await t.click("", "u1", "chat", 10_000, element="Outbox")
    with pytest.raises(ToolError, match="Say what to click"):
        await t.click("", "u1", "chat", 10_000)


@pytest.mark.asyncio
async def test_without_words_the_ref_alone_is_used(quiet):
    t, session, log, (archive, _, _) = page_setup(names={7: "Move to archive"})
    quiet(t)
    await t.click(archive, "u1", "chat", 10_000)
    assert clicks(log) == [(60, 30)]


@pytest.mark.asyncio
async def test_a_snapshot_line_given_as_the_element(quiet):
    t, session, log, (archive, row, _) = page_setup(names={7: "Move to archive", 8: ""}, texts={8: "Rudy, Jeff Test email from Jeff"})
    said = quiet(t)
    await t.click("", "u1", "chat", 10_000, element='button "Move to archive"')
    assert said["extra"] == ['Clicked button "Move to archive" [e1].']
    await t.click("", "u1", "chat", 10_000, element=f"clickable [{row}]")
    assert said["extra"] == [f'Clicked clickable showing "Test email from Jeff" [{row}].']
    with pytest.raises(ToolError, match="does not match"):
        await t.click("", "u1", "chat", 10_000, element=f'button "Send" [{archive}]')
    assert clicks(log) == [(60, 30), (300, 30)]


@pytest.mark.asyncio
async def test_click_a_point_of_the_screenshot(quiet, monkeypatch):
    import page

    t, session, log, _ = page_setup()
    said = quiet(t)

    async def on_canvas(tab, expression, default=None):
        return ["canvas", ""]

    async def viewport(tab):
        return 1280.0, 900.0

    monkeypatch.setattr(page, "evaluate", on_canvas)
    monkeypatch.setattr(page, "viewport", viewport)
    await t.click_point(239, 148, "u1", "chat", 10_000)
    assert clicks(log) == [(239, 148)] and said["extra"] == ["Clicked at 239, 148, on canvas."] and said["note_unchanged"]
    with pytest.raises(ToolError, match="outside the screen, which is 1280 by 900 pixels"):
        await t.click_point(1300, 10, "u1", "chat", 10_000)
    assert len(clicks(log)) == 1

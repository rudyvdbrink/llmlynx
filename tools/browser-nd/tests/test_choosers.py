"""The file choices a page asks for: how the watcher follows the tab's targets and answers them (see choosers.py)."""

import asyncio

import pytest

from choosers import AUTO_ATTACH, GONE, UNANSWERABLE, Watcher
from urlcheck import ToolError


class FakeChrome:
    """Answers the watcher's commands and logs them; `fail` names methods that fail."""

    def __init__(self, info=None, fail=()):
        self.log = []
        self.info = info or {"accept": "", "multiple": False, "directory": False, "label": ""}
        self.fail = set(fail)

    async def send(self, method, params, session):
        self.log.append((session, method, params))
        if method in self.fail:
            raise RuntimeError(f"{method} failed")
        if method == "DOM.resolveNode":
            return {"object": {"objectId": f"obj-{params['backendNodeId']}"}}
        if method == "Runtime.callFunctionOn":
            return {"result": {"value": self.info}}
        return {}

    def sent(self, method):
        return [(session, params) for session, m, params in self.log if m == method]


async def started(chrome):
    watcher = Watcher(chrome.send)
    await watcher.start("page")
    return watcher


def chooser(session="page", frame="main", node=5, mode="selectSingle"):
    params = {"frameId": frame, "mode": mode}
    if node is not None:
        params["backendNodeId"] = node
    return {"method": "Page.fileChooserOpened", "sessionId": session, "params": params}


@pytest.mark.asyncio
async def test_the_tab_is_watched_and_its_iframes_attached():
    chrome = FakeChrome()
    await started(chrome)
    assert [m for _, m, _ in chrome.log] == ["Page.enable", "Page.setInterceptFileChooserDialog", "Target.setAutoAttach"]
    assert chrome.sent("Page.setInterceptFileChooserDialog") == [("page", {"enabled": True})]
    assert chrome.sent("Target.setAutoAttach") == [("page", AUTO_ATTACH)]
    assert AUTO_ATTACH["flatten"]
    # Waiting would also hold the page's workers, which are not attached, forever
    assert AUTO_ATTACH["waitForDebuggerOnStart"] is False


@pytest.mark.asyncio
async def test_a_new_iframe_is_watched_then_let_go_on():
    chrome = FakeChrome()
    watcher = await started(chrome)
    await watcher.handle({"method": "Target.attachedToTarget", "sessionId": "page", "params": {"sessionId": "child", "waitingForDebugger": True}})
    child = [m for s, m, _ in chrome.log if s == "child"]
    assert child == ["Page.enable", "Page.setInterceptFileChooserDialog", "Target.setAutoAttach", "Runtime.runIfWaitingForDebugger"]


@pytest.mark.asyncio
async def test_an_iframe_that_cannot_be_watched_still_goes_on():
    chrome = FakeChrome(fail={"Page.setInterceptFileChooserDialog"})
    watcher = Watcher(chrome.send)
    await watcher.handle({"method": "Target.attachedToTarget", "params": {"sessionId": "child", "waitingForDebugger": True}})
    assert chrome.sent("Runtime.runIfWaitingForDebugger") == [("child", {})]


@pytest.mark.asyncio
async def test_a_choice_is_held_with_what_its_input_asks_for():
    chrome = FakeChrome(info={"accept": ".docx", "multiple": True, "directory": False, "label": "Attach files"})
    watcher = await started(chrome)
    await watcher.handle(chooser(node=7))
    asked = watcher.current()
    assert asked is not None and asked.object_id == "obj-7" and asked.multiple and asked.accept == ".docx"
    assert asked.describe() == 'one or more files for "Attach files", of the types .docx'
    await watcher.fill(asked, ["/uploads/s/a/report.docx", "/uploads/s/b/notes.txt"])
    assert chrome.sent("DOM.setFileInputFiles") == [("page", {"files": ["/uploads/s/a/report.docx", "/uploads/s/b/notes.txt"], "objectId": "obj-7"})]
    assert watcher.current() is None


@pytest.mark.asyncio
async def test_a_choice_in_an_iframe_is_answered_in_its_session():
    chrome = FakeChrome()
    watcher = await started(chrome)
    await watcher.handle({"method": "Target.attachedToTarget", "params": {"sessionId": "child"}})
    await watcher.handle(chooser(session="child", frame="F2", node=3))
    await watcher.fill(watcher.current(), ["/x"])
    assert chrome.sent("DOM.setFileInputFiles") == [("child", {"files": ["/x"], "objectId": "obj-3"})]


@pytest.mark.asyncio
async def test_one_file_choice_takes_one_file_and_keeps_asking():
    watcher = await started(FakeChrome())
    await watcher.handle(chooser())
    with pytest.raises(ToolError, match="takes one file"):
        await watcher.fill(watcher.current(), ["/a", "/b"])
    assert watcher.current() is not None


@pytest.mark.asyncio
async def test_a_choice_without_an_input_cannot_be_answered():
    watcher = await started(FakeChrome())
    await watcher.handle(chooser(node=None))
    assert watcher.take_refused() is True
    assert watcher.take_refused() is False
    with pytest.raises(ToolError, match=UNANSWERABLE[:30]):
        await watcher.fill(watcher.current(), ["/a"])


@pytest.mark.asyncio
async def test_a_new_document_ends_the_choice_and_releases_its_input():
    chrome = FakeChrome()
    watcher = await started(chrome)
    await watcher.handle(chooser())
    await watcher.handle({"method": "Page.frameNavigated", "sessionId": "page", "params": {"frame": {"id": "main"}}})
    assert watcher.current() is None
    await asyncio.sleep(0)
    assert chrome.sent("Runtime.releaseObjectGroup")


@pytest.mark.asyncio
async def test_an_iframe_that_goes_ends_its_choice():
    watcher = await started(FakeChrome())
    await watcher.handle({"method": "Target.attachedToTarget", "params": {"sessionId": "child"}})
    await watcher.handle(chooser(session="child", frame="F2"))
    await watcher.handle({"method": "Target.detachedFromTarget", "params": {"sessionId": "child"}})
    assert watcher.current() is None


@pytest.mark.asyncio
async def test_an_iframe_navigation_ends_the_choice_of_that_frame_only():
    watcher = await started(FakeChrome())
    await watcher.handle(chooser(frame="main"))
    await watcher.handle({"method": "Page.frameNavigated", "sessionId": "page", "params": {"frame": {"id": "other", "parentId": "main"}}})
    assert watcher.current() is not None
    await watcher.handle({"method": "Page.frameNavigated", "sessionId": "page", "params": {"frame": {"id": "main", "parentId": "top"}}})
    assert watcher.current() is None


@pytest.mark.asyncio
async def test_waiting_for_a_choice():
    watcher = await started(FakeChrome())
    assert await watcher.wait(0.05) is None

    async def later():
        await asyncio.sleep(0.02)
        await watcher.handle(chooser(node=9))

    task = asyncio.create_task(later())
    asked = await watcher.wait(1)
    await task
    assert asked is not None and asked.object_id == "obj-9"


@pytest.mark.asyncio
async def test_a_gone_input_says_so():
    chrome = FakeChrome(fail={"DOM.setFileInputFiles"})
    watcher = await started(chrome)
    await watcher.handle(chooser())
    with pytest.raises(ToolError, match=GONE[:30]):
        await watcher.fill(watcher.current(), ["/a"])
    assert watcher.current() is None

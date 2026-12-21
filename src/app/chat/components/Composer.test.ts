// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Composer from "./Composer";

let root: Root | undefined;
const container = document.createElement("div");
const send = vi.fn();
const request = vi.fn();
const file = new File(["hello"], "note.txt", { type: "text/plain" });
let finish: () => void;

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal("fetch", request);
  request.mockImplementationOnce(() => new Promise<Response>((resolve) => {
    finish = () => resolve(Response.json({ outcome: "clean", id: "checked" }));
  })).mockResolvedValue(new Response());
  root = createRoot(container);
  await act(async () => root!.render(createElement(Composer, {
    agentId: "agent", isStreaming: false, context: null, returned: null,
    accept: { documents: true, images: false }, draft: "hello", commands: [],
    effort: { choices: null, value: null, onChange: vi.fn() },
    toolLimit: { value: null, onChange: vi.fn() }, canCompact: false,
    onSend: send, onClear: vi.fn(), onCompact: vi.fn(), onCancel: vi.fn(),
  })));
  const input = container.querySelector("input")!;
  Object.defineProperty(input, "files", { value: [file] });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => { container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true })); });
  expect(request).toHaveBeenCalledWith("/api/uploads", expect.objectContaining({ method: "POST" }));
  expect(send).not.toHaveBeenCalled();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  vi.unstubAllGlobals();
});

it("sends once when the last upload finishes", async () => {
  await act(async () => finish());
  expect(send).toHaveBeenCalledExactlyOnceWith("hello", [{ id: "checked", file }]);
});

it("discards a draft that finished checking after the composer was closed", async () => {
  await act(async () => root!.unmount());
  root = undefined;
  await act(async () => finish());
  expect(send).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledWith("/api/uploads/checked", expect.objectContaining({ method: "DELETE" }));
});

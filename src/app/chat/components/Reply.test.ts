// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { DisplayMessage } from "@/lib/types";
import styles from "../Messages.module.css";
import timeline from "../Timeline.module.css";
import Reply from "./Reply";

it("keeps the agent tree at the timeline's snapped width when a resize moves the reply", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const observe = vi.fn();
  const disconnect = vi.fn();
  type Sample = Pick<ResizeObserverEntry, "contentRect" | "devicePixelContentBoxSize">;
  let resize: (entries: Sample[]) => void;
  vi.stubGlobal("ResizeObserverEntry", class { get devicePixelContentBoxSize() { return []; } });
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: typeof resize) { resize = callback; }
    observe = observe;
    disconnect = disconnect;
  });
  const msg: DisplayMessage = {
    role: "assistant", content: "", trace: [{
      kind: "tool", step: {
        name: "call_subagent", state: "running", label: "Researcher", id: "run", icon: "agent",
        subagent: { runId: "run", batch: "group", query: "task", status: "thinking", trace: [] },
      },
    }],
  };
  try {
    await act(() => root.render(createElement(Reply, { msg, live: true, status: "thinking" })));
    const thinking = host.querySelector<HTMLElement>("." + timeline.thinking)!;
    expect(observe).toHaveBeenCalledWith(thinking.querySelector("." + timeline.agentMeasure), { box: "device-pixel-content-box" });
    const stroke = () => parseFloat(thinking.style.getPropertyValue("--agent-stroke"));
    // Firefox at 175%: 34 app units to a device pixel. Shifting a 1px box can change its painted
    // width without changing its CSS size, and its 20px height covers 35 device pixels, not 35.29.
    vi.stubGlobal("devicePixelRatio", 60 / 34);
    for (const inlineSize of [2, 1]) {
      resize!([{ contentRect: new DOMRect(0, 0, 1, 20), devicePixelContentBoxSize: [{ inlineSize, blockSize: 35 }] }]);
      expect(stroke()).toBeCloseTo(inlineSize * 34 / 60);
    }
    // Device emulation reports CSS pixels
    vi.stubGlobal("devicePixelRatio", 1.5);
    resize!([{ contentRect: new DOMRect(0, 0, 1, 20), devicePixelContentBoxSize: [{ inlineSize: 1, blockSize: 20 }] }]);
    expect(stroke()).toBeCloseTo(1);
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
  expect(disconnect).toHaveBeenCalledOnce();
});

it("keeps live agents folded independently and reveals the agent waiting for approval", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = (pause: boolean) => {
    const msg: DisplayMessage = {
      role: "assistant", content: "", trace: ["Researcher", "Coder"].map((label, i) => ({
        kind: "tool", step: {
          name: "call_subagent", state: "running", label, id: label, icon: "agent",
          subagent: {
            runId: label, batch: "group", query: "task", status: "thinking",
            trace: i === 0 ? [{ kind: "reasoning", text: "Looking at references" }] : [{
              kind: "tool", step: {
                id: "run", name: "run_code", state: "running", label: "Running Python", icon: "code",
                ...(pause ? { pauseId: "ask", approval: { detail: "print(1)" } } : {}),
              },
            }],
          },
        },
      })),
    };
    return act(() => root.render(createElement(Reply, { msg, live: true, status: "thinking" })));
  };
  try {
    await render(false);
    expect(host.textContent).toContain("2 agents working");
    const [first, second] = host.querySelectorAll("button");
    expect(first.getAttribute("aria-expanded")).toBe("false");
    expect(second.getAttribute("aria-expanded")).toBe("false");
    expect(second.textContent).toContain("Running Python");
    await act(() => first.click());
    expect(host.textContent).toContain("Looking at references");
    expect(second.getAttribute("aria-expanded")).toBe("false");
    await render(true);
    expect(second.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector('[role="alertdialog"]')?.textContent).toContain("Run this code?");
    expect(host.textContent).toContain("Coder is waiting for your choice");
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps every interjection visible and in order under one chain toggle", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const msg: DisplayMessage = {
    role: "assistant", content: "Answer",
    trace: [
      { kind: "reasoning", text: "Planning" },
      { kind: "user", message: { id: "one", content: "First correction", commands: [] } },
      { kind: "reasoning", text: "Adjusting" },
      { kind: "user", message: { id: "two", content: "Second correction", commands: [] } },
      { kind: "text", text: "Answer" },
    ],
  };
  try {
    await act(() => root.render(createElement(Reply, { msg, live: false, status: null })));
    const buttons = [...host.querySelectorAll("button")].filter((b) => b.textContent === "Show chain of thought");
    expect(buttons).toHaveLength(1);
    for (const expanded of [false, true, false]) {
      expect(buttons[0].getAttribute("aria-expanded")).toBe(String(expanded));
      // The nested thinking panels stay mounted, even when their own toggles are closed.
      const outsideFold = [...host.querySelectorAll("p")].filter((p) => !p.closest("." + styles.folded));
      expect(outsideFold.map((p) => p.textContent)).toEqual(expanded
        ? ["Planning", "First correction", "Adjusting", "Second correction", "Answer"]
        : ["First correction", "Second correction", "Answer"]);
      expect(host.querySelectorAll("." + styles.folded)).toHaveLength(expanded ? 0 : 2);
      await act(() => buttons[0].click());
    }
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { DisplayMessage } from "@/lib/types";
import styles from "../Messages.module.css";
import Reply from "./Reply";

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

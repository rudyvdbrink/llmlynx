// Tests of the slash commands in the composer's text: as chips, and while they are typed.

import { describe, expect, it } from "vitest";
import { completeCommand, editText, plainText, showCommands, toPlain, toShown, typedCommand } from "./commandText";

const KNOWN = ["review", "review-code", "trip"];
const show = (text: string) => showCommands(text, KNOWN);

/** Types, deletes or replaces in the shown text of `text`: `|` marks the cursor or the selection, in the text. */
function edit(marked: string, how: string | "Backspace" | "Delete") {
  const [before, ...more] = marked.split("|");
  const selected = more.length > 1 ? more[0] : "";
  const text = marked.replaceAll("|", "");
  const shown = show(text);
  let from = toShown(shown.chips, before.length);
  let to = toShown(shown.chips, before.length + selected.length);
  const typed = how === "Backspace" || how === "Delete" ? "" : how;
  if (from === to && how === "Backspace") from--;
  if (from === to && how === "Delete") to++;
  const next = shown.text.slice(0, from) + typed + shown.text.slice(to);
  const result = editText(text, shown, next, from + typed.length);
  return `${result.text.slice(0, result.cursor)}|${result.text.slice(result.cursor)}`;
}

describe("the commands shown as chips", () => {
  it("get room around them, anywhere in the text, which the text itself does not have", () => {
    const shown = show("please /review this, /trip. Thanks");
    expect(shown.text).toBe("please \u2007/review\u2007\u2007\u2007 this, \u2007/trip\u2007\u2007\u2007. Thanks");
    expect(shown.chips.map((c) => c.command)).toEqual(["review", "trip"]);
    expect(plainText(shown.text)).toBe("please /review this, /trip. Thanks");
  });

  it("are not the one the text ends with, which may go on", () => {
    expect(show("please /review").chips).toEqual([]);
    expect(show("please /review ").chips).toHaveLength(1);
  });

  it("have the same places in both texts", () => {
    const text = "a /review b /trip c";
    const { chips } = show(text);
    for (let at = 0; at <= text.length; at++) expect(toPlain(chips, toShown(chips, at))).toBe(at);
    // In the room around a command
    expect(toPlain(chips, chips[0].shownStart + 1)).toBe(2);
    expect(toPlain(chips, chips[0].shownEnd - 1)).toBe(9);
  });
});

describe("a change in the composer", () => {
  it("is made in the text, before, between and after chips", () => {
    expect(edit("|", "h")).toBe("h|");
    expect(edit("please /review|", " ")).toBe("please /review |");
    expect(edit("please /review th|s", "i")).toBe("please /review thi|s");
    expect(edit("|/review this", "x ")).toBe("x |/review this");
    expect(edit("/review aa|a", "a")).toBe("/review aaa|a");
    expect(edit("/review a|b /trip c|d", "X")).toBe("/review aX|d");
    expect(edit("/review a| b", "Delete")).toBe("/review a|b");
  });

  it("deletes a chip as a whole, with the space it leaves", () => {
    expect(edit("please /review| this", "Backspace")).toBe("please |this");
    expect(edit("please |/review this", "Delete")).toBe("please |this");
    expect(edit("/review|, this", "Backspace")).toBe("|, this");
    expect(edit("please /rev|iew th|is", "Backspace")).toBe("please |is");
  });

  it("makes a chip text again when it is typed into, or no space follows it", () => {
    expect(edit("/review| this", "-code")).toBe("/review-code| this");
    expect(edit("/review |", "Backspace")).toBe("/review|");
    expect(edit("/rev|iew this", "x")).toBe("/revx|iew this");
  });

  it("takes pasted text without the room of copied chips", () => {
    expect(edit("a |", show("/review this").text)).toBe("a /review this|");
  });
});

describe("a command being typed", () => {
  const typed = (marked: string) => typedCommand(marked.replace("|", ""), show(marked.replace("|", "")), marked.indexOf("|"));

  it("is found wherever the cursor is", () => {
    expect(typed("/|")).toEqual({ start: 0, word: "" });
    expect(typed("please look at this /Rev|")).toEqual({ start: 20, word: "rev" });
    expect(typed("please\n/re| this")).toEqual({ start: 7, word: "re" });
    expect(typed("/review this and /tr|")).toEqual({ start: 17, word: "tr" });
  });

  it("is not found in a chip, a path or a URL, or with the cursor elsewhere", () => {
    for (const text of ["/review| this", "/rev|iew this", "/etc/ho|", "and/or|", "https://a|", "/rev and| this", "|/rev"]) expect(typed(text)).toBeNull();
    expect(typedCommand("/re", show("/re"), null)).toBeNull();
  });

  it("gives way to the command that was picked, with the cursor after it", () => {
    const complete = (marked: string, command: string) => {
      const text = marked.replace("|", "");
      const done = completeCommand(text, typed(marked)!, command);
      return `${done.text.slice(0, done.cursor)}|${done.text.slice(done.cursor)}`;
    };
    expect(complete("please /re|", "review")).toBe("please /review |");
    expect(complete("please /re| this", "review")).toBe("please /review |this");
    expect(complete("/re|vi this", "review")).toBe("/review |this");
    expect(complete("/re|this", "review")).toBe("/review |this");
  });
});

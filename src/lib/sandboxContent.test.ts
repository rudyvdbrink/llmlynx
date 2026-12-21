import { describe, expect, it } from "vitest";
import { hasSandboxContent } from "./sandboxContent";
import type { DisplayMessage, ToolStep, TraceItem } from "./types";

const step = (name: string): TraceItem => ({ kind: "tool", step: { id: name, name, label: name, icon: "spanner", state: "done" } satisfies ToolStep });
const file = (name: string, mimeType: string): DisplayMessage["files"] => [{ id: name, name, mimeType, size: 10 }];
const chat = (...messages: DisplayMessage[]): DisplayMessage[] => messages;

describe("hasSandboxContent", () => {
  it("is false for a chat with nothing in its sandbox", () => {
    expect(hasSandboxContent(chat())).toBe(false);
    expect(
      hasSandboxContent(
        chat({ role: "user", content: "hi" }, { role: "assistant", content: "hello", trace: [{ kind: "text", text: "hello" }, step("web_search")] })
      )
    ).toBe(false);
  });

  it.each([
    ["report.pdf", "application/pdf"],
    ["notes.txt", "text/plain"],
    ["data.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    ["photo.png", "image/png"],
  ])("is true when the user attached a file: %s", (name, mimeType) => {
    expect(hasSandboxContent(chat({ role: "user", content: "here", files: file(name, mimeType) }, { role: "assistant", content: "thanks" }))).toBe(true);
  });

  it("includes files attached between tool rounds", () => {
    const message = { id: "q", content: "", commands: [], files: file("note.txt", "text/plain") };
    expect(hasSandboxContent([{ trace: [step("web_search"), { kind: "user", message }] }])).toBe(true);
  });

  it("is true when a reply made a file", () => {
    expect(
      hasSandboxContent(
        chat({ role: "user", content: "write it" }, { role: "assistant", content: "done", files: file("memo.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document") })
      )
    ).toBe(true);
  });

  it.each(["run_code", "install_packages", "web_fetch", "git", "create_file", "edit_file", "edit_files", "undo_file", "update_notes"])(
    "is true after a reply used %s",
    (name) => {
      expect(hasSandboxContent(chat({ role: "user", content: "go" }, { role: "assistant", content: "", trace: [step(name)] }))).toBe(true);
    }
  );
});

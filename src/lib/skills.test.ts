// Tests of the slash commands of skills.

import { describe, expect, it } from "vitest";
import { BUILTIN_COMMANDS, commandError, leadingCommand, normalizeCommand, splitCommand } from "./skills";

describe("a skill's slash command", () => {
  it("is stored without its slash, in lowercase", () => {
    expect(normalizeCommand(" /Review ")).toBe("review");
    expect(normalizeCommand("")).toBe("");
  });

  it("has lowercase letters, digits, - and _ only, and is none of the chat's own", () => {
    expect(commandError("")).toBeNull();
    expect(commandError("code-review_2")).toBeNull();
    expect(commandError("code review")).toMatch(/lowercase letters/);
    expect(commandError("-x")).toMatch(/lowercase letters/);
    expect(commandError("compact")).toMatch(/command of the chat itself/);
    expect(commandError("clear")).toMatch(/command of the chat itself/);
    expect(commandError("x".repeat(33))).toMatch(/too long/);
  });

  it("is found at the start of a message only, followed by a space or nothing", () => {
    expect(leadingCommand("/review")).toBe("review");
    expect(leadingCommand("/Review this diff")).toBe("review");
    expect(leadingCommand("  /review\nthis")).toBe("review");
    expect(leadingCommand("please /review")).toBeNull();
    expect(leadingCommand("/etc/hosts is a file")).toBeNull();
    expect(leadingCommand("/")).toBeNull();
  });
});

describe("the command in the composer's text", () => {
  const commands = [...BUILTIN_COMMANDS, { command: "review", description: "Reviews code." }];
  const split = (text: string) => {
    const { command, rest } = splitCommand(text, commands);
    return [command?.command ?? null, rest];
  };

  it("is split off once a space follows it, and nothing of the rest is lost", () => {
    expect(split("/review ")).toEqual(["review", ""]);
    expect(split("/Review  this\ndiff ")).toEqual(["review", " this\ndiff "]);
    expect(split("/review\nthis")).toEqual(["review", "this"]);
    expect(split("/compact keep the plan")).toEqual(["compact", "keep the plan"]);
  });

  it("is not there while it is typed, when it is unknown, or later in the text", () => {
    for (const text of ["", "/", "/review", "/nope this", "please /review this", " /review this"]) expect(split(text)).toEqual([null, text]);
  });

  it("is not there when text follows a command that takes none", () => {
    expect(split("/clear ")).toEqual(["clear", ""]);
    expect(split("/clear the table")).toEqual([null, "/clear the table"]);
  });
});

// Tests of the slash commands of skills.

import { describe, expect, it } from "vitest";
import { commandError, findCommands, normalizeCommand, withoutCommand } from "./skills";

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
});

describe("the commands in a text", () => {
  const find = (text: string) => findCommands(text, ["review", "review-code", "trip"]).map((f) => text.slice(f.start, f.end));

  it("are found at the start, in the middle and at the end", () => {
    expect(find("/review")).toEqual(["/review"]);
    expect(find("/Review this diff")).toEqual(["/Review"]);
    expect(find("please /review this,\nthen /trip")).toEqual(["/review", "/trip"]);
    expect(findCommands("please /Review this", ["review"])).toEqual([{ command: "review", start: 7, end: 14 }]);
  });

  it("are found with punctuation after them", () => {
    expect(find("run /review, then /trip.")).toEqual(["/review", "/trip"]);
  });

  it("are words of their own that are known", () => {
    expect(find("/review-code this")).toEqual(["/review-code"]);
    for (const text of ["/", "/reviews", "/nope", "/review/all", "/review.md", "a/review", "https://a.example/review", '"/review"']) {
      expect(find(text)).toEqual([]);
    }
    expect(findCommands("/review", [])).toEqual([]);
  });

  it("are taken out with the space they leave", () => {
    expect(withoutCommand("/compact", "compact")).toBe("");
    expect(withoutCommand("/compact keep the plan", "compact")).toBe("keep the plan");
    expect(withoutCommand("keep the plan /compact", "compact")).toBe("keep the plan");
    expect(withoutCommand("keep /compact the plan", "compact")).toBe("keep the plan");
  });
});

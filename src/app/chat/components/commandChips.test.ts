// Tests of the slash commands in a message of the user, rendered to HTML.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import MarkdownMessage from "./MarkdownMessage";

const render = (content: string, commands?: string[]) => renderToStaticMarkup(createElement(MarkdownMessage, { content, commands }));
const chips = (html: string) => [...html.matchAll(/<span class="[^"]*commandTag[^"]*">([^<]*)<\/span>/g)].map((m) => m[1]);

describe("the commands in a message", () => {
  it("show as chips, with the text around them as it was", () => {
    const html = render("please /review this,\n\n- then /trip.", ["review", "trip"]);
    expect(chips(html)).toEqual(["/review", "/trip"]);
    expect(html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim()).toBe("please /review this, then /trip.");
  });

  it("are text when they gave the model nothing, and in code", () => {
    expect(chips(render("please /review this", []))).toEqual([]);
    expect(chips(render("please /review this"))).toEqual([]);
    expect(chips(render("`a /review b`\n\n```\n/review\n```", ["review"]))).toEqual([]);
  });
});

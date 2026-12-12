// Tests of what a dollar sign means in a reply, through its markdown rendered
// to HTML: math is typeset, and amounts of money stay text.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import MarkdownMessage from "./MarkdownMessage";
import ReasoningText from "./ReasoningText";
import { isMath } from "./mathText";

const render = (content: string) => renderToStaticMarkup(createElement(MarkdownMessage, { content }));
const reasoning = (text: string) => renderToStaticMarkup(createElement(ReasoningText, { text }));
const formulas = (html: string) => html.match(/class="katex"/g)?.length ?? 0;
const displayed = (html: string) => html.match(/class="katex-display"/g)?.length ?? 0;
/** The TeX of each formula, as KaTeX keeps it beside what it typesets. */
const sources = (html: string) =>
  [...html.matchAll(/<annotation encoding="application\/x-tex">([\s\S]*?)<\/annotation>/g)].map((m) => m[1].trim());

describe("dollars that are money", () => {
  const texts = [
    "It costs $5 and $10 for two.",
    "From $5 to $10, or $1,000 ($900 on sale).",
    "Plans: $20/mo ($240/yr) and $20/mo ($X for teams).",
    "I paid $5, then got 3$ back.",
    "Between $5-$10, $5–$10 or US$5 and A$7.",
    "Set $HOME and $PATH first.",
    "That is $5 million, and the rest is $ signs.",
    "One $ here and one $ there.",
  ];
  it.each(texts)("stay text: %s", (text) => {
    for (const html of [render(text), reasoning(text)]) {
      expect(formulas(html)).toBe(0);
      expect(html.replace(/<[^>]+>/g, "")).toBe(text);
    }
  });

  it("keep the formatting between them", () => {
    const html = render("Either **$5** a month or **$50** a year, see [the $9 plan](https://a.example) for 3$.");
    expect(formulas(html)).toBe(0);
    expect(html).toContain("<strong>$5</strong> a month or <strong>$50</strong> a year");
    expect(html).toContain('href="https://a.example"');
  });

  it("stay text in tables and lists", () => {
    const html = render("| Plan | Price |\n|---|---|\n| A | $5 |\n| B | $10 |\n\n- $1 one\n- $2 two");
    expect(formulas(html)).toBe(0);
    expect(html).toContain("<td>$5</td>");
  });

  it("stand beside math in one line", () => {
    expect(sources(render("You pay $5 and then $x + 1$ more, so $10 in all when $x = 4$."))).toEqual(["x + 1", "x = 4"]);
  });
});

describe("math", () => {
  it("shows in its line", () => {
    const html = render("With $x^2$, the $n$th term, \\(a + b\\), $2 \\times 3$, $\\mathbb{R}^+$ and $$c$$ here.");
    expect(sources(html)).toEqual(["x^2", "n", "a + b", "2 \\times 3", "\\mathbb{R}^+", "c"]);
    expect(displayed(html)).toBe(0);
  });

  it("shows on its own when it fills its lines", () => {
    for (const text of ["So:\n\n$$E = mc^2$$\n\nDone.", "So:\n\\[E = mc^2\\]\nDone.", "So:\n\n\\[\nE = mc^2\n\\]\n\nDone.", "So:\n\n$$\nE = mc^2\n$$\n\nDone."]) {
      const html = render(text);
      expect(sources(html)).toEqual(["E = mc^2"]);
      expect(displayed(html)).toBe(1);
      expect(html).toContain("Done.");
    }
  });

  it("can hold words in TeX's own commands", () => {
    expect(isMath("f(x) = 1 \\text{ if x is even}")).toBe(true);
    expect(isMath("5 \\text{ apples and pears}")).toBe(true);
    expect(isMath("\\frac{\\text{distance covered}}{\\text{time taken}}")).toBe(true);
    expect(isMath("x\\,")).toBe(true);
  });

  it("over two lines in \\(…\\) does not open a block", () => {
    const html = render("\\(a +\nb\\) is the sum.\n\nMore text.");
    expect(sources(html)).toEqual(["a + b"]);
    expect(html).toContain("More text.");
  });
});

describe("code", () => {
  it("stays as written", () => {
    const html = render("Run `echo $a$` or ``x `$b$` y``:\n\n```sh\necho \"$A$ $$ \\(b\\)\"\n```\n\n~~~\n$c$\n~~~");
    expect(formulas(html)).toBe(0);
    expect(html).toContain("<code>echo $a$</code>");
    expect(html).toContain("x `$b$` y");
    expect(html.replace(/<[^>]+>/g, "")).toContain('echo &quot;$A$ $$ \\(b\\)&quot;');
    expect(html).toContain("$c$");
  });

  it("stays as written while it is still coming in", () => {
    const html = render("Run this:\n\n```sh\nexport A=$x$");
    expect(html.replace(/<[^>]+>/g, "")).toContain("export A=$x$");
  });
});

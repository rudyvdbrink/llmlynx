import { describe, expect, it } from "vitest";
import { delimiterOf, parseDelimited, withCells } from "./delimited";

describe("parseDelimited", () => {
  it("reads quoted fields, and keeps each as the text writes it", () => {
    const { rows, raw } = parseDelimited('name,note\r\n"a,b","say ""hi"""\r\n"line\nbreak",', ",", 100);
    expect(rows).toEqual([["name", "note"], ["a,b", 'say "hi"'], ["line\nbreak", ""]]);
    expect(raw).toEqual([["name", "note"], ['"a,b"', '"say ""hi"""'], ['"line\nbreak"', ""]]);
  });

  it("says when there are more rows", () => {
    expect(parseDelimited("a\nb\nc\n", ",", 2)).toEqual({ rows: [["a"], ["b"]], raw: [["a"], ["b"]], more: true });
    expect(parseDelimited("a\nb\n", ",", 2).more).toBe(false);
  });
});

describe("delimiterOf", () => {
  it.each([
    ["commas", "name,amount\nbolt,3\n", ","],
    ["semicolons", "name;amount\nbolt;3\n", ";"],
    ["semicolons, with commas in the numbers", "1,5;2,5\n3,5;4,5\n", ";"],
    ["semicolons, also in quotes", '"b;c";d\n"e;f";g\n', ";"],
    ["commas, with semicolons in quotes", '1,"red;blue"\n2,"green;grey"\n', ","],
    ["commas, with semicolons in the text", "id,note\n1,one; two\n2,three\n", ","],
    ["tabs", "name\tamount\nbolt\t3\n", "\t"],
    ["nothing", "one\ntwo\n", ","],
    ["no text", "", ","],
  ])("finds what is between the cells: %s", (_what, text, delimiter) => {
    expect(delimiterOf("data.csv", text)).toBe(delimiter);
  });

  it("is a tab for TSV, whatever the text has", () => {
    expect(delimiterOf("data.TSV", "a,b\nc,d\n")).toBe("\t");
  });
});

describe("withCells", () => {
  it.each(['"b;c";d\n', 'a;"b;c";d\n', '"a",1\n', 'a,5" pipe\n', "a,b\n\nc,d\n", "a,b\nc", '1\n""', ""])("leaves the text as it is without changes: %j", (text) => {
    for (const delimiter of [",", ";"]) expect(withCells(text, delimiter, [])).toBe(text);
  });

  it("changes only the cell it is told to", () => {
    expect(withCells('"b;c";"d"\n"001";2\n', ";", [{ row: 1, column: 1, value: "3" }])).toBe('"b;c";"d"\n"001";3\n');
  });

  it("quotes a changed cell that needs it", () => {
    const changes = [
      { row: 0, column: 0, value: "a;b" },
      { row: 0, column: 1, value: 'say "hi"' },
      { row: 1, column: 0, value: "a,b" },
    ];
    expect(withCells("1;2\n3;4\n", ";", changes)).toBe('"a;b";"say ""hi"""\na,b;4\n');
  });

  it("adds rows and cells that are not there yet, and ends as the text did", () => {
    expect(withCells("a,b\nc,d", ",", [{ row: 2, column: 1, value: "x" }])).toBe("a,b\nc,d\n,x");
    expect(withCells("a\n", ",", [{ row: 0, column: 2, value: "x" }])).toBe("a,,x\n");
  });
});

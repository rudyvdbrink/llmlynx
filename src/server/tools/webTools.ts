import { checkStart, checkUrl, shortUrl, shorten, toInteger, urlParameter } from "./args";
import type { Args, ToolSpec } from "./definitions";

const MAX_QUERY_LENGTH = 400;
const TIME_RANGES = ["day", "week", "month", "year"];

/**
 * Page markdown from mcp-searxng without its images ("![alt](url)", also
 * inside links), which tell the model nothing and use up the text budget.
 */
function withoutImages(markdown: string): string {
  return markdown
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[\s*\]\([^)]*\)/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n");
}

const isImageSearch = (args: Args) => args.images === true || args.images === "true";

/**
 * Image results from mcp-searxng's full format, with only what the model
 * needs: the lines about scores, engines and categories go, and "Image
 * Source" becomes "Image".
 */
function imageResults(text: string): string {
  return text
    .split("\n")
    .filter((line) => !/^(Relevance Score|Engines|Category):/.test(line))
    .map((line) => line.replace(/^Image Source:/, "Image:"))
    .join("\n");
}

// SearXNG gives no reason when TinEye finds nothing, also when TinEye could not download the image
const NO_COPIES =
  "TinEye found no pages with this image. It finds copies of the same picture, also cropped, resized or edited, " +
  "not pictures that only look alike. It also finds nothing when it cannot download the image: the URL must be a " +
  "direct link to a public JPEG, PNG, GIF, BMP, TIFF or WebP file, and some sites refuse its downloads. A copy of " +
  "the image on another site may work.";

/**
 * TinEye's matches from mcp-searxng's full format: per page its title (the
 * image's file name there), URL, the date TinEye found it and the image's own
 * URL. The empty descriptions go, and the lines about scores, engines and
 * categories, as SearXNG's score only follows the order.
 */
function reverseImageResults(text: string): string {
  if (/No results found/.test(text)) return NO_COPIES;
  return text
    .split("\n")
    .filter((line) => !/^(Relevance Score|Engines|Category):/.test(line) && !/^Description:\s*$/.test(line))
    .map((line) => line.replace(/^Image Source:/, "Image:").replace(/^Published Date: (\d{4}-\d\d-\d\d).*/, "Found: $1"))
    .join("\n");
}

const startParameter = {
  type: "integer",
  description: "For long pages: the character to start reading at, as the previous result says. Default 0",
};

export const WEB_TOOLS: ToolSpec[] = [
  {
    name: "web_search",
    description:
      "Search the web. Returns the titles, URLs and short descriptions of the top results. " +
      "Use it for current events, recent facts and anything you are not sure about, and to find pages to read. " +
      "With images set to true it finds pictures instead, and each result also gives the URL of the image file itself.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to search for, as you would type it into a search engine" },
        time_range: {
          type: "string",
          enum: TIME_RANGES,
          description: "Only results from the last day, week, month or year. Leave out for any time",
        },
        images: { type: "boolean", description: "true to search for pictures. Default false" },
      },
      required: ["query"],
    },
    server: "search",
    needs: ["tools"],
    timeoutMs: 30_000,
    effects: { untrustedOutput: true, exec: false, sendsFiles: false },
    label(args, state) {
      const query = typeof args.query === "string" && args.query.trim() ? `: ${shorten(args.query)}` : "";
      const what = isImageSearch(args) ? "the web for images" : "the web";
      if (state === "running") return `Searching ${what}${query}`;
      return state === "done" ? `Searched ${what}${query}` : `Could not search ${what}${query}`;
    },
    toMcpCall(args) {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      if (!query) return { error: "query is required." };
      if (query.length > MAX_QUERY_LENGTH) return { error: `query is too long (at most ${MAX_QUERY_LENGTH} characters).` };
      const timeRange = typeof args.time_range === "string" && TIME_RANGES.includes(args.time_range) ? args.time_range : undefined;
      // Only the full results have the image file's URL ("Image Source")
      const kind = isImageSearch(args) ? { categories: "images", result_detail: "full" } : { result_detail: "compact" };
      return {
        name: "searxng_web_search",
        arguments: { query, num_results: 8, ...kind, ...(timeRange ? { time_range: timeRange } : {}) },
      };
    },
    finish(text, args) {
      return isImageSearch(args) ? imageResults(text) : text;
    },
  },
  {
    // SearXNG's TinEye engine, which searches by the URL in the query (see tools/searxng/settings.yml)
    name: "reverse_image_search_by_url",
    description:
      "Find the web pages that have a picture, by the URL of the image file: also copies that are cropped, resized or " +
      "edited, with when each was found. Use it to find where an image comes from, its original, or where else it is " +
      "used. It finds copies, not pictures that only look alike. The URL must be a direct link to a public image " +
      "file, such as an image URL from search results or a page; files of this conversation have no URL.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "The full URL of the image file, starting with https:// or http://" },
      },
      required: ["url"],
    },
    server: "search",
    needs: ["tools"],
    // TinEye downloads the image first: SearXNG gives it 25 seconds
    timeoutMs: 45_000,
    effects: { untrustedOutput: true, exec: false, sendsFiles: false },
    label(args, state) {
      const image = typeof args.url === "string" && args.url.trim() ? shortUrl(args.url) : "an image";
      if (state === "running") return `Searching the web for copies of ${image}`;
      return state === "done" ? `Searched the web for copies of ${image}` : `Could not search the web for copies of ${image}`;
    },
    toMcpCall(args) {
      const url = checkUrl(args.url);
      if ("error" in url) return url;
      return {
        name: "searxng_web_search",
        arguments: { query: url.url, engines: "tineye", num_results: 10, result_detail: "full" },
      };
    },
    finish(text) {
      return reverseImageResults(text);
    },
  },
  {
    name: "web_read",
    description:
      "Read a web page, PDF or text file as text. Fast, but the page's JavaScript does not run. " +
      "Long pages come in parts; the result says which start to use for the next part.",
    parameters: {
      type: "object",
      properties: { url: urlParameter, start: startParameter },
      required: ["url"],
    },
    server: "search",
    needs: ["tools"],
    timeoutMs: 30_000,
    effects: { untrustedOutput: true, exec: false, sendsFiles: false },
    label(args, state) {
      const page = shortUrl(args.url);
      if (state === "running") return `Reading ${page}`;
      return state === "done" ? `Read ${page}` : `Could not read ${page}`;
    },
    toMcpCall(args, textBudget) {
      const url = checkUrl(args.url);
      if ("error" in url) return url;
      const start = checkStart(args.start);
      if ("error" in start) return start;
      return { name: "web_url_read", arguments: { url: url.url, startChar: start.start, maxLength: textBudget } };
    },
    finish(text, args, textBudget) {
      // mcp-searxng cuts a long page off at maxLength without saying so
      const start = toInteger(args.start) ?? 0;
      const end = start + text.length;
      const more =
        text.length >= textBudget - 10
          ? `\n\n[Characters ${start} to ${end} of the page. There is probably more: call web_read with start=${end} for the next part.]`
          : "";
      return withoutImages(text) + more;
    },
  },
];

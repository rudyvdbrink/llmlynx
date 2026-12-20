// Tests of reverse_image_search_by_url: the call it makes on mcp-searxng and what the model gets back.

import { describe, expect, it } from "vitest";
import { toolIcon } from "@/lib/agentTools";
import { TOOL_DEFINITIONS, getToolDefinition, type ToolDefinition } from "./definitions";

const tool = getToolDefinition("reverse_image_search_by_url") as ToolDefinition & {
  toMcpCall: NonNullable<ToolDefinition["toMcpCall"]>;
  finish: NonNullable<ToolDefinition["finish"]>;
};

// What mcp-searxng 2.10.0 gives for SearXNG's TinEye engine with result_detail full
const MATCHES = [
  "Title: they-usually-have-steep-sloping-260nw-2193341133.jpg",
  "Description: ",
  "URL: https://www.shutterstock.com/image-photo/they-usually-have-steep-sloping-sides-2193341133",
  "Relevance Score: 1.000",
  "Engines: tineye",
  "Category: reverse image",
  "Published Date: 2022-09-16T00:00:00",
  "Image Source: https://image.shutterstock.com/image-photo/they-usually-have-steep-sloping-260nw-2193341133.jpg",
].join("\n");

describe("reverse_image_search_by_url", () => {
  it("asks SearXNG's TinEye engine about the image URL", () => {
    expect(tool.toMcpCall({ url: " https://images.example.com/photo.jpg?w=640 " }, 4000)).toEqual({
      name: "searxng_web_search",
      arguments: { query: "https://images.example.com/photo.jpg?w=640", engines: "tineye", num_results: 10, result_detail: "full" },
    });
  });

  it("refuses what is not an http or https URL, such as a file name", () => {
    expect(tool.toMcpCall({ url: "photo.jpg" }, 4000)).toEqual({ error: expect.stringMatching(/^Not a valid URL: photo\.jpg/) });
    expect(tool.toMcpCall({}, 4000)).toEqual({ error: "url is required." });
  });

  it("gives each page with its URL, when it was found and the image's own URL", () => {
    expect(tool.finish(MATCHES, {}, 4000)).toBe(
      [
        "Title: they-usually-have-steep-sloping-260nw-2193341133.jpg",
        "URL: https://www.shutterstock.com/image-photo/they-usually-have-steep-sloping-sides-2193341133",
        "Found: 2022-09-16",
        "Image: https://image.shutterstock.com/image-photo/they-usually-have-steep-sloping-260nw-2193341133.jpg",
      ].join("\n")
    );
  });

  it("says why TinEye may have found nothing", () => {
    const none = '🔍 No results found for "https://example.com/a.jpg". Try different search terms or check if SearXNG search engines are working.';
    expect(tool.finish(none, {}, 4000)).toMatch(/^TinEye found no pages with this image\. .*cannot download the image/);
  });

  it("is labelled by the image", () => {
    expect(tool.label({ url: "https://www.example.com/img/cat.jpg" }, "done")).toBe("Searched the web for copies of example.com/img/cat.jpg");
    expect(tool.label({}, "error")).toBe("Could not search the web for copies of an image");
  });
});

it("gives every tool the same icon during streaming and when reopening a chat", () => {
  for (const def of TOOL_DEFINITIONS) expect(def.icon, def.name).toBe(toolIcon(def.name));
});

// Tests of the effort a chat's model gets (see lib/effort.ts). Ollama is a
// stand-in that reports what its models' thinking takes.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newUser } from "@/test/db";
import type { KeptEffort } from "@/lib/effort";
import { chatSetup, effortChoicesOf, resolveTarget, type WantedEffort } from "./target";

const THINKING: Record<string, object> = {
  "levels:latest": { values: ["low", "medium", "high"], default: "medium" },
  "same-levels:latest": { values: ["low", "medium", "high"], default: "high" },
  "other-levels:latest": { values: [false, "low", "high", "xhigh"], default: "high" },
};

const low: KeptEffort = { value: "low", values: ["low", "medium", "high"] };
const xhigh: KeptEffort = { value: "xhigh", values: [false, "low", "high", "xhigh"] };

beforeEach(() => {
  vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
    const { model } = JSON.parse(String(init?.body)) as { model: string };
    return Response.json({ capabilities: ["completion", "thinking"], thinking: THINKING[model] });
  });
});
afterEach(() => vi.unstubAllGlobals());

async function effortOf(model: string, wanted: WantedEffort) {
  const userId = await newUser();
  const target = await resolveTarget(userId, `ollama:${model}`, undefined);
  const setup = await chatSetup(userId, target!, wanted);
  if ("error" in setup) throw new Error(setup.error);
  return setup.effort;
}

describe("the effort of a chat", () => {
  it("is what was kept, on a model that takes the same values", async () => {
    expect(await effortOf("levels:latest", { kept: [low] })).toEqual(low);
    expect(await effortOf("same-levels:latest", { kept: [null, low] })).toEqual(low);
  });

  it("is the model's default when what was kept is from a model with other values", async () => {
    expect(await effortOf("other-levels:latest", { kept: [low, low] })).toBeNull();
  });

  it("is the first of the kept ones that is for the model: the conversation's, then the user's", async () => {
    expect(await effortOf("other-levels:latest", { kept: [low, xhigh] })).toEqual(xhigh);
    expect(await effortOf("levels:latest", { kept: [low, { ...low, value: "high" }] })).toEqual(low);
  });

  it("is what the user set for the chat before anything kept, null for the default", async () => {
    expect(await effortOf("levels:latest", { set: "high", kept: [low] })).toEqual({ ...low, value: "high" });
    expect(await effortOf("levels:latest", { set: null, kept: [low] })).toBeNull();
    expect(await effortOf("levels:latest", { set: "xhigh", kept: [low] })).toBeNull();
  });

  it("has an agent's own reasoning option as its default", () => {
    const agent = { settings: { reasoning: "high" } } as unknown as Parameters<typeof effortChoicesOf>[0]["agent"];
    const info = { effort: { values: ["low", "medium", "high"], default: "medium" } };
    expect(effortChoicesOf({ agent }, info)).toEqual({ values: ["low", "medium", "high"], default: "high" });
  });
});

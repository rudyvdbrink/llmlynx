import { describe, expect, it } from "vitest";
import { effortControl, effortLabel, isEffortValue, toEffortChoices, validEffort } from "./effort";

describe("toEffortChoices", () => {
  it("orders the values from least to most and keeps the default", () => {
    expect(toEffortChoices(["high", false, "low", "medium"], "medium")).toEqual({
      values: [false, "low", "medium", "high"],
      default: "medium",
    });
  });

  it("counts off and on as false and true, each once", () => {
    // qwen4 on Ollama reports both false and "off"
    expect(toEffortChoices([false, "off", "low", "high", "xhigh"], "high")).toEqual({
      values: [false, "low", "high", "xhigh"],
      default: "high",
    });
    // OpenRouter's catalog names on and off for models without levels
    expect(toEffortChoices(["off", "on"], "on")).toEqual({ values: [false, true], default: true });
  });

  it("is null for a model that cannot think, or reports nothing to choose", () => {
    expect(toEffortChoices([false], false)).toBeNull();
    expect(toEffortChoices([], null)).toBeNull();
    expect(toEffortChoices(["medium"], "medium")).toBeNull();
  });

  it("has no default when the model's default is not among its values", () => {
    expect(toEffortChoices(["low", "high"], "medium")).toEqual({ values: ["low", "high"], default: null });
    expect(toEffortChoices([false, true], null)).toEqual({ values: [false, true], default: null });
  });

  it("keeps levels it does not know after the known ones, in the model's order", () => {
    expect(toEffortChoices(["deep", "low", "quick", "high"], null)?.values).toEqual(["low", "high", "deep", "quick"]);
  });
});

describe("effortControl", () => {
  it("is a switch for on and off, a slider when there are levels", () => {
    expect(effortControl({ values: [false, true], default: true })).toBe("toggle");
    expect(effortControl({ values: [false, "low", "high"], default: "low" })).toBe("slider");
    expect(effortControl({ values: ["low", "medium", "high"], default: null })).toBe("slider");
  });
});

describe("validEffort", () => {
  const choices = { values: [false, "low", "high"], default: "low" };

  it("is the value when the model takes it, with off and on as false and true", () => {
    expect(validEffort(choices, "high")).toBe("high");
    expect(validEffort(choices, false)).toBe(false);
    expect(validEffort(choices, "off")).toBe(false);
  });

  it("is null for a value the model does not take, or when there is nothing to choose", () => {
    expect(validEffort(choices, "medium")).toBeNull();
    expect(validEffort(choices, true)).toBeNull();
    expect(validEffort(choices, 3)).toBeNull();
    expect(validEffort(null, "high")).toBeNull();
  });
});

describe("isEffortValue", () => {
  it("takes booleans and short names only", () => {
    expect(isEffortValue(true)).toBe(true);
    expect(isEffortValue("xhigh")).toBe(true);
    expect(isEffortValue("")).toBe(false);
    expect(isEffortValue("x".repeat(33))).toBe(false);
    expect(isEffortValue(null)).toBe(false);
    expect(isEffortValue(2)).toBe(false);
  });
});

describe("effortLabel", () => {
  it("names the values as the control shows them", () => {
    expect(effortLabel(false)).toBe("Off");
    expect(effortLabel(true)).toBe("On");
    expect(effortLabel("xhigh")).toBe("Extra high");
    expect(effortLabel("deep")).toBe("Deep");
  });
});

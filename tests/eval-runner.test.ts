import { describe, expect, it } from "vitest";
import { accuracyMeetsFloor, parseEvalArgs } from "@/src/eval/args.ts";

describe("parseEvalArgs --min-accuracy", () => {
  it("parses a valid floor in space form", () => {
    expect(
      parseEvalArgs(["--mock", "--min-accuracy", "0.45"]).minAccuracy,
    ).toBe(0.45);
  });

  it("parses a valid floor in = form", () => {
    expect(parseEvalArgs(["--mock", "--min-accuracy=0.45"]).minAccuracy).toBe(
      0.45,
    );
  });

  it("parses boundary floors 0 and 1", () => {
    expect(parseEvalArgs(["--min-accuracy", "0"]).minAccuracy).toBe(0);
    expect(parseEvalArgs(["--min-accuracy=1"]).minAccuracy).toBe(1);
  });

  it("returns undefined when the flag is absent", () => {
    expect(parseEvalArgs(["--mock", "--json"]).minAccuracy).toBeUndefined();
    expect(parseEvalArgs([]).minAccuracy).toBeUndefined();
  });

  it("rejects non-numeric values", () => {
    expect(() => parseEvalArgs(["--min-accuracy", "banana"])).toThrow(
      /--min-accuracy/,
    );
    expect(() => parseEvalArgs(["--min-accuracy", "NaN"])).toThrow(
      /--min-accuracy/,
    );
  });

  it("rejects values outside [0, 1]", () => {
    expect(() => parseEvalArgs(["--min-accuracy", "1.1"])).toThrow(
      /--min-accuracy/,
    );
    expect(() => parseEvalArgs(["--min-accuracy", "-0.1"])).toThrow(
      /--min-accuracy/,
    );
    expect(() => parseEvalArgs(["--min-accuracy=2"])).toThrow(/--min-accuracy/);
  });

  it("rejects a missing value", () => {
    expect(() => parseEvalArgs(["--min-accuracy"])).toThrow(/--min-accuracy/);
  });

  it("rejects a value followed by another flag", () => {
    expect(() => parseEvalArgs(["--min-accuracy", "--json"])).toThrow(
      /--min-accuracy/,
    );
  });
});

describe("accuracyMeetsFloor gate", () => {
  it("fails below the floor", () => {
    expect(accuracyMeetsFloor(0.45, 0.46)).toBe(false);
  });

  it("passes at the floor", () => {
    expect(accuracyMeetsFloor(0.45, 0.45)).toBe(true);
  });

  it("passes above the floor", () => {
    expect(accuracyMeetsFloor(0.5, 0.45)).toBe(true);
  });

  it("passes when no floor is set", () => {
    expect(accuracyMeetsFloor(0, undefined)).toBe(true);
    expect(accuracyMeetsFloor(0.45, undefined)).toBe(true);
  });
});

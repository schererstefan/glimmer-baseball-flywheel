import { describe, expect, it } from "vitest";
import { bootstrapCI, mean, percentile, wilsonCI } from "@/src/utils/stats.ts";

const SCORES = [
  0, 0, 0, 1, 1, 0.5, 0.5, 0.2, 0.8, 1, 0, 1, 0.3, 0.7, 0.5, 0.9, 0.1, 0.6, 0.4,
  1,
];

describe("bootstrapCI", () => {
  it("is deterministic for the same seed", () => {
    expect(bootstrapCI(SCORES, 800, 0.05, 1)).toEqual(
      bootstrapCI(SCORES, 800, 0.05, 1),
    );
  });

  it("differs for different seeds", () => {
    expect(bootstrapCI(SCORES, 800, 0.05, 1)).not.toEqual(
      bootstrapCI(SCORES, 800, 0.05, 2),
    );
  });

  it("is deterministic with the default seed", () => {
    expect(bootstrapCI(SCORES)).toEqual(bootstrapCI(SCORES));
  });

  it("returns [0, 0] for empty scores", () => {
    expect(bootstrapCI([])).toEqual([0, 0]);
    expect(bootstrapCI([], 800, 0.05, 1)).toEqual([0, 0]);
  });
});

describe("wilsonCI", () => {
  it("matches known values for 9/20", () => {
    const [lo, hi] = wilsonCI(9, 20);
    expect(lo).toBeCloseTo(0.2582, 4);
    expect(hi).toBeCloseTo(0.6579, 4);
  });

  it("matches known values for 0/20", () => {
    const [lo, hi] = wilsonCI(0, 20);
    expect(lo).toBeCloseTo(0, 4);
    expect(hi).toBeCloseTo(0.1611, 4);
  });

  it("matches known values for 20/20", () => {
    const [lo, hi] = wilsonCI(20, 20);
    expect(lo).toBeCloseTo(0.8389, 4);
    expect(hi).toBeCloseTo(1.0, 4);
  });

  it("returns [0, 0] when total is 0", () => {
    expect(wilsonCI(0, 0)).toEqual([0, 0]);
  });
});

describe("mean and percentile", () => {
  it("returns 0 for empty input", () => {
    expect(mean([])).toBe(0);
    expect(percentile([], 50)).toBe(0);
  });

  it("computes basic non-empty cases", () => {
    expect(mean([1, 2, 3, 4, 5])).toBeCloseTo(3);
    expect(percentile([1, 2, 3, 4, 5], 50)).toBe(3);
    expect(percentile([10, 20, 30], 95)).toBe(30);
  });
});

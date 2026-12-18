import { describe, expect, it } from "vitest";
import { type BaseballCase, validateCases } from "@/src/dataset/schema.ts";
import { generateSynthetic } from "@/src/training/synthetic.ts";

// Strip wall-clock fields (id / verified_at); compare only the
// seed-driven question/answer/category sequences.
function sequence(cases: BaseballCase[]) {
  return cases.map((c) => ({
    question: c.question,
    answer: c.answer,
    category: c.category,
  }));
}

const opts = (seed: number) => ({
  weakSlices: [{ slice: "category:stats", acc: 0.5 }],
  n: 20,
  seed,
  groundWithSearch: false,
});

describe("generateSynthetic seeding", () => {
  it("same seed produces identical candidate and kept sequences", async () => {
    const a = await generateSynthetic([], opts(7));
    const b = await generateSynthetic([], opts(7));

    expect(a.candidates.length).toBeGreaterThan(0);
    expect(a.kept.length).toBeGreaterThan(0);
    expect(sequence(b.candidates)).toEqual(sequence(a.candidates));
    expect(sequence(b.kept)).toEqual(sequence(a.kept));
  });

  it("different seed produces a different sequence", async () => {
    const a = await generateSynthetic([], opts(7));
    const b = await generateSynthetic([], opts(8));

    expect(sequence(b.candidates)).not.toEqual(sequence(a.candidates));
    expect(sequence(b.kept)).not.toEqual(sequence(a.kept));
  });
});

describe("generateSynthetic schema validity", () => {
  it("kept and candidates pass BaseballCaseSchema validation", async () => {
    const result = await generateSynthetic([], opts(7));

    expect(result.kept.length).toBeGreaterThan(0);
    expect(result.candidates.length).toBeGreaterThan(0);
    expect(() => validateCases(result.kept)).not.toThrow();
    expect(() => validateCases(result.candidates)).not.toThrow();
    for (const c of [...result.kept, ...result.candidates]) {
      expect(c.id).toMatch(/^bb_[a-z0-9_]+$/);
      expect(c.id).not.toContain("::");
    }
  });

  it("rejects invalid generation instead of keeping it", async () => {
    const result = await generateSynthetic([], {
      ...opts(7),
      categoryOverride: "not_a_category",
    });

    expect(result.kept).toEqual([]);
    expect(result.candidates).toEqual([]);
    expect(result.rejected.length).toBeGreaterThan(0);
    expect(result.rejected[0]?.reason).toMatch(/category/);
  });
});

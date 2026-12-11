import { describe, expect, it } from "vitest";
import type { BaseballCase } from "@/src/dataset/schema.ts";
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

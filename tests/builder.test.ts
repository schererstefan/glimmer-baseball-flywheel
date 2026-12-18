import { describe, expect, it } from "vitest";
import { extendManifest } from "@/src/dataset/builder.ts";
import {
  type BaseballCase,
  type DatasetManifest,
  validateDataset,
} from "@/src/dataset/schema.ts";

function makeCase(
  overrides: Partial<BaseballCase> & { id: string },
): BaseballCase {
  return {
    question: "Who won the 2024 World Series and who did they beat?",
    answer: "Los Angeles Dodgers defeated the New York Yankees 4-1",
    alternates: [],
    category: "history",
    team: null,
    difficulty: "easy",
    freshness: "static",
    gold_sources: ["https://en.wikipedia.org/wiki/2024_World_Series"],
    must_cite: [],
    numeric_answer: null,
    tolerance: null,
    tags: ["test"],
    verified_at: "2026-08-16",
    expected_tools: ["web_search"],
    explanation: "Test fixture case.",
    ...overrides,
  };
}

describe("extendManifest", () => {
  it("rebuilds total and by_* stats from cases and validates", () => {
    expect(typeof extendManifest).toBe("function");
    const base = [
      makeCase({
        id: "bb_stats_001",
        question: "What was Aaron Judge's home runs in the 2024 season?",
        answer: "Aaron Judge hit 58 home runs in the 2024 season",
        category: "stats",
        team: "NYY",
        difficulty: "easy",
        freshness: "static",
      }),
      makeCase({
        id: "bb_history_001",
        category: "history",
        team: null,
        difficulty: "medium",
        freshness: "seasonal",
      }),
    ];
    const kept = [
      makeCase({
        id: "bb_stats_002",
        question: "Who led the Los Angeles Dodgers in home runs in 2024?",
        answer: "Shohei Ohtani led the Dodgers with 54 home runs in 2024",
        category: "stats",
        team: "LAD",
        difficulty: "hard",
        freshness: "live",
      }),
    ];
    const manifest: DatasetManifest = {
      version: "v1.0.0",
      created_at: "2026-08-16T00:00:00Z",
      total: 999,
      by_category: { stats: 999 },
      by_team: { NYY: 999 },
      by_difficulty: { easy: 999 },
      by_freshness: { static: 999 },
      source: "fixture-source",
      cases: base,
    };

    const extended = extendManifest(manifest, kept);

    expect(extended.total).toBe(3);
    expect(extended.total).toBe(extended.cases.length);
    expect(extended.version).toBe("v1.0.0+synth1");
    expect(extended.source).toBe("fixture-source");
    expect(extended.created_at).toBe("2026-08-16T00:00:00Z");
    expect(extended.by_category).toEqual({ stats: 2, history: 1 });
    expect(extended.by_team).toEqual({ NYY: 1, null: 1, LAD: 1 });
    expect(extended.by_difficulty).toEqual({
      easy: 1,
      medium: 1,
      hard: 1,
    });
    expect(extended.by_freshness).toEqual({
      static: 1,
      seasonal: 1,
      live: 1,
    });
    expect(validateDataset(extended)).toEqual(extended);
    expect(() =>
      validateDataset(JSON.parse(JSON.stringify(extended))),
    ).not.toThrow();
  });
});

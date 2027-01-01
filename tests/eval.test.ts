import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { loadDataset, loadManifest } from "@/src/eval/harness.ts";
import { computeMetrics } from "@/src/eval/metrics.ts";
import type { JudgeVerdict } from "@/src/judge/types.ts";
import { buildDPO } from "@/src/training/dpo.ts";
import { buildSFT } from "@/src/training/sft.ts";

function fakeVerdict(
  id: string,
  verdict: JudgeVerdict["verdict"],
  score: number,
): JudgeVerdict {
  return {
    id,
    verdict,
    score,
    confidence: 0.9,
    grounded: verdict !== "incorrect",
    hallucinationDetected: verdict === "incorrect",
    reasoning: `fake ${verdict}`,
    evidence: [
      {
        url: "https://example.com",
        title: "ex",
        snippet: "ex",
        fetchedAt: new Date().toISOString(),
        source: "mock",
      },
    ],
    citations: ["https://example.com"],
    latencyMs: 123,
    judgeModel: "mock/rubric",
    abstained: verdict === "abstain",
  };
}

describe("computeMetrics", () => {
  it("computes accuracy and slices", () => {
    const verdicts = [
      fakeVerdict("a", "correct", 1),
      fakeVerdict("b", "correct", 1),
      fakeVerdict("c", "incorrect", 0),
      fakeVerdict("d", "partial", 0.5),
    ];
    const cases = [
      {
        category: "stats",
        team: "NYY",
        difficulty: "easy",
        freshness: "static",
      },
      {
        category: "stats",
        team: "LAD",
        difficulty: "hard",
        freshness: "seasonal",
      },
      {
        category: "history",
        team: null,
        difficulty: "easy",
        freshness: "static",
      },
      {
        category: "history",
        team: null,
        difficulty: "easy",
        freshness: "static",
      },
    ];
    const m = computeMetrics(verdicts, cases as any);
    expect(m.total).toBe(4);
    expect(m.correct).toBe(2);
    expect(m.accuracy).toBeCloseTo(0.5);
    expect(m.byCategory.stats).toBeDefined();
    expect(m.byDifficulty.easy).toBeDefined();
    expect(m.accuracyCI.length).toBe(2);
    expect(m.judgeModel).toBe("mock/rubric");
  });
});

describe("SFT", () => {
  it("builds records with citations", () => {
    const cases: any[] = [
      {
        id: "bb_test_001",
        question: "Where do Yankees play?",
        answer: "Yankee Stadium",
        alternates: [],
        category: "ballpark",
        team: "NYY",
        difficulty: "easy",
        freshness: "static",
        gold_sources: ["https://en.wikipedia.org/wiki/Yankee_Stadium"],
        must_cite: [],
        numeric_answer: null,
        tolerance: null,
        tags: [],
        verified_at: "2026-08-16",
        expected_tools: [],
        explanation: "In the Bronx",
      },
    ];
    const sft = buildSFT(cases, { augment: 1 });
    expect(sft.length).toBe(2);
    expect(sft[0]!.messages[2]!.content).toContain("Yankee Stadium");
  });
});

describe("DPO", () => {
  it("mines failures into pairs", () => {
    const evalCases: any[] = [
      {
        id: "bb_test_001",
        question: "Who won 2024 WS?",
        goldAnswer: "Dodgers 4-1",
        category: "history",
        team: null,
        difficulty: "easy",
        freshness: "static",
        modelAnswer: "Yankees won",
        verdict: fakeVerdict("bb_test_001", "incorrect", 0),
        gold_sources: [],
      },
    ];
    const pairs = buildDPO(evalCases);
    expect(pairs.length).toBe(1);
    expect(pairs[0]!.chosen).toContain("Dodgers");
    expect(pairs[0]!.rejected).toContain("Yankees");
  });
});

describe("loadDataset validation", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs.length = 0;
  });

  function writeManifest(value: unknown): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-eval-"));
    tmpDirs.push(dir);
    const filePath = path.join(dir, "dataset.json");
    fs.writeFileSync(filePath, JSON.stringify(value), "utf8");
    return filePath;
  }

  const validCase = {
    id: "bb_test_001",
    question: "Who won the 2024 World Series?",
    answer: "Dodgers",
    category: "stats",
    team: null,
    difficulty: "easy",
    freshness: "static",
    gold_sources: ["https://example.com"],
    verified_at: "2026-12-04",
  };

  function manifestFor(cases: unknown[]) {
    return {
      version: "v1",
      created_at: "2026-12-04T00:00:00.000Z",
      total: cases.length,
      by_category: {},
      by_team: {},
      by_difficulty: {},
      by_freshness: {},
      source: "test",
      cases,
    };
  }

  it("throws when the manifest is missing cases", () => {
    const filePath = writeManifest({
      version: "v1",
      created_at: "2026-12-04T00:00:00.000Z",
      total: 0,
      by_category: {},
      by_team: {},
      by_difficulty: {},
      by_freshness: {},
      source: "test",
    });
    expect(() => loadDataset(filePath)).toThrow(ZodError);
  });

  it("throws when a case is missing answer", () => {
    const caseWithoutAnswer = {
      id: "bb_test_001",
      question: "Who won the 2024 World Series?",
      category: "stats",
      team: null,
      difficulty: "easy",
      freshness: "static",
      gold_sources: ["https://example.com"],
      verified_at: "2026-12-04",
    };
    const filePath = writeManifest(manifestFor([caseWithoutAnswer]));
    expect(() => loadDataset(filePath)).toThrow(ZodError);
  });

  it("returns a valid manifest", () => {
    const filePath = writeManifest(manifestFor([validCase]));
    const loaded = loadDataset(filePath);
    expect(loaded.cases).toHaveLength(1);
    expect(loaded.cases.map((c) => c.answer)).toEqual(["Dodgers"]);
  });
});

describe("loadManifest", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    tmpDirs.length = 0;
  });

  function writeManifestFile(value: unknown): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-eval-manifest-"));
    tmpDirs.push(dir);
    const filePath = path.join(dir, "dataset.json");
    fs.writeFileSync(filePath, JSON.stringify(value), "utf8");
    return filePath;
  }

  const validCase = {
    id: "bb_test_001",
    question: "Who won the 2024 World Series?",
    answer: "Dodgers",
    category: "stats",
    team: null,
    difficulty: "easy",
    freshness: "static",
    gold_sources: ["https://example.com"],
    verified_at: "2026-12-04",
  };

  function manifestFor(cases: unknown[]) {
    return {
      version: "v1",
      created_at: "2026-12-04T00:00:00.000Z",
      total: cases.length,
      by_category: {},
      by_team: {},
      by_difficulty: {},
      by_freshness: {},
      source: "test",
      cases,
    };
  }

  it("loads a valid manifest file", () => {
    const filePath = writeManifestFile(manifestFor([validCase]));
    const loaded = loadManifest(filePath);
    expect(loaded.version).toBe("v1");
    expect(loaded.cases).toHaveLength(1);
    expect(loaded.cases.map((c) => c.answer)).toEqual(["Dodgers"]);
  });

  it("throws naming the path when the file is missing", () => {
    const missing = path.join(os.tmpdir(), "does-not-exist-dataset.json");
    expect(() => loadManifest(missing)).toThrow(missing);
  });

  it("throws naming the path on an invalid manifest", () => {
    const filePath = writeManifestFile({
      ...manifestFor([validCase]),
      total: 999,
    });
    expect(() => loadManifest(filePath)).toThrow(filePath);
  });
});

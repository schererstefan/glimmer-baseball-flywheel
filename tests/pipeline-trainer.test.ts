import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  artifactLink,
  buildFlywheelReport,
  isHelpRequested,
  isStubTrainerBackend,
} from "@/src/flywheel/orchestrator.ts";
import {
  callTrainer,
  mockTrainer,
  resolveBackend,
  runPipeline,
} from "@/src/training/pipeline.ts";

const DATASET = path.resolve("dataset/v1/baseball.json");

function tmpOutDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-trainer-"));
}

function writeTrainerInputs(dir: string): { sftPath: string; dpoPath: string } {
  fs.mkdirSync(dir, { recursive: true });
  const sftPath = path.join(dir, "sft.jsonl");
  const dpoPath = path.join(dir, "dpo.jsonl");
  fs.writeFileSync(sftPath, '{"q":"a"}\n{"q":"b"}\n', "utf-8");
  fs.writeFileSync(dpoPath, '{"q":"c"}\n', "utf-8");
  return { sftPath, dpoPath };
}

describe("callTrainer non-mock backends are skipped stubs", () => {
  it.each(["unsloth", "axolotl", "ollama"] as const)(
    "%s returns skipped (never success) with not-implemented message",
    async (backend) => {
      const out = tmpOutDir();
      const { sftPath, dpoPath } = writeTrainerInputs(out);
      const res = await callTrainer(sftPath, dpoPath, {
        backend,
        outputDir: out,
      });
      expect(res.status).toBe("skipped");
      expect(res.status).not.toBe("success");
      expect(res.message).toContain(`${backend} not implemented — would run:`);
      expect(res.message).toContain("would run:");
    },
  );

  it("keeps the would-run command text for each backend", async () => {
    const out = tmpOutDir();
    const { sftPath, dpoPath } = writeTrainerInputs(out);
    const unsloth = await callTrainer(sftPath, dpoPath, {
      backend: "unsloth",
      outputDir: out,
    });
    expect(unsloth.message).toContain("unsloth.train");
    const axolotl = await callTrainer(sftPath, dpoPath, {
      backend: "axolotl",
      outputDir: out,
    });
    expect(axolotl.message).toContain("axolotl train");
    const ollama = await callTrainer(sftPath, dpoPath, {
      backend: "ollama",
      outputDir: out,
    });
    expect(ollama.message).toContain("ollama create glimmer-baseball");
  });

  it("mock keeps the existing mock_ok flow", async () => {
    const out = tmpOutDir();
    const { sftPath, dpoPath } = writeTrainerInputs(out);
    const res = await callTrainer(sftPath, dpoPath, {
      backend: "mock",
      outputDir: out,
    });
    expect(res.status).toBe("mock_ok");
    expect(res.message).toContain("mock trainer ok");
  });
});

describe("mockTrainer mints no candidate", () => {
  it("returns only a log and no modelId", async () => {
    const out = tmpOutDir();
    const { sftPath, dpoPath } = writeTrainerInputs(out);
    const res = await mockTrainer(sftPath, dpoPath);
    expect(res.log).toContain("[mock-trainer]");
    expect(res.log).toContain("skipped in CI");
    expect(res).not.toHaveProperty("modelId");
    expect(JSON.stringify(res)).not.toContain("glimmer-ft-");
  });
});

describe("resolveBackend", () => {
  it("accepts each valid backend", () => {
    expect(resolveBackend("mock")).toBe("mock");
    expect(resolveBackend("unsloth")).toBe("unsloth");
    expect(resolveBackend("axolotl")).toBe("axolotl");
    expect(resolveBackend("ollama")).toBe("ollama");
  });

  it("defaults to mock when unset", () => {
    const prev = process.env.TRAINER_BACKEND;
    delete process.env.TRAINER_BACKEND;
    try {
      expect(resolveBackend()).toBe("mock");
    } finally {
      if (prev !== undefined) process.env.TRAINER_BACKEND = prev;
    }
  });

  it("throws on an unknown backend, naming the bad value and valid choices", () => {
    expect(() => resolveBackend("bogus-backend")).toThrow(/bogus-backend/);
    expect(() => resolveBackend("bogus-backend")).toThrow(/valid/);
    expect(() => resolveBackend("bogus-backend")).toThrow(/unsloth/);
  });
});

describe("runPipeline records no candidateModel", () => {
  let cwd: string;
  let workDir: string;

  afterEach(() => {
    process.chdir(cwd);
  });

  function sandbox(): { outDir: string } {
    cwd = process.cwd();
    workDir = tmpOutDir();
    process.chdir(workDir);
    return { outDir: path.join(workDir, "run") };
  }

  it("mock run: mock_ok and no candidateModel in result or manifests", async () => {
    const { outDir } = sandbox();
    const result = await runPipeline({
      datasetPath: DATASET,
      outputDir: outDir,
      trainer: "mock",
      mock: true,
      syntheticTarget: 2,
      seed: 42,
    });
    expect(result.trainerBackend).toBe("mock");
    expect(result.candidateModel).toBeUndefined();
    expect("candidateModel" in result).toBe(false);
    expect(result.manifestCompat?.steps.trainerResult.status).toBe("mock_ok");
    expect(fs.existsSync(path.join(outDir, "trainer.log"))).toBe(true);
    const legacy = JSON.parse(
      fs.readFileSync(
        path.join(outDir, `${result.runId}.manifest.json`),
        "utf-8",
      ),
    );
    expect("candidateModel" in legacy).toBe(false);
    const spec = JSON.parse(
      fs.readFileSync(path.join(outDir, "manifest.json"), "utf-8"),
    );
    expect(JSON.stringify(spec)).not.toContain("candidateModel");
  });

  it("skipped run: status skipped and no candidateModel anywhere", async () => {
    const { outDir } = sandbox();
    const result = await runPipeline({
      datasetPath: DATASET,
      outputDir: outDir,
      trainer: "unsloth",
      mock: true,
      syntheticTarget: 2,
      seed: 42,
    });
    expect(result.trainerBackend).toBe("unsloth");
    expect(result.candidateModel).toBeUndefined();
    expect("candidateModel" in result).toBe(false);
    expect(result.manifestCompat?.steps.trainerResult.status).toBe("skipped");
    expect(result.manifestCompat?.steps.trainerResult.message).toContain(
      "not implemented",
    );
    const legacy = JSON.parse(
      fs.readFileSync(
        path.join(outDir, `${result.runId}.manifest.json`),
        "utf-8",
      ),
    );
    expect("candidateModel" in legacy).toBe(false);
  });

  it("unknown backend rejects instead of falling back to mock", async () => {
    const { outDir } = sandbox();
    await expect(
      runPipeline({
        datasetPath: DATASET,
        outputDir: outDir,
        trainer: "bogus-backend" as never,
        mock: true,
        syntheticTarget: 1,
        seed: 42,
      }),
    ).rejects.toThrow(/bogus-backend/);
  });

  it("rejects on missing dataset and creates no output dir", async () => {
    const { outDir } = sandbox();
    const missing = path.join(workDir, "does-not-exist.json");
    await expect(
      runPipeline({
        datasetPath: missing,
        outputDir: outDir,
        trainer: "mock",
        mock: true,
        syntheticTarget: 1,
        seed: 42,
      }),
    ).rejects.toThrow(missing);
    expect(fs.existsSync(outDir)).toBe(false);
  });

  it("rejects on schema-invalid manifest and creates no output dir", async () => {
    const { outDir } = sandbox();
    const invalid = path.join(workDir, "invalid.json");
    fs.writeFileSync(
      invalid,
      JSON.stringify({ version: "v0", cases: [] }),
      "utf-8",
    );
    await expect(
      runPipeline({
        datasetPath: invalid,
        outputDir: outDir,
        trainer: "mock",
        mock: true,
        syntheticTarget: 1,
        seed: 42,
      }),
    ).rejects.toThrow(invalid);
    expect(fs.existsSync(outDir)).toBe(false);
  });
});

describe("flywheel report and help", () => {
  const baseReport = {
    iteration: 1,
    runId: "run-1",
    model: "mock-glimmer-iter1",
    datasetVersion: "v1.0.0",
    evaluatedCount: 20,
    syntheticKept: 20,
    judgeModel: "mock/rubric",
    accuracy: 0.45,
    prevBest: 0,
    promoted: true,
    reason: "first iteration",
    focusCategories: ["stats"],
    nextN: 44,
    weakSlices: [{ slice: "category:rules", acc: 0 }],
    metaHealth: "warn",
    metaRecommendations: ["refresh stale"],
    jsonPath: "evals/results/run-1.json",
    mdPath: "evals/results/run-1.md",
  };

  it("banners mock/skipped runs and states counts truthfully", () => {
    const report = buildFlywheelReport({
      ...baseReport,
      trainerBackend: "mock",
    });
    expect(report).toContain("Mock/no-candidate run — no model was trained");
    expect(report).toContain(
      "20 evaluated; 20 synthetic generated after eval, not evaluated",
    );
    expect(report).not.toContain("20+20");
  });

  it("banners skipped stub backends too", () => {
    for (const backend of ["unsloth", "axolotl", "ollama"]) {
      expect(isStubTrainerBackend(backend)).toBe(true);
      const report = buildFlywheelReport({
        ...baseReport,
        trainerBackend: backend,
      });
      expect(report).toContain("Mock/no-candidate run");
    }
    expect(isStubTrainerBackend("mock")).toBe(true);
  });

  it("uses actual counts and fixes artifact links", () => {
    const report = buildFlywheelReport({
      ...baseReport,
      trainerBackend: "mock",
      evaluatedCount: 7,
      syntheticKept: 3,
    });
    expect(report).toContain("7 evaluated; 3 synthetic generated after eval");
    expect(report).toContain("../../evals/results/run-1.json");
    expect(report).toContain("../../evals/results/run-1.md");
    expect(report).not.toContain("](evals/results/");
    expect(artifactLink("evals/results/x.json")).toBe(
      "../../evals/results/x.json",
    );
    expect(artifactLink("../../evals/results/x.json")).toBe(
      "../../evals/results/x.json",
    );
  });

  it("detects --help and -h", () => {
    expect(isHelpRequested(["node", "script", "--help"])).toBe(true);
    expect(isHelpRequested(["node", "script", "-h"])).toBe(true);
    expect(isHelpRequested(["node", "script", "--once"])).toBe(false);
    expect(isHelpRequested(["node", "script"])).toBe(false);
  });
});

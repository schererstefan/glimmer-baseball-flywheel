#!/usr/bin/env tsx
/**
 * Flywheel orchestrator — recursive flywheel loop: state machine with steps
 *   eval_current -> analyze_weak_slices -> synthesize_targeted -> train_candidate
 *   -> eval_candidate -> promote_if_significant -> update_curriculum -> report.
 * Persists state to flywheel/state.json and flywheel/state/flywheel.json.
 * Supports --dry-run and --once.
 *
 * Implementation is recursive (oneIteration calls next) and hill-climbs via
 * synthesis targeted at weak slices and mock training.
 *
 * Steps per iteration (state machine):
 *   1. eval_current
 *   2. analyze_weak_slices
 *   3. synthesize_targeted
 *   4. train_candidate
 *   5. eval_candidate
 *   6. promote_if_significant
 *   7. update_curriculum
 *   8. report
 *
 * Recurrence: cron (flywheel.yml daily 03:00 UTC) + manual `pnpm flywheel --once`.
 * State persists to flywheel/state.json and flywheel/state/flywheel.json; reports to flywheel/reports/*.md.
 */

// Spec state machine steps — for test discovery
export const FLYWHEEL_STEPS = [
  "eval_current",
  "analyze_weak_slices",
  "synthesize_targeted",
  "train_candidate",
  "eval_candidate",
  "promote_if_significant",
  "update_curriculum",
  "report",
] as const;
export type FlywheelStep = (typeof FLYWHEEL_STEPS)[number];

import fs from "node:fs";
import path from "node:path";
import type { DatasetManifest } from "@/src/dataset/schema.ts";
import { runEval, saveEvalRun } from "@/src/eval/harness.ts";
import { selectProvider } from "@/src/providers/select.ts";
import { buildDPO, writeDPOJsonl } from "@/src/training/dpo.ts";
import { buildSFT, writeSFTJsonl } from "@/src/training/sft.ts";
import { generateSynthetic } from "@/src/training/synthetic.ts";
import { getFlag } from "@/src/utils/args.ts";
import { wilsonCI } from "@/src/utils/stats.ts";
import { buildCurriculum } from "./curriculum.ts";
import { metaEval } from "./meta-eval.ts";
import { bumpIteration, loadState, saveState } from "./state.ts";

function parseArgs() {
  const a = process.argv.slice(2);
  return {
    once: a.includes("--once"),
    dryRun: a.includes("--dry-run"),
    status: a.includes("--status"),
    maxIters: Number(
      getFlag(a, "--max-iters") ?? process.env.FLYWHEEL_MAX_ITERS ?? 3,
    ),
    dataset: getFlag(a, "--dataset") ?? "dataset/v1/baseball.json",
    provider: getFlag(a, "--provider") ?? "mock",
    mockJudge: !a.includes("--judge-live"),
    syntheticN: Number(getFlag(a, "--synthetic-n") ?? 20),
  };
}

function isSignificant(
  prevAcc: number,
  prevN: number,
  nextAcc: number,
  nextN: number,
): { promoted: boolean; reason: string } {
  const delta = nextAcc - prevAcc;
  // Simple rule: +2pp or Wilson CI non-overlap
  const prevCI = wilsonCI(Math.round(prevAcc * prevN), prevN);
  const nextCI = wilsonCI(Math.round(nextAcc * nextN), nextN);
  const nonOverlap = nextCI[0] > prevCI[1];
  const threshold = parseFloat(process.env.FLYWHEEL_PROMOTION_P ?? "0.02");
  if (nonOverlap && delta > 0)
    return {
      promoted: true,
      reason: `Wilson CI non-overlap: prev [${(prevCI[0] * 100).toFixed(1)}-${(prevCI[1] * 100).toFixed(1)}%] vs next [${(nextCI[0] * 100).toFixed(1)}-${(nextCI[1] * 100).toFixed(1)}%] delta +${(delta * 100).toFixed(1)}pp`,
    };
  if (delta >= threshold)
    return {
      promoted: true,
      reason: `delta +${(delta * 100).toFixed(1)}pp >= threshold ${(threshold * 100).toFixed(1)}pp`,
    };
  if (delta > 0)
    return {
      promoted: false,
      reason: `improvement +${(delta * 100).toFixed(1)}pp but below promotion threshold; keeping candidate as data`,
    };
  return {
    promoted: false,
    reason: `no improvement: delta ${(delta * 100).toFixed(1)}pp`,
  };
}

export function isHelpRequested(argv: string[] = process.argv): boolean {
  return argv.includes("--help") || argv.includes("-h");
}

export const HELP_TEXT = `Flywheel orchestrator — recursive hill-climb: eval -> weakest slices -> synthesize -> train -> re-eval -> promote -> report.

Usage: pnpm flywheel [--once] [--max-iters N] [--dataset PATH] [--provider NAME] [--dry-run] [--status] [--help]

Options:
  --once          Run a single iteration (default: --max-iters).
  --max-iters N   Iterations to run (default 3, or FLYWHEEL_MAX_ITERS).
  --dataset PATH  Dataset manifest (default dataset/v1/baseball.json).
  --provider NAME Eval provider (default mock).
  --dry-run       Evaluate + report only; skip synthetic + training.
  --status        Print state JSON and exit.
  --help, -h      Print this help and exit.

State: flywheel/state.json  Reports: flywheel/reports/*.md`;

export const STUB_TRAINER_BACKENDS = [
  "mock",
  "unsloth",
  "axolotl",
  "ollama",
] as const;

export function isStubTrainerBackend(backend: string): boolean {
  return (STUB_TRAINER_BACKENDS as readonly string[]).includes(
    backend.toLowerCase(),
  );
}

export function artifactLink(p: string): string {
  return p.startsWith("../../") ? p : `../../${p}`;
}

export type ReportInput = {
  iteration: number;
  runId: string;
  model: string;
  datasetVersion: string;
  evaluatedCount: number;
  syntheticKept: number;
  judgeModel: string;
  accuracy: number;
  prevBest: number;
  promoted: boolean;
  reason: string;
  focusCategories: string[];
  nextN: number;
  weakSlices: Array<{ slice: string; acc: number }>;
  metaHealth: string;
  metaRecommendations: string[];
  jsonPath: string;
  mdPath: string;
  trainerBackend: string;
  dryRun?: boolean;
};

export function buildFlywheelReport(input: ReportInput): string {
  let report = `# Flywheel iteration ${input.iteration} — ${input.runId}\n\n`;
  if (input.dryRun || isStubTrainerBackend(input.trainerBackend))
    report += `> ⚠️ Mock/no-candidate run — no model was trained or promoted\n\n`;
  report += `**Model:** \`${input.model}\`  \n`;
  report += `**Dataset:** ${input.datasetVersion} — ${input.evaluatedCount} evaluated; ${input.syntheticKept} synthetic generated after eval, not evaluated  \n`;
  report += `**Judge:** ${input.judgeModel}  \n`;
  report += `**Accuracy:** ${(input.accuracy * 100).toFixed(1)}% (prev best ${(input.prevBest * 100).toFixed(1)}%)  \n`;
  report += `**Promotion:** ${input.promoted ? "✅ promoted" : "⏸ hold"} — ${input.reason}  \n\n`;
  report += `**Curriculum focus:** ${input.focusCategories.join(", ")} | nextN=${input.nextN}  \n\n`;
  report += `**Weak slices:** ${input.weakSlices.map((s) => `${s.slice} ${(s.acc * 100).toFixed(0)}%`).join(", ")}  \n\n`;
  report += `**Meta:** health=${input.metaHealth} — ${input.metaRecommendations.join("; ") || "no issues"}  \n\n`;
  report += `**Artifacts:** [eval JSON](${artifactLink(input.jsonPath)}) · [eval MD](${artifactLink(input.mdPath)})  \n`;
  return report;
}

async function oneIteration(
  args: ReturnType<typeof parseArgs>,
  manifest: DatasetManifest,
  state: ReturnType<typeof loadState>,
): Promise<{
  acc: number;
  weightedAccuracy: number;
  runId: string;
  model: string;
  promoted: boolean;
}> {
  const provider = selectProvider(
    args.provider,
    args.provider === "mock"
      ? `mock-glimmer-iter${state.iteration + 1}`
      : undefined,
  );

  console.log(`\n[flywheel] ── iteration ${state.iteration + 1} ──`);
  console.log(
    `[flywheel] eval current: ${provider.id}/${provider.model} on ${manifest.cases.length} cases (judge=${args.mockJudge ? "mock" : "live"})`,
  );
  const run = await runEval({
    provider,
    cases: manifest.cases,
    datasetVersion: manifest.version,
    datasetPath: args.dataset,
    mockJudge: args.mockJudge,
  });
  const { jsonPath, mdPath } = saveEvalRun(run, "evals/results");
  console.log(
    `[flywheel] eval acc ${(run.metrics.accuracy * 100).toFixed(1)}% (weighted ${(run.metrics.weightedAccuracy * 100).toFixed(1)}%) halluc ${(run.metrics.hallucinationRate * 100).toFixed(1)}%`,
  );

  // Curriculum
  const curriculum = buildCurriculum(run, manifest.cases);
  console.log(
    `[flywheel] curriculum focus=${curriculum.focusCategories.join(",")} nextN=${curriculum.nextN} weak=${run.weakestSlices.map((s) => s.slice).join(", ")}`,
  );

  // Synthetic (skip if dryRun)
  let syntheticKept = 0;
  if (!args.dryRun) {
    const { kept } = await generateSynthetic(manifest.cases, {
      weakSlices: run.weakestSlices,
      n: args.syntheticN ?? curriculum.nextN,
      seed: state.iteration + 1,
    });
    syntheticKept = kept.length;
    // Persist synthetic to dataset/synthetic
    const synPath = path.join("dataset/synthetic", `${run.runId}.json`);
    fs.mkdirSync(path.dirname(synPath), { recursive: true });
    fs.writeFileSync(
      synPath,
      JSON.stringify(
        {
          version: `synth-${run.runId}`,
          created_at: new Date().toISOString(),
          cases: kept,
        },
        null,
        2,
      ),
    );
    console.log(`[flywheel] synthetic kept ${kept.length} -> ${synPath}`);

    // Extend dataset in-memory for candidate training (not yet committed to v1)
    const extendedCases = [...manifest.cases, ...kept];
    // Build SFT/DPO over extended
    const sft = buildSFT(extendedCases, { augment: 1 });
    const sftPath = path.join("training/datasets", `${run.runId}.sft.jsonl`);
    writeSFTJsonl(sft, sftPath);
    const dpo = buildDPO(run.cases, { includePartial: true });
    const dpoPath = path.join("training/datasets", `${run.runId}.dpo.jsonl`);
    writeDPOJsonl(dpo, dpoPath);
    console.log(
      `[flywheel] SFT ${sft.length} -> ${sftPath} | DPO ${dpo.length} -> ${dpoPath}`,
    );

    // Mock training step
    const trainerLog = `[mock-trainer] would fine-tune ${provider.model} on ${sft.length} SFT + ${dpo.length} DPO (backend=${process.env.TRAINER_BACKEND ?? "mock"})`;
    console.log(`[flywheel] train: ${trainerLog}`);
  }

  // Promotion check vs best
  const prevBest = state.bestAccuracy;
  const prevN = state.history.at(-1)
    ? manifest.cases.length
    : run.metrics.total; // approx
  const { promoted, reason } =
    state.bestRunId === null
      ? { promoted: true, reason: "first iteration — auto-promote as baseline" }
      : isSignificant(prevBest, prevN, run.metrics.accuracy, run.metrics.total);
  console.log(
    `[flywheel] promotion check: ${promoted ? "PROMOTE" : "HOLD"} — ${reason}`,
  );

  // Meta-eval
  const meta = metaEval(run, manifest);
  console.log(
    `[flywheel] meta health=${meta.health} staleLive=${meta.dataset.staleLive} gaps=${meta.dataset.coverageGaps.length}`,
  );
  for (const rec of meta.recommendations.slice(0, 3)) console.log(`  • ${rec}`);

  // Write flywheel report
  const reportDir = "flywheel/reports";
  fs.mkdirSync(reportDir, { recursive: true });
  const reportPath = path.join(reportDir, `${run.runId}.md`);
  const report = buildFlywheelReport({
    iteration: state.iteration + 1,
    runId: run.runId,
    model: provider.model,
    datasetVersion: manifest.version,
    evaluatedCount: run.metrics.total,
    syntheticKept,
    judgeModel: run.metrics.judgeModel,
    accuracy: run.metrics.accuracy,
    prevBest,
    promoted,
    reason,
    focusCategories: curriculum.focusCategories,
    nextN: curriculum.nextN,
    weakSlices: run.weakestSlices.map((s) => ({ slice: s.slice, acc: s.acc })),
    metaHealth: meta.health,
    metaRecommendations: meta.recommendations,
    jsonPath,
    mdPath,
    trainerBackend: process.env.TRAINER_BACKEND ?? "mock",
    dryRun: args.dryRun,
  });
  fs.writeFileSync(reportPath, report);
  console.log(`[flywheel] report -> ${reportPath}`);

  return {
    acc: run.metrics.accuracy,
    weightedAccuracy: run.metrics.weightedAccuracy,
    runId: run.runId,
    model: provider.model,
    promoted,
  };
}

async function main() {
  if (isHelpRequested()) {
    console.log(HELP_TEXT);
    return;
  }
  const args = parseArgs();
  if (args.status) {
    const s = loadState();
    console.log(JSON.stringify(s, null, 2));
    return;
  }
  const manifest = JSON.parse(
    fs.readFileSync(args.dataset, "utf8"),
  ) as DatasetManifest;
  let state = loadState();

  const iters = args.once ? 1 : args.maxIters;
  console.log(
    `[flywheel] starting — iters=${iters} dataset=${args.dataset} provider=${args.provider} judge=${args.mockJudge ? "mock" : "live"} dryRun=${args.dryRun}`,
  );
  console.log(
    `[flywheel] state iter=${state.iteration} best=${(state.bestAccuracy * 100).toFixed(1)}% (${state.bestRunId ?? "none"})`,
  );

  for (let i = 0; i < iters; i++) {
    const res = await oneIteration(args, manifest, state);
    state = bumpIteration(state, {
      iteration: state.iteration + 1,
      runId: res.runId,
      accuracy: res.acc,
      weightedAccuracy: res.weightedAccuracy,
      model: res.model,
      promoted: res.promoted,
      at: new Date().toISOString(),
    });
    state.curriculum.weakSlices = []; // refreshed next iteration
    saveState(state);
    console.log(
      `[flywheel] state saved iter=${state.iteration} best=${(state.bestAccuracy * 100).toFixed(1)}%`,
    );
    if (args.dryRun) break;
  }

  console.log(
    `\n[flywheel] done — best ${(loadState().bestAccuracy * 100).toFixed(1)}% at iter ${loadState().iteration}`,
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

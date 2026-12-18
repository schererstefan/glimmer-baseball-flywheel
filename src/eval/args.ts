/**
 * Eval runner argument parsing and accuracy-gate helpers.
 * Pure functions (no process / fs side effects) so they are unit-testable
 * without importing `runner.ts` (which runs `main()` at import).
 */
import { getFlag } from "@/src/utils/args.ts";

export type EvalArgs = {
  mock: boolean;
  live: boolean;
  json: boolean;
  dataset: string;
  provider: string;
  model: string | undefined;
  only: string[] | null;
  limit: number | undefined;
  minAccuracy: number | undefined;
};

/** True when `--flag` or `--flag=value` appears in argv. */
export function hasFlag(argv: string[], flag: string): boolean {
  return argv.some((arg) => arg === flag || arg.startsWith(`${flag}=`));
}

/**
 * Parse and validate `--min-accuracy`.
 * Returns undefined when the flag is absent (gate disabled).
 * Throws a clear error when the flag is present but the value is missing
 * (no value, or followed by another flag) or invalid (not a finite number
 * in [0, 1] inclusive).
 */
export function parseMinAccuracy(argv: string[]): number | undefined {
  const flag = "--min-accuracy";
  if (!hasFlag(argv, flag)) return undefined;
  const raw = getFlag(argv, flag);
  if (raw === undefined || raw.trim() === "") {
    throw new Error(
      `--min-accuracy requires a value in [0, 1] (e.g. --min-accuracy 0.45)`,
    );
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(
      `Invalid --min-accuracy value: "${raw}" (must be a number in [0, 1])`,
    );
  }
  return value;
}

export function parseEvalArgs(argv: string[]): EvalArgs {
  const a = argv;
  return {
    mock:
      a.includes("--mock") ||
      (!a.includes("--live") && !a.includes("--judge-live")),
    live: a.includes("--live") || a.includes("--judge-live"),
    json: a.includes("--json"),
    dataset: getFlag(a, "--dataset") ?? "dataset/v1/baseball.json",
    provider: getFlag(a, "--provider") ?? "mock",
    model: getFlag(a, "--model"),
    only: getFlag(a, "--only")?.split(",") ?? null,
    limit: Number(getFlag(a, "--limit") ?? 0) || undefined,
    minAccuracy: parseMinAccuracy(a),
  };
}

/**
 * Accuracy gate: passes (true) when no floor is set, or accuracy is at or
 * above the floor. Fails (false) when accuracy is strictly below the floor.
 */
export function accuracyMeetsFloor(
  accuracy: number,
  minAccuracy: number | undefined,
): boolean {
  if (minAccuracy === undefined) return true;
  return accuracy >= minAccuracy;
}

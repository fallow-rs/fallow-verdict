import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import type { Answer } from "../src/engine/types.ts";
import {
  bestDirectThreshold,
  directFlag,
  FACT_BASELINES,
  flagMetrics,
  kindMetrics,
  rankingAuc,
  refactorRankings,
  type CaseAnswers,
} from "../src/eval/refactor.ts";
import { refactorCasesSchema } from "../src/eval/refactor-cases.ts";
import { isRefactorCandidate } from "../src/fallow/cleared-complexity.ts";
import { DEFAULT_REFACTOR_POLICY } from "../src/policy/refactor.ts";
import { tokensToUsd } from "../src/util/tokens.ts";

/**
 * Scores stored answers of `scripts/evaluate-refactor.ts` against the reviewer labels. It makes
 * no engine call. Usage:
 *
 *   node scripts/score-refactor.ts --split development [--direct-threshold 0.7] [--out <file>]
 *
 * Without `--direct-threshold`, the script selects the best threshold for the direct question on
 * the split. Use that only on the development set.
 */
const root = fileURLToPath(new URL("../", import.meta.url));
const { values } = parseArgs({
  options: {
    split: { type: "string", default: "development" },
    results: { type: "string" },
    "direct-threshold": { type: "string" },
    out: { type: "string" },
  },
});
const resultsDir = path.resolve(values.results ?? path.join(root, "eval/refactor/results"));

type ResultFile = {
  calls: number;
  cases: number;
  inputTokens: number;
  question_hash: string;
  model: string;
  observations: { id: string; call: number; answers: Record<string, Answer> | null }[];
};

const load = async (questions: string): Promise<{ file: ResultFile; answers: CaseAnswers }> => {
  const file = JSON.parse(
    await readFile(path.join(resultsDir, `${values.split}-${questions}.json`), "utf8"),
  ) as ResultFile;
  const answers = new Map<string, (Record<string, Answer> | null)[]>();
  for (const entry of file.observations) {
    const calls = answers.get(entry.id) ?? [];
    calls[entry.call] = entry.answers;
    answers.set(entry.id, calls);
  }
  return { file, answers };
};

const { cases: allCases } = refactorCasesSchema.parse(
  JSON.parse(await readFile(path.join(root, "eval/refactor/cases.json"), "utf8")),
);
const cleared = allCases.filter((entry) => entry.split === values.split && entry.cleared);
const cases = cleared.filter((entry) => isRefactorCandidate(entry.facts));
const kind = await load("kind");
const direct = await load("direct");
const pairs = Math.floor(Math.min(kind.file.calls, direct.file.calls) / 2);
const directThreshold =
  values["direct-threshold"] === undefined
    ? bestDirectThreshold(cases, direct.answers)
    : Number(values["direct-threshold"]);

const tokensPerCall = (file: ResultFile): number => file.inputTokens / file.observations.length;
const kindRuns = Array.from({ length: pairs }, (_, pair) =>
  kindMetrics(cases, kind.answers, DEFAULT_REFACTOR_POLICY, pair),
);
const directRuns = Array.from({ length: pairs }, (_, pair) =>
  flagMetrics(cases, directFlag(direct.answers, directThreshold, pair)),
);
const meanCalls = kindRuns.reduce((sum, run) => sum + (run.callsPerCase ?? 0), 0) / pairs;

const result = {
  schema_version: "fallow-verdict-refactor-score/v1",
  split: values.split,
  model: kind.file.model,
  cleared: cleared.length,
  candidates: cases.length,
  runs: pairs,
  policy: DEFAULT_REFACTOR_POLICY,
  question_hashes: { kind: kind.file.question_hash, direct: direct.file.question_hash },
  kind: kindRuns,
  baselines: {
    "one-of-two-facts": flagMetrics(cases, FACT_BASELINES["one-of-two-facts"]),
    "both-facts": flagMetrics(cases, FACT_BASELINES["both-facts"]),
    direct: { maxEasier: directThreshold, runs: directRuns },
  },
  /** The area under the ROC curve of each score for the label "rejected", over all calls. */
  ranking: Object.fromEntries(
    Object.entries(refactorRankings(kind.answers, direct.answers)).map(([name, score]) => [
      name,
      rankingAuc(cases, score),
    ]),
  ),
  cost: {
    kindTokensPerCall: Math.round(tokensPerCall(kind.file)),
    directTokensPerCall: Math.round(tokensPerCall(direct.file)),
    kindCallsPerCandidate: meanCalls,
    kindUsdPerCandidate: tokensToUsd(tokensPerCall(kind.file) * meanCalls),
    /** The direct question with two calls for each candidate. */
    directUsdPerCandidate: tokensToUsd(tokensPerCall(direct.file) * 2),
  },
};
if (values.out !== undefined)
  await writeFile(path.resolve(values.out), `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify(result, null, 2));

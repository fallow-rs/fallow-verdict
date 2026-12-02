import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { createJevEngine, DEFAULT_MODEL } from "../src/engine/jev.ts";
import type { Answer, Question } from "../src/engine/types.ts";
import { localRefactorCaseSchema, refactorCasesSchema } from "../src/eval/refactor-cases.ts";
import { isRefactorCandidate } from "../src/fallow/cleared-complexity.ts";
import { buildRefactorPacket } from "../src/packet/refactor.ts";
import {
  questionSetHash,
  REFACTOR_DIRECT_QUESTIONS,
  REFACTOR_QUESTIONS,
} from "../src/questions/refactor.ts";
import { formatUsd, tokensToUsd } from "../src/util/tokens.ts";

/**
 * Asks Jev about the refactor evaluation set and stores the answers. A result file holds answers
 * only, so `scripts/score-refactor.ts` can score a policy change with no new call. Usage:
 *
 *   node scripts/evaluate-refactor.ts --split development --questions kind --calls 6 \
 *     [--scope candidates|cleared] [--dry-run] [--max-cost-usd 0.5] [--out <file>]
 *
 * `--split holdout` needs `eval/refactor/frozen.json` with the hash of the question set, and it
 * refuses to replace a result: the holdout is reported one time.
 */
const root = fileURLToPath(new URL("../", import.meta.url));
const MAX_STATE_TOKENS = 28_000;
const CONCURRENCY = 6;
const QUESTION_SETS: Record<string, Record<string, Question>> = {
  kind: REFACTOR_QUESTIONS,
  direct: REFACTOR_DIRECT_QUESTIONS,
};

const { values } = parseArgs({
  options: {
    split: { type: "string", default: "development" },
    questions: { type: "string", default: "kind" },
    scope: { type: "string", default: "candidates" },
    calls: { type: "string", default: "2" },
    "max-cost-usd": { type: "string", default: "0.5" },
    "dry-run": { type: "boolean", default: false },
    local: { type: "string" },
    out: { type: "string" },
  },
});

const questions = QUESTION_SETS[values.questions];
if (questions === undefined) throw new Error(`Unknown question set ${values.questions}.`);
const calls = Number(values.calls);
const maxCostUsd = Number(values["max-cost-usd"]);
const localDir = path.resolve(values.local ?? path.join(root, "eval/refactor/local"));
const out = path.resolve(
  values.out ?? path.join(root, `eval/refactor/results/${values.split}-${values.questions}.json`),
);
const hash = questionSetHash(questions);

if (values.split === "holdout") {
  const frozenFile = path.join(root, "eval/refactor/frozen.json");
  if (!existsSync(frozenFile)) throw new Error("Freeze the questions and the policy first.");
  const frozen = JSON.parse(await readFile(frozenFile, "utf8")) as {
    question_hashes: Record<string, string>;
  };
  if (frozen.question_hashes[values.questions] !== hash)
    throw new Error(`The ${values.questions} questions differ from the frozen questions.`);
  if (existsSync(out) && !values["dry-run"])
    throw new Error(`${out} exists. The holdout is reported one time.`);
}

const { cases } = refactorCasesSchema.parse(
  JSON.parse(await readFile(path.join(root, "eval/refactor/cases.json"), "utf8")),
);
const selected = cases.filter(
  (entry) =>
    entry.split === values.split &&
    entry.cleared &&
    (values.scope === "cleared" || isRefactorCandidate(entry.facts)),
);

const jobs = await Promise.all(
  selected.map(async (entry) => {
    const local = localRefactorCaseSchema.parse(
      JSON.parse(await readFile(path.join(localDir, `${entry.id}.json`), "utf8")),
    );
    return { id: entry.id, built: buildRefactorPacket(entry.facts, local, MAX_STATE_TOKENS) };
  }),
);

const questionTokens = Math.ceil(JSON.stringify(questions).length / 3);
const estimatedTokens =
  jobs.reduce((sum, job) => sum + job.built.stateTokens + questionTokens, 0) * calls;
console.log(
  `${jobs.length} cases, ${calls} calls each, ${values.questions} questions: about ${estimatedTokens} input tokens, ${formatUsd(tokensToUsd(estimatedTokens))}.`,
);
if (values["dry-run"]) process.exit(0);
if (tokensToUsd(estimatedTokens) > maxCostUsd)
  throw new Error(`The estimate is over --max-cost-usd ${maxCostUsd}.`);

const apiKey = process.env["TYPESAFE_API_KEY"];
if (apiKey === undefined || apiKey === "") throw new Error("Set TYPESAFE_API_KEY.");
const engine = createJevEngine({ apiKey, timeoutMs: 60_000 });

type Observation = {
  id: string;
  call: number;
  truncated: boolean;
  inputTokens: number;
  answers: Record<string, Answer> | null;
  error: string | null;
};

const queue = jobs.flatMap((job) => Array.from({ length: calls }, (_, call) => ({ job, call })));
const observations: Observation[] = [];
const worker = async (): Promise<void> => {
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const { job, call } = next;
    const base = { id: job.id, call, truncated: job.built.truncated };
    if (job.built.truncated) {
      observations.push({ ...base, inputTokens: 0, answers: null, error: null });
      continue;
    }
    const response = await engine.evaluate({ state: job.built.packet, questions });
    observations.push(
      response.ok
        ? {
            ...base,
            inputTokens: response.data.inputTokens,
            answers: response.data.answers,
            error: null,
          }
        : { ...base, inputTokens: 0, answers: null, error: response.error.code },
    );
  }
};
await Promise.all(Array.from({ length: CONCURRENCY }, worker));
observations.sort((a, b) => a.id.localeCompare(b.id) || a.call - b.call);

const inputTokens = observations.reduce((sum, entry) => sum + entry.inputTokens, 0);
const result = {
  schema_version: "fallow-verdict-refactor-eval/v1",
  startedAt: new Date().toISOString(),
  split: values.split,
  scope: values.scope,
  questions: values.questions,
  question_hash: hash,
  model: DEFAULT_MODEL,
  calls,
  cases: jobs.length,
  inputTokens,
  costUsd: tokensToUsd(inputTokens),
  errors: observations.filter((entry) => entry.error !== null).length,
  observations,
};
await mkdir(path.dirname(out), { recursive: true });
await writeFile(out, `${JSON.stringify(result, null, 2)}\n`);
console.log(
  `Wrote ${path.relative(root, out)}: ${observations.length} calls, ${result.errors} errors, ${inputTokens} input tokens, ${formatUsd(result.costUsd)}.`,
);

import type { Answer } from "../engine/types.ts";
import { confirmDecision } from "../policy/confirm.ts";
import { noulOf } from "../policy/answers.ts";
import {
  decideRefactor,
  resolutionOf,
  type RefactorPolicy,
  type RefactorResolution,
} from "../policy/refactor.ts";
import { isRejected, type RefactorCase } from "./refactor-cases.ts";

/** The answers of the calls for one case, in call order. A failed call is null. */
export type CaseAnswers = ReadonlyMap<string, readonly (Record<string, Answer> | null)[]>;

export type FlagMetrics = {
  cases: number;
  rejected: number;
  flagged: number;
  truePositives: number;
  /** Of the flagged cases, the share that all reviewers rejected. Null when nothing is flagged. */
  precision: number | null;
  /** Of the cases that all reviewers rejected, the share that is flagged. */
  recall: number | null;
};

const share = (part: number, whole: number): number | null => (whole === 0 ? null : part / whole);

/** Scores a yes/no flag for `relocated` against the label "all reviewers gave 3 or less". */
export const flagMetrics = (
  cases: readonly RefactorCase[],
  flagged: (entry: RefactorCase) => boolean,
): FlagMetrics => {
  const hits = cases.filter(flagged);
  const rejected = cases.filter(isRejected);
  const truePositives = hits.filter(isRejected).length;
  return {
    cases: cases.length,
    rejected: rejected.length,
    flagged: hits.length,
    truePositives,
    precision: share(truePositives, hits.length),
    recall: share(truePositives, rejected.length),
  };
};

/** The two deterministic baselines. They read only the facts of Fallow. */
export const FACT_BASELINES = {
  /** Every candidate: the inlined total did not fall, or a new helper is coupled. */
  "one-of-two-facts": (entry: RefactorCase): boolean =>
    entry.facts.flat_total || entry.facts.coupled_helper,
  /** R2 of the research report: both facts hold. */
  "both-facts": (entry: RefactorCase): boolean =>
    entry.facts.flat_total && entry.facts.coupled_helper,
} as const;

/** Both verdicts of the kind need a second call that agrees. */
const CONFIRMED = new Set(["survivor", "dismissed"] as const);

/** The verdict of the kind for one case from two calls: a call that disagrees sends it to a person. */
export const kindResolution = (
  first: Record<string, Answer> | null,
  second: Record<string, Answer> | null,
  policy: RefactorPolicy,
): RefactorResolution => {
  const evidence = { truncated: false };
  const one = decideRefactor(first ?? {}, evidence, policy);
  const two = second === null ? null : decideRefactor(second, evidence, policy);
  return resolutionOf(confirmDecision(one, two, CONFIRMED));
};

export type KindMetrics = FlagMetrics & {
  reduced: number;
  /** Cases that all reviewers rejected and that the kind calls `reduced`. */
  rejectedAsReduced: string[];
  /** Share of the cases that go to a person. */
  reviewShare: number | null;
  /** Share of the cases where each call alone gives the same verdict. */
  callAgreement: number | null;
  /** Calls for each case: the first call, and a second call for a verdict that needs one. */
  callsPerCase: number | null;
};

/** Scores the kind on one pair of calls (`pair` 0 uses calls 0 and 1). */
export const kindMetrics = (
  cases: readonly RefactorCase[],
  answers: CaseAnswers,
  policy: RefactorPolicy,
  pair: number,
): KindMetrics => {
  const evidence = { truncated: false };
  const rows = cases.map((entry) => {
    const calls = answers.get(entry.id) ?? [];
    const first = calls[pair * 2] ?? null;
    const second = calls[pair * 2 + 1] ?? null;
    const single = [first, second].map((call) =>
      resolutionOf(decideRefactor(call ?? {}, evidence, policy)),
    );
    return { entry, single, resolution: kindResolution(first, second, policy) };
  });
  const of = (value: RefactorResolution): RefactorCase[] =>
    rows.filter((row) => row.resolution === value).map((row) => row.entry);
  const relocated = new Set(of("relocated").map((entry) => entry.id));
  const needsSecondCall = rows.filter((row) => row.single[0] !== "needs-human-review").length;
  return {
    ...flagMetrics(cases, (entry) => relocated.has(entry.id)),
    reduced: of("reduced").length,
    rejectedAsReduced: of("reduced")
      .filter(isRejected)
      .map((entry) => entry.id),
    reviewShare: share(of("needs-human-review").length, cases.length),
    callAgreement: share(rows.filter((row) => row.single[0] === row.single[1]).length, rows.length),
    callsPerCase: share(rows.length + needsSecondCall, rows.length),
  };
};

/**
 * The direct-question baseline under the same two-call rule: a case is flagged when both calls
 * give P(easier to understand) at or below `maxEasier`.
 */
export const directFlag =
  (answers: CaseAnswers, maxEasier: number, pair: number) =>
  (entry: RefactorCase): boolean => {
    const calls = answers.get(entry.id) ?? [];
    return [calls[pair * 2], calls[pair * 2 + 1]].every((call) => {
      const easier = noulOf(call ?? {}, "easier_to_understand");
      return easier !== null && easier <= maxEasier;
    });
  };

const f1 = (metrics: FlagMetrics): number => {
  const { precision, recall } = metrics;
  return precision === null || recall === null || precision + recall === 0
    ? 0
    : (2 * precision * recall) / (precision + recall);
};

/**
 * The threshold of the direct question with the highest F1 on these cases. The baseline gets the
 * best threshold that the development set allows, so the comparison does not favor the kind.
 */
export const bestDirectThreshold = (
  cases: readonly RefactorCase[],
  answers: CaseAnswers,
): number => {
  const values = cases.flatMap((entry) => {
    const easier = noulOf(answers.get(entry.id)?.[0] ?? {}, "easier_to_understand");
    return easier === null ? [] : [easier];
  });
  const candidates = [...new Set(values.map((value) => Math.ceil(value * 100) / 100))].toSorted(
    (a, b) => a - b,
  );
  let best = { threshold: 0, score: -1 };
  for (const threshold of candidates) {
    const score = f1(flagMetrics(cases, directFlag(answers, threshold, 0)));
    if (score > best.score) best = { threshold, score };
  }
  return best.threshold;
};

/** The mean of one noul answer over the calls that gave it. Null when no call gave it. */
const meanAnswer = (answers: CaseAnswers, id: string, question: string): number | null => {
  const values = (answers.get(id) ?? []).flatMap((call) => {
    const value = noulOf(call ?? {}, question);
    return value === null ? [] : [value];
  });
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
};

type Score = (entry: RefactorCase) => number | null;

const inverse = (value: number | null): number | null => (value === null ? null : 1 - value);

/**
 * The scores that `docs/refactor.md` reports as rankings. A higher score means "more likely
 * rejected". They describe a result. No threshold comes from them.
 */
export const refactorRankings = (kind: CaseAnswers, direct: CaseAnswers): Record<string, Score> => {
  const coupling: Score = (entry) => {
    const writes = meanAnswer(kind, entry.id, "helper_writes_caller_state");
    const decodes = meanAnswer(kind, entry.id, "caller_decodes_return");
    return writes === null || decodes === null ? null : Math.max(writes, decodes);
  };
  return {
    helper_writes_caller_state: (entry) => meanAnswer(kind, entry.id, "helper_writes_caller_state"),
    caller_decodes_return: (entry) => meanAnswer(kind, entry.id, "caller_decodes_return"),
    coupling_and_own_task: (entry) => {
      const coupled = coupling(entry);
      const fragment = inverse(meanAnswer(kind, entry.id, "helper_own_task"));
      return coupled === null || fragment === null ? null : (coupled + fragment) / 2;
    },
    direct: (entry) => inverse(meanAnswer(direct, entry.id, "easier_to_understand")),
  };
};

/**
 * The area under the ROC curve of a score for the label "rejected": the share of the pairs of one
 * rejected case and one other case where the rejected case has the higher score. A tie counts as
 * a half. A case without a score is left out. Null when one of the two groups is empty.
 */
export const rankingAuc = (cases: readonly RefactorCase[], score: Score): number | null => {
  const scored = cases.flatMap((entry) => {
    const value = score(entry);
    return value === null ? [] : [{ value, rejected: isRejected(entry) }];
  });
  const rejected = scored.filter((row) => row.rejected);
  const others = scored.filter((row) => !row.rejected);
  let wins = 0;
  for (const high of rejected)
    for (const low of others)
      wins += high.value > low.value ? 1 : high.value === low.value ? 0.5 : 0;
  return share(wins, rejected.length * others.length);
};

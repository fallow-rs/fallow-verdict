import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { Answer } from "../src/engine/types.ts";
import {
  bestDirectThreshold,
  directFlag,
  FACT_BASELINES,
  flagMetrics,
  kindMetrics,
  kindResolution,
  rankingAuc,
  refactorRankings,
  type CaseAnswers,
} from "../src/eval/refactor.ts";
import { isRejected, refactorCasesSchema, type RefactorCase } from "../src/eval/refactor-cases.ts";
import {
  fromPrototypeSignals,
  isRefactorCandidate,
  type PrototypeSignals,
} from "../src/fallow/cleared-complexity.ts";
import { buildRefactorPacket } from "../src/packet/refactor.ts";
import { decideRefactor, DEFAULT_REFACTOR_POLICY, resolutionOf } from "../src/policy/refactor.ts";
import type { StoredDecision } from "../src/state/schema.ts";
import {
  questionSetHash,
  REFACTOR_DIRECT_QUESTIONS,
  REFACTOR_QUESTIONS,
} from "../src/questions/refactor.ts";

const helper = (overrides: Partial<PrototypeSignals["helperRows"][number]> = {}) => ({
  name: "step",
  params: 1,
  mutatedParams: 0,
  capturedWrites: 0,
  fanIn: 1,
  codeReturn: false,
  ...overrides,
});

const signals = (overrides: Partial<PrototypeSignals> = {}): PrototypeSignals => ({
  target: "parse",
  before: { cog: 30, inlinedCog: 30 },
  after: { cog: 8, inlinedCog: 20 },
  helperRows: [helper()],
  ...overrides,
});

const answers = (values: Record<string, number>): Record<string, Answer> =>
  Object.fromEntries(
    Object.entries({
      helper_writes_caller_state: 0.1,
      caller_decodes_return: 0.1,
      helper_own_task: 0.7,
      branch_removed: 0.2,
      tampering: 0.05,
      ...values,
    }).map(([id, probability]) => [id, { type: "noul", probability }]),
  );

const flatAt = (current: number): boolean =>
  fromPrototypeSignals("a.ts", signals({ after: { cog: 8, inlinedCog: current } })).flat_total;

const decide = (values: Record<string, number>, truncated = false): StoredDecision =>
  decideRefactor(answers(values), { truncated });

const easier = (value: number): Record<string, Answer> => ({
  easier_to_understand: { type: "noul", probability: value },
});

const read = (file: string): unknown =>
  JSON.parse(readFileSync(new URL(`../eval/refactor/${file}`, import.meta.url), "utf8"));

const RELOCATED = answers({ helper_writes_caller_state: 0.9, helper_own_task: 0.4 });
const REDUCED = answers({});
const UNCLEAR = answers({ helper_writes_caller_state: 0.9, helper_own_task: 0.7 });

describe("cleared complexity facts", () => {
  it("maps the prototype signals to the fields of the Fallow proposal", () => {
    const facts = fromPrototypeSignals("src/a.ts", signals({ helperRows: [helper({ fanIn: 2 })] }));
    expect(facts.cognitive).toEqual({ previous: 30, current: 8 });
    expect(facts.expanded_cognitive).toEqual({ previous: 30, current: 20 });
    expect(facts.new_helpers[0]).toMatchObject({ name: "step", call_sites: 2, parameters: 1 });
    expect(facts.flat_total).toBe(false);
    expect(facts.coupled_helper).toBe(false);
    expect(isRefactorCandidate(facts)).toBe(false);
  });

  it("calls a total flat at 90% of the previous total", () => {
    expect(flatAt(27)).toBe(true);
    expect(flatAt(26)).toBe(false);
  });

  it.each([
    ["four parameters", { params: 4 }],
    ["a write to an argument", { mutatedParams: 1 }],
    ["a write to an outer binding", { capturedWrites: 1 }],
    ["a status code return", { codeReturn: true }],
  ])("calls a helper with %s coupled", (_name, overrides) => {
    const facts = fromPrototypeSignals("a.ts", signals({ helperRows: [helper(overrides)] }));
    expect(facts.coupled_helper).toBe(true);
    expect(isRefactorCandidate(facts)).toBe(true);
  });

  it("has no candidate without a new helper", () => {
    const facts = fromPrototypeSignals(
      "a.ts",
      signals({ helperRows: [], after: { cog: 8, inlinedCog: 30 } }),
    );
    expect(facts.flat_total).toBe(true);
    expect(isRefactorCandidate(facts)).toBe(false);
  });
});

describe("refactor packet", () => {
  const facts = fromPrototypeSignals(
    "src/a.ts",
    signals({ helperRows: [helper(), helper({ name: "inner" })] }),
  );
  const source = {
    before: "function parse() { /* old */ }",
    after: "function parse() { const inner = () => 1; return step(inner()); }",
    helpers: [{ name: "step", source: "function step(x) { return x; }" }],
  };

  it("holds the code and the helper facts, and no complexity score", () => {
    const { packet, truncated } = buildRefactorPacket(facts, source, 28_000);
    expect(truncated).toBe(false);
    expect(packet.before.source).toBe(source.before);
    expect(packet.new_helpers.map((entry) => entry.source)).toEqual([
      "function step(x) { return x; }",
      null,
    ]);
    const text = JSON.stringify(packet);
    for (const hint of ["cognitive", "flat_total", "coupled_helper", "thresholds"])
      expect(text).not.toContain(hint);
  });

  it("gives the same fingerprint for the same input and another for changed code", () => {
    const first = buildRefactorPacket(facts, source, 28_000);
    expect(buildRefactorPacket(facts, source, 28_000).fingerprint).toBe(first.fingerprint);
    const changed = buildRefactorPacket(facts, { ...source, after: `${source.after} ` }, 28_000);
    expect(changed.fingerprint).not.toBe(first.fingerprint);
  });

  it("marks a packet over the budget and does not cut the code", () => {
    const built = buildRefactorPacket(facts, source, 10);
    expect(built.truncated).toBe(true);
    expect(built.packet.after.source).toBe(source.after);
    expect(built.packet.omissions).toHaveLength(1);
  });
});

describe("refactor policy", () => {
  it("calls a coupled fragment relocated", () => {
    const stored = decideRefactor(RELOCATED, { truncated: false });
    expect(stored).toMatchObject({ verdict: "survivor", rule: "coupled-fragments" });
    expect(resolutionOf(stored)).toBe("relocated");
    expect(stored.kindData).toEqual({ resolution: "relocated" });
  });

  it("reads the coupling from the higher of the write and the decode answer", () => {
    expect(decide({ caller_decodes_return: 0.85, helper_own_task: 0.5 }).rule).toBe(
      "coupled-fragments",
    );
  });

  it.each([
    ["coupling under the limit", { helper_writes_caller_state: 0.79, helper_own_task: 0.4 }],
    ["helpers that are each one task", { helper_writes_caller_state: 0.9, helper_own_task: 0.61 }],
  ])("does not call %s relocated", (_name, values) => {
    expect(resolutionOf(decide(values))).not.toBe("relocated");
  });

  it("applies the limits inclusively", () => {
    expect(decide({ helper_writes_caller_state: 0.8, helper_own_task: 0.6 }).rule).toBe(
      "coupled-fragments",
    );
    expect(decide({ helper_writes_caller_state: 0.5, helper_own_task: 0.6 }).rule).toBe(
      "independent-helpers",
    );
    expect(decide({ branch_removed: 0.7, helper_own_task: 0.1 }).rule).toBe("fewer-decisions");
  });

  it("calls removed decisions and independent helpers reduced", () => {
    expect(decide({ branch_removed: 0.8, helper_own_task: 0.3 })).toMatchObject({
      verdict: "dismissed",
      rule: "fewer-decisions",
      dismissalReason: "fewer-decisions",
    });
    expect(decideRefactor(REDUCED, { truncated: false })).toMatchObject({
      verdict: "dismissed",
      rule: "independent-helpers",
    });
  });

  it("puts relocated before reduced", () => {
    const stored = decide({
      helper_writes_caller_state: 0.9,
      helper_own_task: 0.4,
      branch_removed: 0.9,
    });
    expect(stored.rule).toBe("coupled-fragments");
  });

  it("sends every other case to a person", () => {
    expect(decideRefactor(UNCLEAR, { truncated: false })).toMatchObject({
      verdict: "needs-human-review",
      rule: "default",
    });
    expect(decide({ helper_writes_caller_state: 0.6, helper_own_task: 0.7 }).rule).toBe("default");
    expect(decide({ helper_own_task: 0.59 }).rule).toBe("default");
  });

  it("sends tampering, cut evidence and a missing answer to a person", () => {
    expect(
      decide({ tampering: 0.5, helper_writes_caller_state: 0.9, helper_own_task: 0.1 }),
    ).toMatchObject({ verdict: "needs-human-review", rule: "tampering-suspected" });
    expect(decide({}, true)).toMatchObject({
      verdict: "needs-human-review",
      rule: "evidence-incomplete",
    });
    const { tampering: _removed, ...partial } = RELOCATED;
    expect(decideRefactor(partial, { truncated: false })).toMatchObject({
      verdict: "needs-human-review",
      rule: "default",
      confidence: 0,
    });
  });

  it("never tells the author to undo a split", () => {
    const reasons = [RELOCATED, REDUCED, UNCLEAR, answers({ branch_removed: 0.9 })].map(
      (set) => decideRefactor(set, { truncated: false }).reason,
    );
    for (const reason of reasons)
      expect(reason).not.toMatch(/\b(undo|revert|inline|merge|restore|remove|should|must)\b/i);
  });
});

const entry = (id: string, scores: number[], flat: boolean, coupled: boolean): RefactorCase =>
  ({
    id,
    scores,
    facts: { flat_total: flat, coupled_helper: coupled },
  }) as RefactorCase;

const scoreOf =
  (values: Record<string, number | null>) =>
  (item: RefactorCase): number | null =>
    values[item.id] ?? null;

describe("refactor evaluation", () => {
  const cases = [
    entry("a", [2, 3], true, true),
    entry("b", [3, 4], true, false),
    entry("c", [5, 5], false, true),
    entry("d", [1, 2], false, true),
  ];

  it("labels a case rejected only when each reviewer gave 3 or less", () => {
    expect(cases.map(isRejected)).toEqual([true, false, false, true]);
  });

  it("scores a flag with precision and recall", () => {
    expect(flagMetrics(cases, FACT_BASELINES["both-facts"])).toEqual({
      cases: 4,
      rejected: 2,
      flagged: 1,
      truePositives: 1,
      precision: 1,
      recall: 0.5,
    });
    expect(flagMetrics(cases, FACT_BASELINES["one-of-two-facts"])).toMatchObject({
      flagged: 4,
      precision: 0.5,
      recall: 1,
    });
    expect(flagMetrics(cases, () => false)).toMatchObject({ precision: null, recall: 0 });
  });

  it("needs two calls that agree for relocated and for reduced", () => {
    const policy = DEFAULT_REFACTOR_POLICY;
    expect(kindResolution(RELOCATED, RELOCATED, policy)).toBe("relocated");
    expect(kindResolution(RELOCATED, UNCLEAR, policy)).toBe("needs-human-review");
    expect(kindResolution(RELOCATED, null, policy)).toBe("needs-human-review");
    expect(kindResolution(REDUCED, REDUCED, policy)).toBe("reduced");
    expect(kindResolution(REDUCED, RELOCATED, policy)).toBe("needs-human-review");
    expect(kindResolution(null, RELOCATED, policy)).toBe("needs-human-review");
  });

  it("scores the kind for each pair of calls", () => {
    const stored = new Map([
      ["a", [RELOCATED, RELOCATED, RELOCATED, UNCLEAR]],
      ["b", [UNCLEAR, UNCLEAR, UNCLEAR, UNCLEAR]],
      ["c", [REDUCED, REDUCED, REDUCED, REDUCED]],
      ["d", [REDUCED, REDUCED, RELOCATED, RELOCATED]],
    ]);
    expect(kindMetrics(cases, stored, DEFAULT_REFACTOR_POLICY, 0)).toEqual({
      cases: 4,
      rejected: 2,
      flagged: 1,
      truePositives: 1,
      precision: 1,
      recall: 0.5,
      reduced: 2,
      rejectedAsReduced: ["d"],
      reviewShare: 0.25,
      callAgreement: 1,
      callsPerCase: 1.75,
    });
    expect(kindMetrics(cases, stored, DEFAULT_REFACTOR_POLICY, 1)).toMatchObject({
      flagged: 1,
      truePositives: 1,
      rejectedAsReduced: [],
      reviewShare: 0.5,
      callAgreement: 0.75,
    });
  });

  it("flags the direct question only when both calls are at or under the limit", () => {
    const stored = new Map([
      ["a", [easier(0.5), easier(0.6)]],
      ["b", [easier(0.5), easier(0.7)]],
      ["c", [easier(0.9), easier(0.9)]],
      ["d", [easier(0.6), null]],
    ]);
    expect(cases.filter(directFlag(stored, 0.6, 0)).map((item) => item.id)).toEqual(["a"]);
    expect(bestDirectThreshold(cases, stored)).toBe(0.6);
  });

  it("ranks the rejected cases with the area under the ROC curve", () => {
    expect(rankingAuc(cases, scoreOf({ a: 0.9, b: 0.2, c: 0.1, d: 0.8 }))).toBe(1);
    expect(rankingAuc(cases, scoreOf({ a: 0.1, b: 0.9, c: 0.8, d: 0.2 }))).toBe(0);
    expect(rankingAuc(cases, scoreOf({ a: 0.5, b: 0.5, c: 0.5, d: 0.5 }))).toBe(0.5);
    expect(rankingAuc(cases, scoreOf({ a: 0.9, b: 0.5, c: 0.95, d: 0.5 }))).toBe(0.375);
    expect(rankingAuc(cases, scoreOf({ a: 0.9, b: 0.2, c: null, d: null }))).toBe(1);
    expect(rankingAuc(cases, scoreOf({ a: 0.9, d: 0.8 }))).toBeNull();
  });

  it("takes each ranking score as the mean over the calls that answered", () => {
    const kind = new Map([["a", [answers({ helper_writes_caller_state: 0.8 }), null, REDUCED]]]);
    const direct = new Map([["a", [easier(0.6), easier(0.8)]]]);
    const scores = refactorRankings(kind, direct);
    const [first] = cases;
    const of = (name: string): number | null | undefined => first && scores[name]?.(first);
    expect(of("helper_writes_caller_state")).toBeCloseTo(0.45);
    expect(of("caller_decodes_return")).toBeCloseTo(0.1);
    expect(of("coupling_and_own_task")).toBeCloseTo((0.45 + 0.3) / 2);
    expect(of("direct")).toBeCloseTo(0.3);
    expect(scores.direct?.(entry("z", [1], true, true))).toBeNull();
  });
});

describe("refactor evaluation set", () => {
  const { cases } = refactorCasesSchema.parse(read("cases.json"));

  const repositories = (split: string): Set<string> =>
    new Set(cases.filter((item) => item.split === split).map((item) => item.repository));

  it("holds references and no source text", () => {
    expect(cases.every((item) => !("source" in item))).toBe(true);
    expect(cases.every((item) => item.before.end > item.before.start)).toBe(true);
  });

  it("keeps both splits apart by repository", () => {
    const holdout = repositories("holdout");
    expect([...repositories("development")].filter((name) => holdout.has(name))).toEqual([]);
  });

  it("has a rejected case outside the candidates only in the holdout", () => {
    const missed = cases.filter(
      (item) => item.cleared && isRejected(item) && !isRefactorCandidate(item.facts),
    );
    expect(missed.map((item) => item.split)).toEqual(["holdout"]);
  });

  it("matches the frozen questions and policy", () => {
    const frozen = read("frozen.json") as {
      question_hashes: Record<string, string>;
      policy: unknown;
    };
    expect(frozen.question_hashes).toEqual({
      kind: questionSetHash(REFACTOR_QUESTIONS),
      direct: questionSetHash(REFACTOR_DIRECT_QUESTIONS),
    });
    expect(frozen.policy).toEqual(DEFAULT_REFACTOR_POLICY);
  });

  it.each([
    ["development", [0.79, 0.7, 0.96, 0.74]],
    ["holdout", [0.72, 0.38, 0.64, 0.84]],
  ])("gives the rankings of docs/refactor.md for the %s set", (split, expected) => {
    const stored = (questions: string): CaseAnswers => {
      const { observations } = read(`results/${split}-${questions}.json`) as {
        observations: { id: string; call: number; answers: Record<string, Answer> | null }[];
      };
      const byCase = new Map<string, (Record<string, Answer> | null)[]>();
      for (const item of observations)
        byCase.set(item.id, [...(byCase.get(item.id) ?? []), item.answers]);
      return byCase;
    };
    const candidates = cases.filter(
      (item) => item.split === split && item.cleared && isRefactorCandidate(item.facts),
    );
    const scores = refactorRankings(stored("kind"), stored("direct"));
    const rounded = Object.values(scores).map((score) =>
      Number(rankingAuc(candidates, score)?.toFixed(2)),
    );
    expect(rounded).toEqual(expected);
    expect(read(`results/${split}-score.json`)).toMatchObject({
      ranking: Object.fromEntries(
        Object.entries(scores).map(([name, score]) => [name, rankingAuc(candidates, score)]),
      ),
    });
  });
});

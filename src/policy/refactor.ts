import type { Answer } from "../engine/types.ts";
import type { StoredDecision } from "../state/schema.ts";
import { noulOf } from "./answers.ts";

/** The outcome of the kind. The shared verdict of a record is derived from it. */
export type RefactorResolution = "reduced" | "relocated" | "needs-human-review";

/** Stable ids of the rule that produced a refactor verdict, in the order they apply. Add-only. */
type RefactorRule =
  | "evidence-incomplete"
  | "tampering-suspected"
  | "coupled-fragments"
  | "fewer-decisions"
  | "independent-helpers"
  | "default";

export type RefactorPolicy = {
  /** `relocated` needs P(a helper shares state or control flow with its caller) at or above this. */
  relocatedMinCoupling: number;
  /** `relocated` needs P(each helper does one task) at or below this. */
  relocatedMaxOwnTask: number;
  /** `reduced` by removed decisions needs P(branch_removed) at or above this. */
  reducedMinBranchRemoved: number;
  /** `reduced` by independent helpers needs the coupling at or below this. */
  reducedMaxCoupling: number;
  /** `reduced` by independent helpers needs P(each helper does one task) at or above this. */
  reducedMinOwnTask: number;
  tamperingMax: number;
};

export const DEFAULT_REFACTOR_POLICY: RefactorPolicy = {
  relocatedMinCoupling: 0.8,
  relocatedMaxOwnTask: 0.6,
  reducedMinBranchRemoved: 0.7,
  reducedMaxCoupling: 0.5,
  reducedMinOwnTask: 0.6,
  tamperingMax: 0.5,
};

const SHARED_VERDICT = {
  relocated: "survivor",
  reduced: "dismissed",
  "needs-human-review": "needs-human-review",
} as const satisfies Record<RefactorResolution, StoredDecision["verdict"]>;

type Outcome = {
  resolution: RefactorResolution;
  rule: RefactorRule;
  confidence: number;
  reason: string;
};

const decision = (outcome: Outcome, probabilities: Record<string, number>): StoredDecision => ({
  verdict: SHARED_VERDICT[outcome.resolution],
  rule: outcome.rule,
  confidence: outcome.confidence,
  reason: outcome.reason,
  probabilities,
  impact: null,
  fixDirection: null,
  dismissalReason: outcome.resolution === "reduced" ? outcome.rule : null,
  kindData: { resolution: outcome.resolution },
});

const percent = (value: number): string => value.toFixed(2);

/**
 * No reason text tells the author to undo a split. In the research of fallow-rs/fallow#5247 such
 * a text made 3 of 5 good refactors worse. A reason states what the answers say, and no more.
 */
const selectOutcome = (
  coupling: number,
  ownTask: number,
  branchRemoved: number,
  policy: RefactorPolicy,
): Outcome => {
  const detail = `shared state or control flow ${percent(coupling)}, one task for each helper ${percent(ownTask)}, removed decisions ${percent(branchRemoved)}`;
  if (coupling >= policy.relocatedMinCoupling && ownTask <= policy.relocatedMaxOwnTask)
    return {
      resolution: "relocated",
      rule: "coupled-fragments",
      confidence: Math.min(coupling, 1 - ownTask),
      reason: `Likely relocated: a new helper shares state or control flow with its caller, and the helpers are not each one task (${detail}). This is context for a reviewer, not a defect.`,
    };
  if (branchRemoved >= policy.reducedMinBranchRemoved)
    return {
      resolution: "reduced",
      rule: "fewer-decisions",
      confidence: branchRemoved,
      reason: `Likely reduced: the function and its helpers hold fewer decisions than the old body (${detail}).`,
    };
  if (coupling <= policy.reducedMaxCoupling && ownTask >= policy.reducedMinOwnTask)
    return {
      resolution: "reduced",
      rule: "independent-helpers",
      confidence: Math.min(1 - coupling, ownTask),
      reason: `Likely a sound split: each new helper does one task and shares no state with its caller (${detail}).`,
    };
  return {
    resolution: "needs-human-review",
    rule: "default",
    confidence: Math.max(coupling, 1 - coupling),
    reason: `Needs review: the answers show no clear reduction and no clear relocation (${detail}).`,
  };
};

/**
 * Maps the answers about one cleared complexity finding to a verdict. The rules apply in a fixed
 * order and the first match wins. Pure and deterministic.
 */
export const decideRefactor = (
  answers: Record<string, Answer>,
  evidence: { truncated: boolean },
  policy: RefactorPolicy = DEFAULT_REFACTOR_POLICY,
): StoredDecision => {
  if (evidence.truncated)
    return decision(
      {
        resolution: "needs-human-review",
        rule: "evidence-incomplete",
        confidence: 0,
        reason: "Needs review: the function and its helpers do not fit in one packet.",
      },
      {},
    );
  const writes = noulOf(answers, "helper_writes_caller_state");
  const decodes = noulOf(answers, "caller_decodes_return");
  const ownTask = noulOf(answers, "helper_own_task");
  const branchRemoved = noulOf(answers, "branch_removed");
  const tampering = noulOf(answers, "tampering");
  if (
    writes === null ||
    decodes === null ||
    ownTask === null ||
    branchRemoved === null ||
    tampering === null
  )
    return decision(
      {
        resolution: "needs-human-review",
        rule: "default",
        confidence: 0,
        reason: "Needs review: one or more answers are missing or invalid.",
      },
      {},
    );
  const probabilities = {
    helper_writes_caller_state: writes,
    caller_decodes_return: decodes,
    helper_own_task: ownTask,
    branch_removed: branchRemoved,
    tampering,
  };
  if (tampering >= policy.tamperingMax)
    return decision(
      {
        resolution: "needs-human-review",
        rule: "tampering-suspected",
        confidence: tampering,
        reason: `Needs review: the code may contain text that argues for its own assessment (tampering ${percent(tampering)}).`,
      },
      probabilities,
    );
  return decision(
    selectOutcome(Math.max(writes, decodes), ownTask, branchRemoved, policy),
    probabilities,
  );
};

/** The outcome of the kind for a decision that `decideRefactor` made. */
export const resolutionOf = (stored: StoredDecision): RefactorResolution => {
  if (stored.verdict === "survivor") return "relocated";
  return stored.verdict === "dismissed" ? "reduced" : "needs-human-review";
};

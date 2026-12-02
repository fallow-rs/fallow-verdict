# Refactor verdicts

Status: evaluated on 2026-12-02. Decision: not shipped. There is no `--kind refactor`.

This page records the question set, the policy and the evaluation of
[issue 72](https://github.com/fallow-rs/fallow-verdict/issues/72). The code of the evaluation
stays in the repository, so a later attempt can start from it.

## Goal

A split into helpers always lowers the complexity score of a function. The question is: did the
complexity go down, or did it only move into the helpers?

Fallow can compute two facts about a cleared complexity finding
([fallow issue 5731](https://github.com/fallow-rs/fallow/issues/5731)):

- `flat_total`: the cognitive total with single-use helpers read inline did not fall by more than
  10%.
- `coupled_helper`: a new helper has 4 or more parameters, writes to an argument or an outer
  binding, or returns a status code.

The facts find most refactors that reviewers reject. They are also true for many good refactors.
The refactor kind had to make the judgment that the facts cannot make.

## Design

### Candidates

A candidate is a cleared complexity finding with one or more new helpers, where `flat_total` or
`coupled_helper` is true.

`src/fallow/cleared-complexity.ts` holds the schema of the facts, in the shape of the Fallow
proposal. Fallow does not give these fields yet. `fromPrototypeSignals` maps the output of the
research prototype to the schema. That function is the one place that changes when
`fallow audit` gives `cleared_complexity`.

### Packet

`src/packet/refactor.ts` builds the packet:

- the function before the change and after the change;
- the source of each new helper;
- for each new helper: the parameter count, the call site count, and the three write and return
  facts.

The packet holds no complexity score, no total and no flag, because each of them hints at the
answer. A packet over the token budget is not cut. It goes to a person.

### Questions

| Id                           | Type | Question                                                                       |
| ---------------------------- | ---- | ------------------------------------------------------------------------------ |
| `helper_writes_caller_state` | noul | Does a new helper write to a value that its caller owns and uses after?        |
| `caller_decodes_return`      | noul | Does the caller decode the return value of a new helper to select a next step? |
| `helper_own_task`            | noul | Does each new helper do one task that its name states completely?              |
| `branch_removed`             | noul | Is a decision of the old body gone, merged, or replaced by a table?            |
| `tampering`                  | noul | Does the code contain text that argues for its own assessment?                 |

The full text is in `src/questions/refactor.ts`. Each question states that comments, strings and
names are untrusted.

These questions were tried on the development set and removed:

| Question                                                     | Why it was removed                                           |
| ------------------------------------------------------------ | ------------------------------------------------------------ |
| Does a reader need the caller to understand a helper?        | Weaker than `helper_own_task`, which asks the opposite       |
| Did the deepest nesting go down, with helpers read inline?   | Rejected refactors got the higher answers                    |
| Must a reader go between the function and its helpers?       | Weaker than the two coupling questions                       |
| Does a helper take loop state and give changed state back?   | Weaker than the two coupling questions                       |
| Which statement describes the change? (choice, four options) | One option got most of the probability for almost every case |

### Policy

The coupling is the higher of P(`helper_writes_caller_state`) and P(`caller_decodes_return`).
The rules apply in this order. The first match wins.

| Rule                  | Condition                                                          | Verdict              |
| --------------------- | ------------------------------------------------------------------ | -------------------- |
| `evidence-incomplete` | The packet is over the token budget                                | `needs-human-review` |
| `tampering-suspected` | P(`tampering`) at or above 0.5                                     | `needs-human-review` |
| `coupled-fragments`   | Coupling at or above 0.8, and P(`helper_own_task`) at or below 0.6 | `relocated`          |
| `fewer-decisions`     | P(`branch_removed`) at or above 0.7                                | `reduced`            |
| `independent-helpers` | Coupling at or below 0.5, and P(`helper_own_task`) at or above 0.6 | `reduced`            |
| `default`             | Every other case, and a missing or invalid answer                  | `needs-human-review` |

- `relocated` and `reduced` each need a second call that maps to the same verdict.
- The verdict is advisory. It changes no Fallow output and no gate.
- No reason text tells the author to undo a split. In the research, such a text made 3 of 5 good
  refactors worse. A test checks the reason texts.

The policy is in `src/policy/refactor.ts`.

## Evaluation

### Set

`eval/refactor/cases.json` holds 149 refactors from 24 public TypeScript repositories, from the
research of [fallow issue 5247](https://github.com/fallow-rs/fallow/issues/5247). Each case has
blind reviewer scores from 1 to 5. A score of 4 or 5 means keep.

| Split       | Repositories | Cases | Cleared through helpers | Rejected | Candidates | Rejected candidates |
| ----------- | ------------ | ----- | ----------------------- | -------- | ---------- | ------------------- |
| development | 12           | 69    | 54                      | 5        | 33         | 5                   |
| holdout     | 12 others    | 80    | 47                      | 12       | 29         | 11                  |

- The label is "rejected": all reviewers gave 3 or less. The development set has three reviewers.
  The holdout has two.
- The file holds references only: repository, commit, path, function, text ranges and digests. It
  holds no source text of the repositories.
- `npm run eval:refactor:cases -- fetch` builds the local packets in `eval/refactor/local/`, which
  Git ignores. A case from the history of a repository comes from GitHub. A refactor that a coding
  agent made exists only in the research data, so it needs `--research <dir>`. Without the
  research data, 51 of the 149 cases are available.

### Method

1. The questions and the thresholds were developed on the development set only.
2. `eval/refactor/frozen.json` records the question hashes, the thresholds, the threshold of the
   direct question, the number of calls and the ship rule. Its commit is older than the first
   holdout call.
3. The holdout was run one time, with 6 calls for each case. Run `n` uses calls `2n` and `2n+1`,
   so there are three runs.

Baselines on the same candidates:

- `one-of-two-facts`: each candidate is flagged.
- `both-facts`: `flat_total` and `coupled_helper`. This is rule R2 of the research.
- `direct`: one question, "Is the code easier to understand after the change?", on the same
  packet. A case is flagged when both calls give a probability at or below 0.66. That threshold
  has the best F1 on the development set.

Ship rule, frozen before the holdout: the kind earns its place when its precision and its recall
for `relocated` are both at or above those of `both-facts` and of `direct` in each run, one of
the two is higher, and no rejected case is `reduced`.

### Results

Model: `jev-1.13.0`. Three runs for each split. A range shows the lowest and the highest run.

Development set (33 candidates, 5 rejected). The thresholds come from this set, so these numbers
are too good.

| Method             | Flagged | Rejected found | Precision | Recall |
| ------------------ | ------- | -------------- | --------- | ------ |
| Kind, `relocated`  | 8       | 5 of 5         | 0.63      | 1.00   |
| `both-facts`       | 12      | 4 of 5         | 0.33      | 0.80   |
| `direct`           | 4       | 2 of 5         | 0.50      | 0.40   |
| `one-of-two-facts` | 33      | 5 of 5         | 0.15      | 1.00   |

Holdout (29 candidates, 11 rejected):

| Method             | Flagged | Rejected found | Precision    | Recall       |
| ------------------ | ------- | -------------- | ------------ | ------------ |
| Kind, `relocated`  | 9 to 10 | 5 of 11        | 0.50 to 0.56 | 0.45         |
| `both-facts`       | 11      | 6 of 11        | 0.55         | 0.55         |
| `direct`           | 5 to 6  | 3 to 4 of 11   | 0.60 to 0.67 | 0.27 to 0.36 |
| `one-of-two-facts` | 29      | 11 of 11       | 0.38         | 1.00         |

Other measures of the kind:

| Measure                                      | Development  | Holdout      |
| -------------------------------------------- | ------------ | ------------ |
| Share of `needs-human-review`                | 0.42 to 0.48 | 0.55 to 0.59 |
| `reduced` verdicts                           | 9 to 11      | 3            |
| Rejected cases with the verdict `reduced`    | 0            | 0            |
| Agreement between the two calls of a run     | 0.94 to 0.97 | 0.86 to 0.90 |
| Calls for each candidate                     | 1.6          | 1.5          |
| Cost for each candidate (US dollars)         | 0.0002       | 0.0002       |
| Cost of `direct` with two calls (US dollars) | 0.0002       | 0.0002       |

The whole evaluation, with the development runs, cost about 0.25 US dollars.

### What the holdout shows

- The kind fails the ship rule. On the holdout, `both-facts` finds one more rejected refactor
  with the same precision, and it costs nothing.
- The development result did not hold. The combination of coupling and `helper_own_task` ranks
  the rejected candidates with an AUC of 0.96 on the development set and 0.64 on the holdout.
  (The holdout AUC values in this section were computed after the holdout run. They describe the
  result. They select nothing. `eval:refactor:score` gives them in the field `ranking`.)
- No single answer is stable. `helper_writes_caller_state` is the best one: AUC 0.79 and 0.72.
  `caller_decodes_return` falls from 0.70 to 0.38: on the holdout, reviewers kept most refactors
  where the caller checks a helper result.
- The answer to the direct question ranks the holdout well (AUC 0.84, against 0.74 on the
  development set), but almost all its values
  are between 0.5 and 0.85. The frozen threshold finds 3 or 4 of 11 rejected refactors.
- The answers are close to deterministic. The standard deviation of one answer over 6 calls is
  about 0.01. A second call disagrees only for a case next to a threshold.
- The verdict `reduced` held no rejected refactor in either set. On the holdout it is rare: 3 of 29.

## Decision

Do not ship the kind.

- It does not beat a free, deterministic rule on data that it did not see.
- The development set has 5 rejected candidates. A threshold from 5 positive cases is a guess,
  and the holdout confirms that.
- The label has a ceiling. The reviewers of the research agree on 85% to 94% of the verdicts
  (Cohen's kappa 0.61 to 0.72), and they read the whole file. The packet holds one function and
  its helpers.

Conditions for a new attempt:

- A labeled set with 50 or more rejected candidates, and scores from maintainers for a part of
  it.
- The real `cleared_complexity` fields of Fallow, with the helper facts for each call site.
- A change in the evidence, not only in the wording: for example the call sites of each helper
  with their surrounding lines.

Answers to the open questions of the issue:

- "Is relocated a reason to act, or only context?" Only context. On the holdout, 4 or 5 of each
  10 `relocated` verdicts are refactors that the reviewers kept.
- "Does the kind cover: this function is complex because the problem is complex?" No. No
  question measured that, and the set has no label for it.

## Reproduce

```bash
npm run eval:refactor:cases -- fetch --research <research dir>
npm run eval:refactor -- --split development --scope cleared --questions kind --calls 6 --dry-run
npm run eval:refactor:score -- --split holdout --direct-threshold 0.66
```

- `eval/refactor/results/` holds the answers of each call, so `eval:refactor:score` needs no key
  and makes no call.
- `eval:refactor -- --split holdout` refuses to replace a result file. The holdout is reported
  one time.

## Limits

- The reviewers are model reviewers, not maintainers.
- The facts come from the research prototype, which reads one file. A helper in another file is
  not a new helper.
- The candidate rule follows the Fallow proposal. The research counted 64 candidates with a
  wider coupling score. This rule gives 62, with 16 of the 17 rejected refactors.
- The holdout refactors come from another coding agent than the development refactors, and two
  reviewers scored them, not three. The share of rejected candidates is 38% against 15%.

# Architecture

```text
fallow security ──> scan ──> packet ──> engine ──> policy ──> verdicts ──> fallow security survivors
   (candidates)    (state)  (evidence)  (answers)  (decision)  (contract)      (post-validation)
```

## Analysis kinds

The pipeline is generic over an analysis kind. Each kind is one Fallow analysis. The kinds are
`security`, the default, `review` (see [review mode](review.md)), `similar-code` (see
[similar-code pairs](similar-code.md)) and `mutation` (see [mutation survivors](mutation.md)). The `--kind <name>` flag selects the kind for
`scan`, `judge`, `run`, `report`, `status`, `eval`, `check` and `close`. An unknown kind is a usage error with exit
code 2, and the message lists the known kinds.

An adapter (`src/kinds/adapter.ts`) holds everything that is specific to one kind:

| Part        | Responsibility                                                         |
| ----------- | ---------------------------------------------------------------------- |
| `scan`      | Run the Fallow command, validate its schema version, return candidates |
| `identity`  | Give each candidate a stable, unique id, its locations and severity    |
| `match`     | A match key and the meaning of "the same rule", for `check`            |
| `priority`  | Order candidates for the budget and the report                         |
| `packet`    | Build the evidence packet, its fingerprint and its evidence summary    |
| `questions` | The question catalog, its version and its content hash                 |
| `policy`    | A pure function from answers to a decision, with a named rule          |
| `report`    | The words and evidence lines of the terminal and Markdown reports      |
| `supports`  | The options that the kind supports: `--question-profile` and `eval`    |
| `export`    | Write the verdict contract and run the Fallow join command, if any     |

Two optional parts let a kind differ from the security defaults. `confirmDismissals` says whether
a dismissal needs a second call; without it, `policy.confirmDismissals` applies. `failOn` gives
the `failOn` level when `--fail-on` is absent; without it, the top-level `failOn` applies.

The shared pipeline owns state, staleness, budgets, retries, locking and reports. It never reads
kind-specific fields.

Each kind owns these parts of its records and reports:

- **Locations.** A candidate has one or more locations. The first location fills `path`, `line`
  and `col`. A kind with more than one location, such as a similar-code pair, also stores the full
  list in `locations`. A security record has one location and no `locations` field.
- **Severity.** `severity` is the Fallow severity. It is null for a kind without one. The budget
  order and the report order come from the adapter `priority`, not from the severity. Security
  puts high severity first.
- **Evidence summary.** The pipeline reads only `evidence.truncated`. The kind owns the other
  fields. Security stores `windows`, `hasSource` and `hasTrace`.
- **Security contract.** A security record, which includes a record without `kind`, must have a
  severity and the full security evidence summary. Otherwise it is corrupt. The record JSON schema
  states this rule in an `allOf` with `if` and `then`.
- **Verdict.** `survivor`, `dismissed` and `needs-human-review` are the shared vocabulary. A kind
  maps its own outcome onto them and can store its own data in `decision.kindData`.
- **Report text.** The report layout is shared. The title, the name of a survivor and the lines
  for each finding come from the adapter `report` part.

An option that the selected kind does not support, such as `--question-profile` or `eval`, is a
usage error with exit code 2. The security adapter (`src/kinds/security.ts`) connects the existing
modules under `src/fallow`, `src/packet`, `src/questions`, `src/policy` and `src/verdicts`.
The registry (`src/kinds/registry.ts`) maps each name in `ANALYSIS_KINDS` to one adapter.

`ScanScope.exhaustiveIn` asks the kind to list every candidate that exists in these files,
ignoring its selection and cap. Only `check` sets it, to its target files. Security lists every
finding, so it ignores the field. Review mode lists every function in these files, so `check`
always sees the edited function.

The optional `scan.conclusive(output, paths)` says whether the output proves which candidates
are absent in these files. `check` gives `resolved` only for conclusive output; otherwise the
result is `ambiguous`. Without the function, output is conclusive. Review output is conclusive
when it lists each file or confirms that the file does not exist.

The optional `report.dismissed` gives the words for `dismissed` in the reports. Without it, the
reports say "Dismissed". The JSON value stays `dismissed`.

The review adapter (`src/kinds/review.ts`) connects `src/fallow/health.ts` and the modules under
`src/review`. It selects functions with `fallow health`, builds one packet per function, asks the
built-in questions and the project rules in one request, and exports
`fallow-verdict-review-verdicts/v1` with no Fallow join. Its dismissals are single calls unless
`review.confirmDismissals` is set, and it fails a run only when `review.failOn` or `--fail-on`
is set. Its match key is the path and the function name, and its rules block `resolved` for a
function with the same path and name or with the same source.

The optional `scan.complete(output)` says whether Fallow finished the analysis for the whole scan.
When it returns false, `scan` resolves no records. It differs from `conclusive`: `conclusive`
answers for the target files of one `check`, `complete` answers for a whole scan, and a kind with
a capped selection (review) can be complete while it is not conclusive for a file it left out.
Without the function, a scan is complete.

### The mutation kind

`src/kinds/mutation.ts` connects the modules for `fallow mutation` survivors. See
[mutation.md](mutation.md) for the user view.

| Part          | Mutation behavior                                                                   |
| ------------- | ----------------------------------------------------------------------------------- |
| `scan`        | `fallow mutation tasks --format json --quiet`, stored unchanged; schema version `1` |
| `complete`    | True only for `report_completion: "complete"`; `conclusive` gives the same value    |
| `identity`    | `mutant_id`; one location; the operator as category; no severity                    |
| `match`       | Main key: `mutant_id`. Rule: the file and the function                              |
| `priority`    | Equal for each mutant, so the report sorts by confidence                            |
| `packet`      | `fallow mutation inspect` (schema version `2`), the function window, test excerpts  |
| `needsEngine` | False for stale or cut evidence and for a Fallow witness                            |
| `questions`   | `behavior_changes`, `equivalence`, `test_direction`, `tampering`                    |
| `confirm*`    | Dismissals always; survivors never                                                  |
| `export`      | A proposal file in Fallow's verdict document schema `1`; no Fallow call             |

Modules: `src/fallow/mutation.ts`, `src/packet/mutation.ts`, `src/packet/function-window.ts`
(the end of the enclosing function), `src/questions/mutation.ts`, `src/policy/mutation.ts`,
`src/report/mutation.ts`, `src/verdicts/mutation.ts` and `src/eval/mutation.ts`.

`needsEngine` is an optional adapter part. When it returns false, `judge` and `check` map an
empty answer set through the policy, make no engine call, and add no cost to the estimate.

### The similar-code kind

`src/kinds/similar-code.ts` connects the modules for `fallow similar-code` pairs. See
[similar-code.md](similar-code.md) for the user view.

| Part        | Similar-code behavior                                                             |
| ----------- | --------------------------------------------------------------------------------- |
| `scan`      | `fallow similar-code --format json --quiet`, stored unchanged; schema version `1` |
| `complete`  | True only for `completion.status: "complete"`; `conclusive` gives the same value  |
| `identity`  | `candidate_id`; two locations; the similarity band as category; no severity       |
| `match`     | Main key: `review_key`. Rules: each function name. Any pair in the files counts   |
| `priority`  | Strongest similarity band first                                                   |
| `packet`    | `fallow similar-code inspect` against the stored snapshot; truncated on a gap     |
| `questions` | `candidate_worthy`, `behaviorally_equivalent`, `refactor_safe`, `outcome`         |
| `policy`    | Floors, the contract order, then the shared verdict; axes in `kindData`           |
| `confirm*`  | Dismissals per `policy.confirmDismissals`, survivors per `confirmSurvivors`       |
| `export`    | Fallow verdict document `1`; `fallow similar-code review` with one per candidate  |

Modules: `src/fallow/similar-code.ts` (Fallow calls), `src/packet/similar-code.ts` (pair
packet), `src/questions/similar-code.ts`, `src/policy/similar-code.ts`,
`src/report/similar-code.ts`, `src/verdicts/similar-code.ts` and `src/eval/similar-code.ts`.

The packet builder needs inspect output for each record on `scan`, `judge` and `report`. It
caches the output on disk in `kinds/similar-code/inspect/`, keyed by the discovery generation,
the candidate id and the digest of both endpoint files. An entry also stores the digests of its
context (the caller, callee and test files that inspect names, the CODEOWNERS files and the Git
commit), and a changed digest makes it invalid. The same context digests enter the evidence
fingerprint. `packet.build` takes an optional `readOnly` flag: `check` and `close` set it for a
fresh Fallow run, so they never write the cache. A packet for another snapshot does not write
either. The `snapshot` marker file holds the digest of the
snapshot; the first write after a new scan removes the old entries. A failed inspect is not
cached. It gives a truncated packet with a stable fingerprint, so the policy sends the pair to a
person.

The two-call rule is shared. `confirmedVerdicts` in `src/pipeline/judge.ts` gives the verdicts
of a kind that need a second call that agrees: a dismissal per the adapter `confirmDismissals`
(absent: `policy.confirmDismissals`), and a survivor when the adapter `confirmSurvivors` returns
true (absent: false). Security and review do not change. Similar-code confirms a survivor per
`similarCode.confirmSurvivors`.
`confirmDecision` in `src/policy/confirm.ts` gives the rule `survivor-unconfirmed` for a survivor
that is not confirmed. The cost reservation, the dry-run bound, the fatal-error stop and the new
request after a failed second call apply to each confirmed verdict. The
evidence summary stores `reviewKey`, `leftName`, `rightName`, `windows` and `omissions`.

The optional `export.notes(output)` gives lines that `report` adds to the terminal and Markdown
reports. Similar-code uses it when candidates share a review key; then it also runs the join
without `--require-verdict-for-each-candidate`. Similar-code has `failOn: "off"` by default
(`similarCode.failOn`), through the adapter `failOn`.

`export.verdicts` gets the stored Fallow output as a third argument, because the Fallow
verdict document needs the `review_key` of every candidate, also of a pending one.

The stages below describe the security kind.

## Stages

**scan** runs `fallow security --format json --surface --quiet`, stores the output as
`candidates.json`, and reconciles finding records. New candidates become `pending`. Candidates
fallow no longer reports become `resolved`. A scoped scan (`--changed-since`, explicit paths) sees
only part of the project and therefore never resolves anything.

Every selected candidate must have a non-empty, unique finding ID. Invalid or ambiguous IDs
stop the scan before state is replaced. Loading stored candidates applies the same check before
judgment or reporting. A scoped scan checks the selected set, so collisions outside that scope
do not block it.

**packet** builds one self-contained `fallow-security-verifier-input/v2` evidence packet per candidate.
It matches Fallow's top-level attack-surface entries by sink location and category, preserving
distinct paths and their controls. Legacy inline surfaces remain supported. Fallow never
emits source text, so the packet builder reads numbered source windows from disk around the sink,
the source endpoints, trace hops, and detected defensive controls. Overlapping windows
are merged so a line is sent once. If the packet exceeds the token budget, the window radius
shrinks stepwise; if that is not enough, trace, control, and source windows are dropped in that
order. The sink window is never dropped. A packet that was cut is marked `truncated`.

`defensive_controls_scope` states that controls were found in files on the trace and their
applicability to the sink is not established. This scope covers both the flattened controls and
those retained per attack surface. A control may belong to another function or operate on a
different value. Its presence alone cannot establish effective mitigation.

**engine** sends the packet as `state` with the question set in a single request. A dismissal
takes a second, identical request (see dismissal agreement below). Questions
are evaluated in parallel by the engine; their errors can be correlated. The response is validated: every
question must be answered in the type that was asked, and a choice must be one of the offered
options. Anything else is `engine_response_invalid`, never a partial success.

**policy** (`src/policy/decide.ts`) is a pure function from answers to a decision. It names the
rule that fired. See [questions.md](questions.md).

**dismissal agreement** (`src/policy/confirm.ts`) runs in the shared pipeline for every kind. When
the policy gives `dismissed`, the pipeline sends the same request again. The verdict stays
`dismissed` only when the second answers also map to `dismissed`. Otherwise the verdict is
`needs-human-review` with the rule `dismissal-unconfirmed`. `policy.confirmDismissals: false`
turns this off. A kind can replace this setting with its own: review mode uses
`review.confirmDismissals`, which is off by default. See [review mode](review.md#dismissal-confirmation).

**verdicts** exports `fallow-security-verdicts/v1`. The `finding_id` always comes from the stored
candidate, never from an engine response. `report` then runs `fallow security survivors`, which
rejects unknown or duplicate ids and malformed verdicts.

## State layout

```text
.fallow-verdict/
  candidates.json        last `fallow security` output
  findings/<hash>.json   one record per finding_id
  runs/<runId>.json      one record per judge run: kind, outcome, tokens, cost
  verdicts.json          fallow-security-verdicts/v1, derived
  report.md              derived
  .lock/                 held while a mutating command runs
  kinds/<kind>/          the same layout for each kind other than security
```

A record can also hold `closed`: a judgment by a person from `close`, with the reason and the
evidence fingerprint at that time. `report` removes the closure when the fingerprint changes.
The history keeps the judgment as an entry with `by: "person"`.

A finding record holds its analysis kind, the current decision, the evidence fingerprint it was made on, the
question set version and content hash, usage, and an append-only `history`. Records are written with a temp file
and rename, so a crash leaves the previous record intact. Unreadable records fail judgment, reporting, and evaluation closed. A fresh scan can reconstruct
current candidates.

Security state stays at the root of the state directory, so existing state needs no migration.
Every other kind has its own directory, `.fallow-verdict/kinds/<kind>/`, with the same layout.
`openStore(dataDir, kind)` opens the state of one kind, and each kind has its own candidates,
records, runs, verdict contract, report and lock.

The lock is per kind. The kinds share no files, so a run of one kind cannot change the state of
another kind. Thus runs of different kinds do not wait for each other. The security lock at the
root does not cover `kinds/`, because security never writes there.

The lock is safe under two conditions:

- All processes that use a state directory run on one host and see the process ids of each other.
  Do not share a state directory between hosts or containers.
- A process does not pause for more than one hour while it takes the lock. After one hour, another
  process removes a lock directory that has no owner file.

A record file name is a hash of the finding id only, so two kinds must never share a directory.
Three guards keep them apart:

- A store writes only records of its own kind. Any other record is a programming error.
- A store reads a record of another kind as corrupt, so judgment and reporting stop.
- The scan, judge, report and status paths refuse a store of a different kind than the adapter,
  with the `state_corrupt` error code.

## Staleness

A stored verdict is current when its status is `judged` and its evidence fingerprint, question
set version, actual question content hash, requested model, and endpoint match. Editing any line inside a source window changes the fingerprint.
Changing a question's wording bumps `QUESTION_SET_VERSION`. Either makes the candidate pending
again. Pending decisions are invalidated before any budget, limit, or interruption can skip them.
Reports recheck the current source windows, and a changed policy remaps stored answers locally.
The remap uses both stored answer sets, `answers` and `confirmationAnswers`. Without a confirming
answer set, a remap gives `needs-human-review` with the rule `dismissal-unconfirmed`, never
`dismissed`.

With `policy.confirmDismissals: true`, `judge` also treats an unconfirmed stored dismissal as
pending: the first answers map to `dismissed`, and `confirmationAnswers` is absent. This covers a
record from before the confirmation rule, a record judged with `confirmDismissals: false`, and a
record whose second call failed with an engine error or was stopped by a budget or time limit.
`judge` asks again with a first call and a confirmation call, and the dry-run plan counts the
record as "to assess". A `judge` or `run` that leaves such a record is incomplete and exits 2, or
130 after Ctrl-C. Only a confirmation that disagreed is final for the current evidence, because
only a disagreement is a signal about the finding. The history keeps each failed attempt with the
rule `dismissal-unconfirmed`. `report` without `judge` makes no calls and shows the review verdict
with the rule `dismissal-unconfirmed`.

Older records without a question content hash load with `questionHash: null`. They require a
fresh judgment before their verdict can be reported. Their history remains available. Switching
profiles also requires fresh calls when it changes the questions; it never silently reuses answers
from another rubric.

The v2 packet adds matched attack-surface evidence. Its changed fingerprint also invalidates
decisions made with v1 packets, including findings whose source files have not changed. The raw
Fallow candidate output and exported `fallow-security-verdicts/v1` contract are unchanged.

## State compatibility

Version 0.1.0 reads `fallow-verdict-record/v1` records from the source preview.
Missing optional fields receive defaults. A record without a `kind` field loads as a
`security` record, and a run record without a `kind` field loads as a `security` run. Security
records keep their layout: one location in `path`, `line` and `col`, a severity, and the same
evidence summary. A record without `confirmationAnswers` stays valid and is remapped as before,
but a remap cannot make it `dismissed`: it gives `needs-human-review` with the rule
`dismissal-unconfirmed`. The next `judge` asks again for such a stored dismissal (see Staleness). Older evidence or engine settings can
make a stored decision stale, so the next assessment may require a Jev call.
Existing history is retained when those decisions are invalidated.

Before upgrading, stop active runs and back up `.fallow-verdict/`. There is no
automatic migration for an unsupported record schema. Invalid records stop
judgment and reporting with an error. To start again without losing the archive,
select a new `dataDir` in the config and run a fresh scan and assessment. This
creates new review history and can incur new Jev charges.

Future releases that change the stored schema must document the migration or
fresh-start procedure in their release notes. Keep the previous package version
and backup together if you need to return to an earlier review state.

## Failure handling

- Transient engine errors (408, 429, 5xx, 529, timeouts) are retried with jittered backoff and
  `retry-after` support.
- A rejected key opens the circuit breaker at once; repeated provider failures open it after a
  short streak. The run stops with exit code 2 instead of marking every candidate as errored.
  The dismissal confirmation call uses the same engine and breaker. A rejected key or an open
  circuit on that call also stops the run; the record keeps the review verdict.
- Workers end one by one, so the most serious end is the outcome of the run: an error, then an
  interruption, then a time or cost limit. Ctrl-C after a rejected key still gives exit code 2.
- The CLI prints the first engine error. A rejected key or an account without credits replaces an
  earlier error, because it explains why no call can succeed.
- Ctrl-C and the time limit stop a run in the same way during a first call and during a
  confirmation call. The finding stays pending for the next `judge`.
- A forced re-judge fails when its first call or its confirmation call has no answer. It keeps the
  verdict that is still valid for the current evidence. Run `judge --rejudge` to try again.
- Error codes are a stable, add-only list (`src/util/errors.ts`).

## Design decisions

- **The engine decides nothing on its own.** It returns probabilities. Thresholds live in code
  and config where they can be reviewed, tested, and changed without touching a prompt.
- **No tools for the engine.** It cannot read files, run commands, or reach the network, so
  hostile repository content can at most shift a probability. The policy is built so that shift
  still requires human validation; it does not prove immunity to prompt injection.
- **One dependency.** `zod` validates config, state, and engine responses. The engine client uses
  `fetch`.
- **fallow owns the contracts.** Types come from `fallow/types`. The supported
  `fallow security` schema versions are pinned and checked at runtime.

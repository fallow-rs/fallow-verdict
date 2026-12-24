# Changelog

## 0.3.1 (2026-12-24)

### Fixed

- Report a rejected API key when Ctrl-C or the time limit stops the run after it. `judge` and `run` now exit with 2 and print the key error. Before, they exited with 130 or printed "Assessment limit reached".
- Print the key error when Jev rejects the API key after another engine error. Before, `judge` and `run` printed the earlier error.
- Exit with 130 when Ctrl-C stops the confirmation call of the last finding. Before, `judge` exited with 0 and `check` exited with 3.
- Exit with 2 when a confirmation call fails or when the time limit stops the last one. `judge` counts the finding as pending, and the `run` output has a `judge` action. Before, `judge` exited with 0 although the next `judge` assessed the finding again.
- Exit with 2 when a limit stops `run --rejudge`. Before, `run` printed "Assessment limit reached" and exited with 0 when the earlier verdicts were still current.
- Keep a verdict that is still valid when the confirmation call of `judge --rejudge` fails or stops. `judge` counts the finding as an error, or as pending after a stop. Before, a review verdict replaced a confirmed dismissal.
- Give `exit_code` 130 in the JSON error when Ctrl-C stops `check` or `scan`. Before, the field had the value 2, but the process exited with 130.

## 0.3.0 (2026-12-23)

### Added

- Add `--kind mutation` to assess the survived mutants of `fallow mutation`. A Fallow replay witness and a stale packet decide without a Jev call. Proposed equivalents need two agreeing calls and go to `.fallow-verdict/mutation-verdicts.proposed.json`, never to the verdict document of the project.
- Add the `mutation` config section. Its dismissal thresholds can only become stricter than the defaults.
- Add the `fallow-verdict-mutation` skill and a labeled evaluation set of mutation survivors from public projects.

### Fixed

- Accept `fallow health` output with `schema_version` 14. Fallow 3.56.0 and later write this version. Before, `--kind review` stopped with "schema_version 14 is not supported".

## 0.2.1 (2026-11-15)

### Fixed

- Accept `fallow health` output with `schema_version` 12 and 13. Fallow 3.34.0 and later write these versions. Before, `--kind review` stopped with "schema_version 13 is not supported" on a current fallow release.

## 0.2.0 (2026-10-14)

### Added

- Add advisory review mode for functions and project rules with `--kind review`.
- Add preview similar-code assessments with `--kind similar-code`, confidence floors, and Fallow verdict exports.
- Add `check` to assess edited findings without writing state, and `close` to record a person's decision.
- Add command-specific help, JSON usage errors, and action commands in report and assessment outputs.
- Include coding-assistant skills and JSON schemas for check, report, and judgment outputs.
- Add staged npm publishing with OIDC, exact artifact verification, and signed tags created after verification.

### Changed

- Require agreeing assessments before security findings are dismissed by default.
- Require confirmation of similar-code dismissals and merge recommendations. Incomplete evidence needs human review.
- Keep incomplete similar-code scans from resolving stored findings, and cache complete inspect evidence between assessments.
- Use `jev-1.13.0` as the default model and pace requests with the configured rate limit.
- Stop immediately when Jev returns HTTP 402, using the error code `engine_out_of_credits`.

### Compatibility

- Security remains the default kind. Existing security state keeps its directory and record layout.
- Stop active runs and back up `.fallow-verdict/` before upgrading. Records without a kind still load as security records.
- Old dismissals without confirmation need reassessment. Changed model or evidence settings can also make saved decisions stale.
- Confirmation calls count toward the cost cap. Dry runs show their upper bound and send no engine requests.
- Unsupported command options now exit with code 2. Update scripts that relied on ignored options.
- This package remains a development preview. Unsupported record schemas need a separate data directory and fresh assessment.

## 0.1.0 (2026-09-23)

First npm release, available as a development preview.

- Document npm installation and compatibility with saved preview records.
- Separate mandatory reviews from uncertain assessments in evaluation summaries.

- Preserve source columns in saved findings and reports so separate sinks on one line remain distinguishable; show the pending-assessment instruction once per report.
- Reject duplicate or missing finding IDs before replacing scan state or judging candidates.
- Preserve completed comparison answers and recorded cost during interruptions; stop requests when checkpoint storage fails.
- Include matching top-level Fallow attack-surface evidence and controls in v2 verifier packets; invalidate decisions made with older packets.
- Label defensive controls as observations from files on the trace, with applicability to the sink unproven.
- Distinguish mandatory review from inconclusive model assessments in terminal and Markdown reports.

- Rewrite terminal messages and reports with plain-language verdicts, labeled model estimates, and expandable assessment details.

- Initial pipeline: `scan`, `judge`, `report`, `run`, `status`, `eval`, `init`.

- Invalidate outdated decisions before budget stops and before reporting or evaluation.
- Require readable, valid evidence locations and reject oversized packets before calling Jev.
- Account for concurrent request costs before persisting results, and preserve active state locks.
- Return execution errors for incomplete runs and model failures.
- Add a labeled development corpus, live evaluation runner, and CLI contract tests with real fallow.

- Add an opt-in category question profile for SSRF and open redirects, with content-based cache invalidation.
- Publish fresh paired Jev comparisons, frozen questions, and a separately authored pilot holdout.
- Reject empty, duplicate, and drifted evaluation labels; withhold rates for incomplete evaluations.
- Include decision reasons and incomplete judgments in human and Markdown reports.

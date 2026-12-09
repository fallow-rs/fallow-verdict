# fallow-verdict agent guide

## Start here

- `CONTRIBUTING.md` has the commands and the code rules. A change is complete when
  `npm run verify` passes.
- A change to the wording or criteria of a question needs a new `QUESTION_SET_VERSION`. Policy
  rule ids and error codes are add-only, because users store them.
- `skills/` ships in the npm package. `test/skills.test.ts` checks each command in it against the
  help text.
- Before you change `.github/workflows/`, read `.github/workflows/AGENTS.md`.

## Write for the reader

Write code comments, docs, commit messages, PR text, and changelog entries
for a reader who did not see the session. Do not put the conversation, the
prompt, discarded attempts, or the edit history into them. Describe the code
as it is now. For a regression, state what breaks without the code, and link
the issue. `scripts/check-comment-quality.mjs` blocks narration and history
comments in CI and in Claude edits.

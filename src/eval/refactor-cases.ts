import { z } from "zod";

import { clearedComplexitySchema } from "../fallow/cleared-complexity.ts";

export const REFACTOR_CASES_SCHEMA = "fallow-verdict-refactor-cases/v1";

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);

/** A half-open range of UTF-16 offsets in a file. */
const spanSchema = z.object({ start: z.number().int().nonnegative(), end: z.number().int() });

/**
 * One judged refactor. The file holds references only: the source text stays outside this
 * repository, and `scripts/refactor-cases.ts fetch` builds the local packets from the references.
 */
const refactorCaseSchema = z.object({
  id: z.string().min(1),
  split: z.enum(["development", "holdout"]),
  /** `human`: a commit of the repository. Any other value: a refactor that a coding agent made. */
  arm: z.string().min(1),
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  /** The revision of the file before the change. */
  commit: sha,
  /** The commit that holds the change, or null when a coding agent made the change. */
  change_commit: sha.nullable(),
  path: z.string().min(1),
  function: z.string().min(1),
  before: spanSchema.extend({ sha256: digest }),
  after: spanSchema.extend({ sha256: digest }),
  /** New helpers outside the function, as ranges in the file after the change. */
  helpers: z.array(spanSchema.extend({ name: z.string().min(1) })),
  facts: clearedComplexitySchema,
  /** The change moved the function from over the cognitive limit to at or under it. */
  cleared: z.boolean(),
  /** Blind reviewer scores, 1 to 5. A score of 4 or 5 means keep. */
  scores: z.array(z.number().int().min(1).max(5)).min(2),
});

export const refactorCasesSchema = z.object({
  schema_version: z.literal(REFACTOR_CASES_SCHEMA),
  cognitive_limit: z.number().int().positive(),
  cases: z.array(refactorCaseSchema).min(1),
});

export type RefactorCase = z.infer<typeof refactorCaseSchema>;

/** The local form of a case: the references of the case with the source text that they name. */
export const localRefactorCaseSchema = z.object({
  id: z.string().min(1),
  facts: clearedComplexitySchema,
  before: z.string().min(1),
  after: z.string().min(1),
  helpers: z.array(z.object({ name: z.string().min(1), source: z.string().min(1) })),
});

export type LocalRefactorCase = z.infer<typeof localRefactorCaseSchema>;

/** All reviewers gave 3 or less: no reviewer would merge the change. */
export const isRejected = (entry: Pick<RefactorCase, "scores">): boolean =>
  entry.scores.every((score) => score <= 3);

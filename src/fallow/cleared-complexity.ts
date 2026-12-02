import { z } from "zod";

/**
 * The facts about one complexity finding that a change cleared, in the shape that
 * fallow-rs/fallow#5731 proposes for `cleared_complexity` in `fallow audit --format json`.
 * Until Fallow ships that field, `fromPrototypeSignals` is the only producer.
 */
const newHelperSchema = z.object({
  name: z.string().min(1),
  call_sites: z.number().int().nonnegative(),
  parameters: z.number().int().nonnegative(),
  writes_to_argument: z.boolean(),
  writes_to_outer_binding: z.boolean(),
  status_code_return: z.boolean(),
});

const pairSchema = z.object({
  previous: z.number().int().nonnegative(),
  current: z.number().int().nonnegative(),
});

export const clearedComplexitySchema = z.object({
  path: z.string().min(1),
  name: z.string().min(1),
  cognitive: pairSchema,
  /** The cognitive total with single-use helpers of the same file read inline. */
  expanded_cognitive: pairSchema,
  new_helpers: z.array(newHelperSchema),
  /** `expanded_cognitive.current` is at least `thresholds.flat_ratio` of `previous`. */
  flat_total: z.boolean(),
  /** A new helper has many parameters, writes to caller state, or returns a status code. */
  coupled_helper: z.boolean(),
  thresholds: z.object({ flat_ratio: z.number(), coupled_parameters: z.number().int() }),
});

export type ClearedComplexity = z.infer<typeof clearedComplexitySchema>;
type NewHelper = z.infer<typeof newHelperSchema>;

const FLAT_RATIO = 0.9;
const COUPLED_PARAMETERS = 4;

/** A cleared finding is a candidate for the refactor kind when one of the two facts holds. */
export const isRefactorCandidate = (facts: ClearedComplexity): boolean =>
  facts.new_helpers.length > 0 && (facts.flat_total || facts.coupled_helper);

/** The fields of the research prototype (`tool/signals.mjs`) that the facts need. */
export const prototypeSignalsSchema = z.object({
  target: z.string().min(1),
  before: z.object({ cog: z.number().int(), inlinedCog: z.number().int() }),
  after: z.object({ cog: z.number().int(), inlinedCog: z.number().int() }),
  helperRows: z.array(
    z.object({
      name: z.string().min(1),
      params: z.number().int(),
      mutatedParams: z.number().int(),
      capturedWrites: z.number().int(),
      fanIn: z.number().int(),
      codeReturn: z.boolean(),
    }),
  ),
});

export type PrototypeSignals = z.infer<typeof prototypeSignalsSchema>;

/**
 * Maps the output of the research prototype to the facts. This function is the one place that
 * changes when `fallow audit` gives `cleared_complexity`: the scan then parses Fallow's JSON with
 * `clearedComplexitySchema` and this function goes away.
 */
export const fromPrototypeSignals = (
  file: string,
  signals: PrototypeSignals,
): ClearedComplexity => {
  const helpers: NewHelper[] = signals.helperRows.map((row) => ({
    name: row.name,
    call_sites: row.fanIn,
    parameters: row.params,
    writes_to_argument: row.mutatedParams > 0,
    writes_to_outer_binding: row.capturedWrites > 0,
    status_code_return: row.codeReturn,
  }));
  return {
    path: file,
    name: signals.target,
    cognitive: { previous: signals.before.cog, current: signals.after.cog },
    expanded_cognitive: {
      previous: signals.before.inlinedCog,
      current: signals.after.inlinedCog,
    },
    new_helpers: helpers,
    flat_total: signals.after.inlinedCog >= signals.before.inlinedCog * FLAT_RATIO,
    coupled_helper: helpers.some(
      (helper) =>
        helper.parameters >= COUPLED_PARAMETERS ||
        helper.writes_to_argument ||
        helper.writes_to_outer_binding ||
        helper.status_code_return,
    ),
    thresholds: { flat_ratio: FLAT_RATIO, coupled_parameters: COUPLED_PARAMETERS },
  };
};

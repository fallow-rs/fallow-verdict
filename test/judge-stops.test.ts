import { once } from "node:events";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { DecisionEngine, EvaluateResponse } from "../src/engine/types.ts";
import { judge, type JudgeProgress } from "../src/pipeline/judge.ts";
import { syncRecords } from "../src/pipeline/scan.ts";
import { openStore } from "../src/state/store.ts";
import { verdictError, type ErrorCode, type VerdictError } from "../src/util/errors.ts";
import { err, ok, type Result } from "../src/util/result.ts";
import {
  answersFor,
  makeFinding,
  makeLoaded,
  makeOutput,
  makeProject,
  SAFE_MITIGATED,
  VULNERABLE,
} from "./helpers.ts";

const TIME_LIMIT_MS = 60_000;

type Reply = "dismissed" | "survivor" | ErrorCode;
type Stop = "Ctrl-C" | "the time limit";

const replyFor = (reply: Reply): Result<EvaluateResponse, VerdictError> =>
  reply === "dismissed" || reply === "survivor"
    ? ok({
        model: "manual-1",
        answers: answersFor(reply === "dismissed" ? SAFE_MITIGATED : VULNERABLE),
        inputTokens: 1000,
        latencyMs: 1,
      })
    : err(verdictError(reply, `The engine returned ${reply}.`));

/**
 * An engine whose calls stay open until the test answers them, so the test sets the order of the
 * events. An aborted call ends as `interrupted`, as in the Jev engine.
 */
const manualEngine = () => {
  const open: { name: string; end: (reply: Reply) => void }[] = [];
  const engine: DecisionEngine & { calls: number } = {
    id: "manual",
    calls: 0,
    evaluate: ({ state, signal }) =>
      new Promise((resolve) => {
        engine.calls += 1;
        const end = (reply: Reply): void => resolve(replyFor(reply));
        open.push({ name: (state as { finding_id: string }).finding_id, end });
        signal?.addEventListener("abort", () => end("interrupted"), { once: true });
      }),
  };
  /** Waits until the call for this finding is open, and takes it. */
  const take = (name: string): Promise<(reply: Reply) => void> =>
    vi.waitFor(() => {
      const index = open.findIndex((call) => call.name === name);
      const [call] = index < 0 ? [] : open.splice(index, 1);
      if (call === undefined) throw new Error(`No open call for ${name}.`);
      return call.end;
    });
  return { engine, take };
};

/**
 * Starts `judge` for the named findings with two workers. The severity sets the order of the
 * calls, so the first name comes first. `roomForCalls` sets a cost limit in engine calls.
 */
const start = async (names: readonly string[], roomForCalls?: number) => {
  const loaded = makeLoaded(await makeProject(), { engine: { concurrency: 2 } });
  const store = openStore(loaded.dataDir, "security");
  const severities = ["high", "medium", "low"] as const;
  const output = makeOutput(
    names.map((name, index) =>
      makeFinding({ finding_id: name, severity: severities[index] ?? "low" }),
    ),
  );
  await store.writeJson(store.candidatesPath, output);
  await syncRecords(store, output, false);

  const user = new AbortController();
  const limit = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
  const started = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(started);

  const { engine, take } = manualEngine();
  const plan = async () => {
    const result = await judge(loaded, store, engine, { rejudge: false, dryRun: true });
    if (!result.ok) throw new Error(result.error.message);
    return result.data;
  };
  const usdPerCall = (await plan()).estimatedUsd / names.length;
  const ended: JudgeProgress[] = [];
  const run = judge(loaded, store, engine, {
    rejudge: false,
    dryRun: false,
    maxCostUsd: roomForCalls === undefined ? undefined : roomForCalls * usdPerCall,
    maxDurationMs: TIME_LIMIT_MS,
    signal: user.signal,
    onProgress: (event) => {
      if (event.type !== "plan") ended.push(event);
    },
  });
  return {
    store,
    engine,
    take,
    answer: async (name: string, reply: Reply): Promise<void> => (await take(name))(reply),
    /** Waits until `judge` handled the result of this many findings. */
    handled: (count: number) => vi.waitFor(() => expect(ended).toHaveLength(count)),
    /** The next record that `judge` writes waits for the returned function. */
    holdNextWrite: (): (() => void) => {
      const write = store.writeRecord;
      const release = new AbortController();
      vi.spyOn(store, "writeRecord").mockImplementationOnce(async (record) => {
        await once(release.signal, "abort");
        await write(record);
      });
      return () => release.abort();
    },
    /** Only the clock passes the limit. The signal fires later, as a late timer does. */
    passTimeLimit: () => clock.mockReturnValue(started + TIME_LIMIT_MS),
    stop: (stop: Stop): void => (stop === "Ctrl-C" ? user : limit).abort(),
    summary: async () => {
      const result = await run;
      if (!result.ok) throw new Error(result.error.message);
      return result.data;
    },
    /** How many findings the next `judge` assesses. */
    nextPlan: async (): Promise<number> => (await plan()).pending,
  };
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a stop after a rejected key", () => {
  it.each<Stop>(["Ctrl-C", "the time limit"])(
    "still ends as an error that names the key when %s stops the other call",
    async (stop) => {
      const run = await start(["a", "b"]);
      await run.answer("a", "engine_auth_failed");
      await run.handled(1);
      await run.take("b");
      run.stop(stop);

      expect(await run.summary()).toMatchObject({
        outcome: "error",
        fatal: { code: "engine_auth_failed" },
        pending: 2,
      });
    },
  );

  it.each([
    { call: "first", before: [] },
    { call: "confirmation", before: ["dismissed"] },
  ] as const)("starts no other call while it saves the rejected $call call", async ({ before }) => {
    const run = await start(["a", "b", "c"]);
    for (const reply of before) await run.answer("a", reply);
    const end = await run.take("a");
    const save = run.holdNextWrite();
    end("engine_auth_failed");
    await run.answer("b", "survivor");
    await run.handled(1);
    // The calls for `a`, and the one for `b`.
    expect(run.engine.calls).toBe(before.length + 2);

    save();
    expect(await run.summary()).toMatchObject({ outcome: "error", pending: 2 });
  });
});

describe("Ctrl-C after a cost limit", () => {
  it("ends as interrupted, because it stopped the call that was still open", async () => {
    // Each finding reserves two calls, so there is room for `a` and not for `b`.
    const run = await start(["a", "b"], 3);
    await run.take("a");
    run.stop("Ctrl-C");

    expect(await run.summary()).toMatchObject({ outcome: "interrupted", pending: 2 });
    expect(run.engine.calls).toBe(1);
  });
});

describe("the end of a run after the confirmation call of its last finding", () => {
  it.each([
    { second: "dismissed", outcome: "done", pending: 0, verdict: "dismissed" },
    { second: "survivor", outcome: "done", pending: 0, verdict: "needs-human-review" },
    { second: "engine_unavailable", outcome: "done", pending: 1, verdict: "needs-human-review" },
  ] as const)("is $outcome with $pending pending after $second", async (expected) => {
    const run = await start(["a"]);
    await run.answer("a", "dismissed");
    await run.answer("a", expected.second);

    const { outcome, pending } = await run.summary();
    expect({ outcome, pending }).toEqual({ outcome: expected.outcome, pending: expected.pending });
    expect(await run.nextPlan()).toBe(expected.pending);
    const [record] = (await run.store.readRecords()).records;
    expect(record?.decision?.verdict).toBe(expected.verdict);
  });

  it.each([
    { stop: "Ctrl-C", outcome: "interrupted" },
    { stop: "the time limit", outcome: "budget-exhausted" },
  ] as const)("is $outcome with 1 pending when $stop stops the call", async (expected) => {
    const run = await start(["a"]);
    await run.answer("a", "dismissed");
    await run.take("a");
    run.stop(expected.stop);

    const { outcome, pending } = await run.summary();
    expect({ outcome, pending }).toEqual({ outcome: expected.outcome, pending: 1 });
    expect(await run.nextPlan()).toBe(1);
    const [record] = (await run.store.readRecords()).records;
    expect(record?.decision).toMatchObject({
      verdict: "needs-human-review",
      rule: "dismissal-unconfirmed",
      reason: expect.stringContaining("an interruption stopped the second assessment"),
    });
  });

  it("is budget-exhausted with 1 pending when the time limit passes before the call", async () => {
    const run = await start(["a"]);
    const end = await run.take("a");
    run.passTimeLimit();
    end("dismissed");

    const { outcome, pending } = await run.summary();
    expect({ outcome, pending }).toEqual({ outcome: "budget-exhausted", pending: 1 });
    expect(run.engine.calls).toBe(1);
    expect(await run.nextPlan()).toBe(1);
  });
});

describe("the reported engine error", () => {
  it.each([
    { a: "engine_unavailable", b: "engine_auth_failed", reported: "engine_auth_failed" },
    { a: "engine_unavailable", b: "engine_out_of_credits", reported: "engine_out_of_credits" },
    { a: "engine_unavailable", b: "engine_circuit_open", reported: "engine_unavailable" },
    { a: "engine_auth_failed", b: "engine_circuit_open", reported: "engine_auth_failed" },
  ] as const)("is $reported after $a and then $b", async ({ a, b, reported }) => {
    const run = await start(["a", "b"]);
    await run.answer("a", a);
    await run.handled(1);
    await run.answer("b", b);

    expect(await run.summary()).toMatchObject({ outcome: "error", fatal: { code: reported } });
  });

  it("is a rejected key on a confirmation call after a failed first call", async () => {
    const run = await start(["a", "b"]);
    await run.answer("a", "engine_unavailable");
    await run.handled(1);
    await run.answer("b", "dismissed");
    await run.answer("b", "engine_auth_failed");

    expect(await run.summary()).toMatchObject({
      outcome: "error",
      fatal: { code: "engine_auth_failed" },
      pending: 2,
    });
  });
});

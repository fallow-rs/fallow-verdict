import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

import { invocationFor } from "../src/cli/args.ts";
import { recordSchema } from "../src/state/schema.ts";
import { openStore } from "../src/state/store.ts";
import { resolveFallowBinary } from "./helpers.ts";

const repo = fileURLToPath(new URL("../", import.meta.url));
const cli = path.join(repo, "bin/fallow-verdict.js");
const fallowBinary = resolveFallowBinary();

/** The body of a Jev response whose answers map to a dismissal. */
const DISMISSAL = JSON.stringify({
  model: "contract-test-model",
  answers: {
    attacker_controlled: { type: "noul", noul: 0.1 },
    reaches_sink: { type: "noul", noul: 0.2 },
    mitigated: { type: "noul", noul: 0.99 },
    exploitable: { type: "noul", noul: 0.01 },
    non_production: { type: "noul", noul: 0.01 },
    tampering: { type: "noul", noul: 0.01 },
    impact: {
      type: "score",
      score: 0,
      probabilities: { "0": 1, "1": 0, "2": 0, "3": 0 },
      confidence: 1,
    },
    fix_direction: {
      type: "choice",
      choice: "none",
      probabilities: { none: 1 },
      confidence: 1,
    },
  },
  usage: { input_tokens: 1000 },
});

const runCli = (
  root: string,
  args: string[],
): Promise<{ code: number; data: unknown; stderr: string }> =>
  new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [cli, ...args, "--cwd", root, "--format", "json"],
      {
        env: { ...process.env, TYPESAFE_API_KEY: "contract-test-key" },
      },
      (error, stdout, stderr) => {
        if (error !== null && typeof error.code !== "number") return reject(error);
        let data: unknown;
        try {
          data = JSON.parse(stdout) as unknown;
        } catch (cause) {
          return reject(cause);
        }
        resolve({ code: typeof error?.code === "number" ? error.code : 0, data, stderr });
      },
    );
  });

it.concurrent("runs the built CLI with real fallow, resumes, rejects stale verdicts and exposes provider failures", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "verdict-e2e-"));
  let calls = 0;
  let rejectRequests = false;
  const server = createServer((request, response) => {
    calls += 1;
    request.resume();
    response.setHeader("content-type", "application/json");
    if (rejectRequests) {
      response.writeHead(422).end(JSON.stringify({ error: "invalid request" }));
      return;
    }
    response.end(DISMISSAL);
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Missing server address");
    await cp(path.join(repo, "eval/corpus/src"), path.join(root, "src"), { recursive: true });
    await cp(path.join(repo, "eval/corpus/package.json"), path.join(root, "package.json"));
    await writeFile(
      path.join(root, "fallow-verdict.config.json"),
      JSON.stringify({
        fallow: { binary: fallowBinary },
        engine: { baseUrl: `http://127.0.0.1:${address.port}/v1` },
      }),
    );

    const first = await runCli(root, ["run"]);
    expect(first).toMatchObject({ code: 0, data: { summary: { pending: 0, errors: 0 } } });
    expect(calls).toBeGreaterThan(0);
    const initialCalls = calls;
    // Every candidate is dismissed, and each dismissal takes a confirmation call.
    const candidates = initialCalls / 2;
    expect(first).toMatchObject({ data: { summary: { candidates, dismissed: candidates } } });
    expect(await runCli(root, ["run"])).toMatchObject({ code: 0 });
    expect(calls).toBe(initialCalls);

    const source = path.join(root, "src/lookup.ts");
    await writeFile(source, `${await readFile(source, "utf8")}\n// Revision marker.\n`);
    expect(await runCli(root, ["report"])).toMatchObject({
      code: 2,
      data: { summary: { pending: 1 } },
    });
    const store = openStore(path.join(root, ".fallow-verdict"), "security");
    const changed = (await store.readRecords()).records.find(
      (record) => record.path === "src/lookup.ts",
    );
    expect(recordSchema.parse(changed)).toMatchObject({ status: "pending", decision: null });
    expect(calls).toBe(initialCalls);

    rejectRequests = true;
    expect(await runCli(root, ["judge"])).toMatchObject({ code: 2, data: { error: true } });
    expect(await runCli(root, ["report", "--fail-on", "off"])).toMatchObject({ code: 2 });
    rejectRequests = false;
    expect(await runCli(root, ["judge"])).toMatchObject({ code: 0 });
    expect(await runCli(root, ["report"])).toMatchObject({ code: 0 });
    expect(await runCli(root, ["run", "src/lookup.ts", "src/profile.ts"])).toMatchObject({
      code: 0,
      data: { summary: { candidates: 2, dismissed: 2, pending: 0 } },
    });
    expect(await runCli(root, ["run", "src", "other"])).toMatchObject({
      code: 0,
      data: { summary: { candidates, dismissed: candidates, pending: 0 } },
    });
    // `--limit` states how many findings this run assesses, and the others have a current verdict.
    const limited = await runCli(root, ["run", "--rejudge", "--limit", "1"]);
    expect(limited).toMatchObject({ code: 0, data: { summary: { pending: 0 }, actions: [] } });
    expect(limited.stderr).not.toContain("Assessment incomplete");
    // A cost limit stops the same run before its end.
    const stopped = await runCli(root, ["run", "--rejudge", "--max-cost-usd", "0.0000001"]);
    expect(stopped).toMatchObject({
      code: 2,
      data: { summary: { pending: 0 }, actions: [{ type: "judge" }] },
    });
    expect(stopped.stderr).toContain("Assessment limit reached");
    await rm(path.join(root, ".fallow-verdict/findings"), { recursive: true });
    expect(await runCli(root, ["report"])).toMatchObject({
      code: 2,
      data: { code: "state_corrupt" },
    });
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

/** The one corpus file of the confirmation tests. Fallow reports one finding in it. */
const ONE_FINDING = "src/lookup.ts";

/** Runs `body` in a corpus project. `respond` answers the Jev request with this number. */
const withJev = async (
  respond: (call: number, response: ServerResponse) => void,
  body: (root: string) => Promise<void>,
): Promise<void> => {
  const root = await mkdtemp(path.join(tmpdir(), "verdict-confirm-"));
  let calls = 0;
  const server = createServer((request, response) => {
    calls += 1;
    request.resume();
    response.setHeader("content-type", "application/json");
    respond(calls, response);
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Missing server address");
    await cp(path.join(repo, "eval/corpus/src"), path.join(root, "src"), { recursive: true });
    await cp(path.join(repo, "eval/corpus/package.json"), path.join(root, "package.json"));
    await writeFile(
      path.join(root, "fallow-verdict.config.json"),
      JSON.stringify({
        fallow: { binary: fallowBinary },
        engine: { baseUrl: `http://127.0.0.1:${address.port}/v1` },
      }),
    );
    await body(root);
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
};

it.concurrent("exits 2 and still writes the report when a confirmation call fails, then finishes the work", async () => {
  await withJev(
    (call, response) => {
      // The confirmation call of the first `run`, and the one of `judge`.
      if (call === 2 || call === 4)
        response.writeHead(422).end(JSON.stringify({ error: "invalid request" }));
      else response.end(DISMISSAL);
    },
    async (root) => {
      const first = await runCli(root, ["run", ONE_FINDING]);
      expect(first).toMatchObject({
        code: 2,
        data: { summary: { candidates: 1, needsHumanReview: 1, errors: 0 } },
      });
      expect(first.stderr).toContain("Assessment incomplete: 1 pending");
      const { actions } = first.data as { actions: { type: string }[] };
      expect(actions.map((action) => action.type)).toEqual(["judge", "check", "close"]);
      expect(await readFile(path.join(root, ".fallow-verdict/report.md"), "utf8")).toContain(
        ONE_FINDING,
      );
      // `report` assesses nothing: it shows the review verdict of the saved record.
      expect(await runCli(root, ["report"])).toMatchObject({
        code: 0,
        data: { summary: { needsHumanReview: 1 } },
      });

      const second = await runCli(root, ["judge"]);
      expect(second).toMatchObject({ code: 2, data: { outcome: "done", judged: 1, pending: 1 } });
      expect(second.stderr).toContain("Assessment incomplete: 1 pending");

      expect(await runCli(root, ["run", ONE_FINDING])).toMatchObject({
        code: 0,
        data: { summary: { candidates: 1, dismissed: 1 }, actions: [] },
      });
    },
  );
}, 30_000);

it.concurrent("exits 130 when Ctrl-C stops the last confirmation call", async () => {
  let command: ChildProcess | undefined;
  await withJev(
    (call, response) => {
      if (call === 1) response.end(DISMISSAL);
      else command?.kill("SIGINT");
    },
    async (root) => {
      command = spawn(process.execPath, [cli, "run", ONE_FINDING, "--cwd", root, "--quiet"], {
        env: { ...process.env, TYPESAFE_API_KEY: "contract-test-key" },
        stdio: "ignore",
      });
      expect(await once(command, "exit")).toEqual([130, null]);
    },
  );
}, 30_000);

it.concurrent("gives the exit code 130 in the JSON error when Ctrl-C stops check", async () => {
  let command: ChildProcess | undefined;
  await withJev(
    () => command?.kill("SIGINT"),
    async (root) => {
      const args = [cli, "check", ONE_FINDING, "--cwd", root, "--format", "json"];
      const check = spawn(process.execPath, args, {
        env: { ...process.env, TYPESAFE_API_KEY: "contract-test-key" },
        stdio: ["ignore", "pipe", "ignore"],
      });
      command = check;
      const [output, exit] = await Promise.all([text(check.stdout), once(check, "close")]);
      expect(exit).toEqual([130, null]);
      expect(JSON.parse(output)).toMatchObject({ code: "interrupted", exit_code: 130 });
    },
  );
}, 30_000);

/** State files with run-specific values removed, so two runs can be compared. */
const normalizedState = async (dataDir: string): Promise<Record<string, unknown>> => {
  const state: Record<string, unknown> = {};
  const entries = await readdir(dataDir, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    state[path.relative(dataDir, file)] = JSON.parse(await readFile(file, "utf8"), (key, value) =>
      key === "elapsed_ms" ||
      key === "analysis_run_id" ||
      key === "firstSeenAt" ||
      key === "lastSeenAt"
        ? null
        : value,
    ) as unknown;
  }
  return state;
};

it.concurrent("gives the same output and state for run --dry-run with and without --kind security", async () => {
  const results = [];
  for (const args of [
    ["run", "--dry-run"],
    ["run", "--kind", "security", "--dry-run"],
  ]) {
    const root = await mkdtemp(path.join(tmpdir(), "verdict-e2e-kind-"));
    try {
      await cp(path.join(repo, "eval/corpus/src"), path.join(root, "src"), { recursive: true });
      await cp(path.join(repo, "eval/corpus/package.json"), path.join(root, "package.json"));
      await writeFile(
        path.join(root, "fallow-verdict.config.json"),
        JSON.stringify({ fallow: { binary: fallowBinary } }),
      );
      const result = await runCli(root, args);
      // The actions repeat the arguments and the temporary directory, so they differ on purpose.
      const {
        runId: _runId,
        actions,
        ...output
      } = result.data as { runId: string; actions: { command: string }[] };
      expect(actions.map((action) => action.command)).toEqual([
        `${invocationFor(process.env)} ${args.filter((arg) => arg !== "--dry-run").join(" ")} --cwd ${root} --format json`,
      ]);
      results.push({
        code: result.code,
        output,
        state: await normalizedState(path.join(root, ".fallow-verdict")),
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  const [plain, explicit] = results;
  expect(plain?.code).toBe(0);
  expect(Object.keys(plain?.state ?? {})).toContain("candidates.json");
  expect(explicit).toEqual(plain);
}, 30_000);

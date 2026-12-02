import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import {
  REFACTOR_CASES_SCHEMA,
  refactorCasesSchema,
  type LocalRefactorCase,
  type RefactorCase,
} from "../src/eval/refactor-cases.ts";
import { fromPrototypeSignals, prototypeSignalsSchema } from "../src/fallow/cleared-complexity.ts";
import { sha256 } from "../src/util/hash.ts";

/**
 * Maintains the refactor evaluation set. The set holds references to public repositories, not
 * their source text. Usage:
 *
 *   node scripts/refactor-cases.ts import --research <dir>
 *     Reads the research data of fallow-rs/fallow#5247 and writes `eval/refactor/cases.json`.
 *   node scripts/refactor-cases.ts fetch [--research <dir>] [--out <dir>]
 *     Builds the local packets. A file of a repository comes from GitHub. A refactor that a
 *     coding agent made exists only in the research data, so it needs `--research`.
 */
const root = fileURLToPath(new URL("../", import.meta.url));
const CASES_FILE = path.join(root, "eval/refactor/cases.json");
const COGNITIVE_LIMIT = 15;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { research: { type: "string" }, out: { type: "string" } },
});
const [command] = positionals;

type Unit = { key: string; name: string; named: boolean; start: number; end: number };
type Analysis = { units: Unit[] };
type Analyze = (file: string, source: string) => Analysis;
type KeyItem = {
  jid: string;
  source: string;
  repo: string;
  sha?: string;
  path: string;
  target: string;
  before: string;
  after: string;
};
type JoinedRow = { jid: string; scores: number[]; sig: unknown };

const SETS = [
  { split: "development", key: "key/key.json", joined: "out/key-joined.json", repos: "repos" },
  { split: "holdout", key: "key/key3.json", joined: "out/key3-joined.json", repos: "repos2" },
] as const;
type CaseSet = (typeof SETS)[number];

const readJson = async (file: string): Promise<unknown> =>
  JSON.parse(await readFile(file, "utf8")) as unknown;

const git = (repo: string, args: string[]): string =>
  execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 1 << 28 });

const required = <T>(value: T | undefined, message: string): T => {
  if (value === undefined) throw new Error(message);
  return value;
};

const readKey = async (file: string): Promise<Map<string, KeyItem>> => {
  const raw = (await readJson(file)) as KeyItem[] | { items: KeyItem[] };
  return new Map((Array.isArray(raw) ? raw : raw.items).map((item) => [item.jid, item]));
};

/** Units with a name that is unique in the file, as the research prototype selects them. */
const uniqueUnits = (analysis: Analysis): Map<string, Unit> => {
  const named = analysis.units.filter((unit) => unit.named);
  const count = new Map<string, number>();
  for (const unit of named) count.set(unit.key, (count.get(unit.key) ?? 0) + 1);
  return new Map(named.filter((unit) => count.get(unit.key) === 1).map((unit) => [unit.key, unit]));
};

/** Reads both files of a case and proves that they are the revisions that the case names. */
const readRevisions = async (
  research: string,
  repo: string,
  item: KeyItem,
): Promise<{ commit: string; before: string; after: string }> => {
  const before = await readFile(path.join(research, item.before), "utf8");
  const after = await readFile(path.join(research, item.after), "utf8");
  const commit = git(repo, ["rev-parse", item.sha === undefined ? "HEAD" : `${item.sha}~1`]).trim();
  if (git(repo, ["show", `${commit}:${item.path}`]) !== before)
    throw new Error(`${item.jid}: the file before the change is not ${commit}:${item.path}.`);
  if (item.sha !== undefined && git(repo, ["show", `${item.sha}:${item.path}`]) !== after)
    throw new Error(`${item.jid}: the file after the change is not ${item.sha}:${item.path}.`);
  return { commit, before, after };
};

const toCase = async (
  research: string,
  analyze: Analyze,
  set: CaseSet,
  item: KeyItem,
  row: JoinedRow,
): Promise<RefactorCase> => {
  const repo = path.join(research, set.repos, item.repo);
  const { commit, before, after } = await readRevisions(research, repo, item);
  const signals = prototypeSignalsSchema.parse(row.sig);
  const beforeUnits = uniqueUnits(analyze(item.path, before));
  const afterUnits = uniqueUnits(analyze(item.path, after));
  const missing = `${row.jid}: ${item.target} is not in both files.`;
  const beforeUnit = required(beforeUnits.get(item.target), missing);
  const afterUnit = required(afterUnits.get(item.target), missing);
  const helperUnits = signals.helperRows.map((helper) =>
    required(
      [...afterUnits.values()].find(
        (unit) => unit.name === helper.name && !beforeUnits.has(unit.key),
      ),
      `${row.jid}: helper ${helper.name} is not found.`,
    ),
  );
  const origin = git(repo, ["remote", "get-url", "origin"]).trim();
  return {
    id: row.jid,
    split: set.split,
    arm: item.source,
    repository: origin.replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, ""),
    commit,
    change_commit: item.sha ?? null,
    path: item.path,
    function: item.target,
    before: { sha256: sha256(before), start: beforeUnit.start, end: beforeUnit.end },
    after: { sha256: sha256(after), start: afterUnit.start, end: afterUnit.end },
    // A helper inside the function is already part of the function text.
    helpers: helperUnits
      .filter((unit) => unit.start < afterUnit.start || unit.end > afterUnit.end)
      .map((unit) => ({ name: unit.name, start: unit.start, end: unit.end })),
    facts: fromPrototypeSignals(item.path, signals),
    cleared:
      signals.before.cog > COGNITIVE_LIMIT &&
      signals.after.cog <= COGNITIVE_LIMIT &&
      signals.helperRows.length > 0,
    scores: row.scores,
  };
};

const importCases = async (research: string): Promise<void> => {
  const { analyze } = (await import(
    pathToFileURL(path.join(research, "tool/analyze.mjs")).href
  )) as { analyze: Analyze };
  const cases: RefactorCase[] = [];
  for (const set of SETS) {
    const items = await readKey(path.join(research, set.key));
    const rows = (await readJson(path.join(research, set.joined))) as JoinedRow[];
    for (const row of rows) {
      const item = required(items.get(row.jid), `No key for ${row.jid}.`);
      cases.push(await toCase(research, analyze, set, item, row));
    }
  }
  const document = refactorCasesSchema.parse({
    schema_version: REFACTOR_CASES_SCHEMA,
    cognitive_limit: COGNITIVE_LIMIT,
    cases,
  });
  await mkdir(path.dirname(CASES_FILE), { recursive: true });
  await writeFile(CASES_FILE, `${JSON.stringify(document, null, 2)}\n`);
  console.log(`Wrote ${cases.length} cases to ${path.relative(root, CASES_FILE)}.`);
};

const fetchText = async (repository: string, commit: string, file: string): Promise<string> => {
  const url = `https://raw.githubusercontent.com/${repository}/${commit}/${file
    .split("/")
    .map(encodeURIComponent)
    .join("/")}`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`GET ${url} gave HTTP ${response.status}.`);
  return response.text();
};

type Revisions = { before: string; after: string };

/**
 * The files of one case, or null for a refactor of a coding agent without the research data.
 * With the research data, each file is a local copy and needs no network.
 */
const readCaseFiles = async (
  entry: RefactorCase,
  research: string | undefined,
  item: KeyItem | undefined,
): Promise<Revisions | null> => {
  if (research !== undefined && item !== undefined)
    return {
      before: await readFile(path.join(research, item.before), "utf8"),
      after: await readFile(path.join(research, item.after), "utf8"),
    };
  if (entry.change_commit === null) return null;
  return {
    before: await fetchText(entry.repository, entry.commit, entry.path),
    after: await fetchText(entry.repository, entry.change_commit, entry.path),
  };
};

const toLocal = (entry: RefactorCase, files: Revisions): LocalRefactorCase => {
  if (sha256(files.before) !== entry.before.sha256 || sha256(files.after) !== entry.after.sha256)
    throw new Error(`${entry.id}: a file does not match the digest of the case.`);
  return {
    id: entry.id,
    facts: entry.facts,
    before: files.before.slice(entry.before.start, entry.before.end),
    after: files.after.slice(entry.after.start, entry.after.end),
    helpers: entry.helpers.map((helper) => ({
      name: helper.name,
      source: files.after.slice(helper.start, helper.end),
    })),
  };
};

const fetchCases = async (research: string | undefined, out: string): Promise<void> => {
  const { cases } = refactorCasesSchema.parse(await readJson(CASES_FILE));
  const keys =
    research === undefined
      ? []
      : await Promise.all(SETS.map((set) => readKey(path.join(research, set.key))));
  const items = new Map(keys.flatMap((key) => [...key]));
  await mkdir(out, { recursive: true });
  const skipped: string[] = [];
  for (const entry of cases) {
    const files = await readCaseFiles(entry, research, items.get(entry.id));
    if (files === null) {
      skipped.push(entry.id);
      continue;
    }
    const local = toLocal(entry, files);
    await writeFile(path.join(out, `${entry.id}.json`), `${JSON.stringify(local, null, 2)}\n`);
  }
  console.log(`Wrote ${cases.length - skipped.length} packets to ${out}.`);
  if (skipped.length > 0)
    console.log(
      `Skipped ${skipped.length} cases of a coding agent. Their files are in the research data only: pass --research <dir>.`,
    );
};

const out = path.resolve(values.out ?? path.join(root, "eval/refactor/local"));
if (command === "import" && values.research !== undefined)
  await importCases(path.resolve(values.research));
else if (command === "fetch")
  await fetchCases(values.research === undefined ? undefined : path.resolve(values.research), out);
else {
  console.error(
    "Usage: node scripts/refactor-cases.ts import --research <dir> | fetch [--research <dir>] [--out <dir>]",
  );
  process.exit(2);
}

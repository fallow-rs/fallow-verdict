import type { ClearedComplexity } from "../fallow/cleared-complexity.ts";
import { canonicalJson, sha256 } from "../util/hash.ts";
import { estimateTokens } from "../util/tokens.ts";

/** The source text of one cleared finding: the function on both revisions and its new helpers. */
export type RefactorSource = {
  before: string;
  after: string;
  /** New helpers that are defined outside the function. */
  helpers: readonly { name: string; source: string }[];
};

type PacketHelper = {
  name: string;
  /** Null when the helper is defined inside `after.source`. */
  source: string | null;
  parameters: number;
  call_sites: number;
  writes_to_argument: boolean;
  writes_to_outer_binding: boolean;
  status_code_return: boolean;
};

/**
 * The engine state. It holds the code and the per-helper facts of Fallow. It holds no complexity
 * score, no total and no flag, because each of them hints at the answer.
 */
export type RefactorPacket = {
  kind: "refactor";
  function: { name: string; path: string };
  before: { source: string };
  after: { source: string };
  new_helpers: PacketHelper[];
  omissions: string[];
};

export type BuiltRefactor = {
  fingerprint: string;
  stateTokens: number;
  packet: RefactorPacket;
  truncated: boolean;
};

/** Builds the packet of one cleared finding. Pure: the same input gives the same fingerprint. */
export const buildRefactorPacket = (
  facts: ClearedComplexity,
  source: RefactorSource,
  maxStateTokens: number,
): BuiltRefactor => {
  const sources = new Map(source.helpers.map((helper) => [helper.name, helper.source]));
  const packet: RefactorPacket = {
    kind: "refactor",
    function: { name: facts.name, path: facts.path },
    before: { source: source.before },
    after: { source: source.after },
    new_helpers: facts.new_helpers.map((helper) => ({
      name: helper.name,
      source: sources.get(helper.name) ?? null,
      parameters: helper.parameters,
      call_sites: helper.call_sites,
      writes_to_argument: helper.writes_to_argument,
      writes_to_outer_binding: helper.writes_to_outer_binding,
      status_code_return: helper.status_code_return,
    })),
    omissions: [],
  };
  const stateTokens = estimateTokens(packet);
  // A cut function cannot be judged, so the packet is not cut: the policy sends it to a person.
  const truncated = stateTokens > maxStateTokens;
  if (truncated) packet.omissions.push("The packet is over the token budget.");
  return { fingerprint: sha256(canonicalJson(packet)), stateTokens, packet, truncated };
};

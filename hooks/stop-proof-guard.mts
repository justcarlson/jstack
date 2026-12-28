import { Match, Predicate } from "effect"
import { join } from "node:path"
import { existsSync } from "node:fs"
import { attempt, read, parse, proc, load, str, array, type Doc } from "../src/cli.mts"
import { treeHash } from "../src/tree.mts"
type Verdict = { readonly _tag: "Block"; reason: string } | { readonly _tag: "Allow" }
function check(p: Doc): Verdict {
  const allow = { _tag: "Allow" } as const
  if (
    p.continuationActive === true ||
    p.stop_hook_active === true ||
    process.env.JSTACK_HUMAN_BREAK_GLASS === "1" ||
    (str(p.terminationReason) && p.terminationReason !== "NO_TOOL_CALL")
  )
    return allow
  const cwd = str(p.cwd) || str(array(p.workspacePaths)[0]) || process.cwd()
  const git = (flag: string) => proc(["git", "rev-parse", flag], cwd, { timeout: 10000 }).stdout.trim()
  const top = git("--show-toplevel"),
    file = join(top, ".proof/pack.json")
  if (!top || !existsSync(file)) return allow
  const branch = proc(["git", "rev-parse", "--abbrev-ref", "HEAD"], cwd).stdout.trim()
  if (["", "HEAD", "main", "master"].includes(branch)) return allow
  const head = git("HEAD")
  if (!head) return allow
  const packet = attempt(() => load(file)),
    sha = str(packet?.verified_head_sha).trim().toLowerCase()
  if (sha.length < 7 || !head.startsWith(sha))
    return {
      _tag: "Block",
      reason: `The proof packet is not verified at HEAD ${head.slice(0, 12)} (verified_head_sha ${sha.slice(0, 12) || "none"}). Run proof-pack.mjs verify on this head.`,
    }
  if (packet?.verified_tree_hash && treeHash(top) !== packet.verified_tree_hash)
    return { _tag: "Block", reason: "Tracked files changed. Run proof-pack.mjs verify again." }
  return allow
}
const payload = attempt(() => parse(read(0)))
if (Predicate.isObject(payload)) {
  const ag =
    !("stop_hook_active" in payload) &&
    [
      "conversationId",
      "hookEventName",
      "workspacePaths",
      "continuationActive",
      "terminationReason",
      "executionNum",
    ].some((k) => k in payload)
  Match.value(check(payload)).pipe(
    Match.tag("Allow", () => {
      if (ag) console.log('{"decision":"allow"}')
    }),
    Match.tag("Block", ({ reason }) =>
      console.log(JSON.stringify({ decision: ag ? "continue" : "block", reason })),
    ),
    Match.exhaustive,
  )
}

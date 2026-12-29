import { join } from "node:path"
import { existsSync } from "node:fs"
import { attempt, proc, load, str, array, type Doc } from "./cli.mts"
import { treeHash } from "./tree.mts"

export function stopReason(p: Doc, env: NodeJS.ProcessEnv) {
  if (
    p.continuationActive === true ||
    p.stop_hook_active === true ||
    env.JSTACK_HUMAN_BREAK_GLASS === "1" ||
    (str(p.terminationReason) && p.terminationReason !== "NO_TOOL_CALL")
  )
    return
  const cwd = str(p.cwd) || str(array(p.workspacePaths)[0]) || process.cwd()
  const git = (...args: string[]) => proc(["git", ...args], cwd, { timeout: 10000 }).stdout.trim()
  const top = git("rev-parse", "--show-toplevel")
  if (!top) return
  const branch = git("branch", "--show-current")
  if (["", "main", "master"].includes(branch)) return
  const head = git("rev-parse", "--verify", "HEAD")
  if (!head) return
  const file = join(top, ".proof/pack.json")
  if (!existsSync(file)) {
    const base = [env.JSTACK_BASE_REF, "origin/HEAD", "origin/main", "origin/master", "main", "master"].find(
      (ref) => ref && git("rev-parse", "--verify", "--quiet", ref + "^{commit}"),
    )
    if (!base || git("rev-list", "--count", base + "..HEAD") === "0") return
    return "This branch has commits without a proof packet. Verify proof or record a partial or blocked handoff."
  }
  const packet = attempt(() => load(file))
  if (packet?.status === "partial" || packet?.status === "blocked") return
  if (!/^[0-9a-f]{40}$/.test(head) || packet?.verified_head_sha !== head)
    return "The proof packet is not verified at HEAD " + head.slice(0, 12) + ". Run jstack gate proof verify."
  if (!str(packet.verified_tree_hash) || treeHash(top) !== packet.verified_tree_hash)
    return "Tracked files changed or the tree hash is missing. Run jstack gate proof verify again."
}

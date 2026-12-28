import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
export function treeHash(cwd: string) {
  const hash = createHash("sha256")
  const flags = ["HEAD", "--binary", "--no-ext-diff", "--no-color", "--no-renames"]
  for (const argv of [
    ["diff", ...flags],
    ["diff", "--cached", ...flags],
    ["status", "--porcelain", "--untracked-files=no"],
  ]) {
    const result = spawnSync("git", [...argv, "--", ":/", ":(top,exclude).proof"], {
      cwd,
      timeout: 30000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      maxBuffer: 128 * 1024 * 1024,
    })
    if (result.status !== 0) return
    hash
      .update(argv[0]! + "\0")
      .update(result.stdout)
      .update("\0")
  }
  return hash.digest("hex")
}

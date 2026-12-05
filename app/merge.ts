import { Effect } from "effect"
import { GitHubGateway } from "./github"
import { ProofVerifier } from "./proof"
import { EpicStore } from "./store"

/**
 * The only path to a merge. It checks the live head, proves that exact head, and needs a human
 * gate cleared for this task, PR and head. The gate is single-use. Each failure stops before `GitHubGateway.merge` runs.
 */
export const mergeWavePr = Effect.fn("jstack.mergeWavePr")(function* (input: {
  readonly repo: string
  readonly prNumber: number
  readonly taskId: string
  readonly decisionId: string
}) {
  const store = yield* EpicStore
  const verifier = yield* ProofVerifier
  const github = yield* GitHubGateway
  const head = yield* github.headSha(input.repo, input.prNumber)
  const proof = yield* verifier.verify(input.taskId, head)
  const gate = yield* store.clearGate(input.decisionId, input.taskId, {
    repo: input.repo,
    prNumber: input.prNumber,
    headSha: head,
  })
  const merged = yield* github.merge(input.repo, input.prNumber, proof, gate)
  const mergedAt = yield* store.stamp
  yield* store.recordMerge({ taskId: input.taskId, decisionId: input.decisionId, mergedAt })
  return { merged: true, sha: merged.sha, mergedAt }
})

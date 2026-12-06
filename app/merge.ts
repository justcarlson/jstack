import { Effect, Option } from "effect"
import { PrBabysitter, type WatchOutcome } from "./babysit"
import type { GitHubError } from "./errors"
import { GitHubGateway, type PolicyCheck } from "./github"
import { clearByPolicy, mergeBlockers, type PolicyClearance, requiredCheckState } from "./policy"
import { ProofVerifier, type VerifiedProof } from "./proof"
import type { MergeOutcome } from "./schema"
import { EpicStore } from "./store"

/** GitHub's own "not mergeable right now" answers: wait and retry instead of failing. */
const isRetryable = (status: number): boolean => status === 405 || status === 409

const outcome = (watch: WatchOutcome, over: Partial<MergeOutcome>): MergeOutcome => ({
  status: "blocked",
  merged: false,
  repo: watch.repo,
  prNumber: watch.prNumber,
  headSha: watch.headSha,
  tier: watch.classification.tier,
  prUrl: `https://github.com/${watch.repo}/pull/${watch.prNumber}`,
  sha: null,
  mergedAt: null,
  reasons: [],
  nextAction: "",
  threads: [],
  ...over,
})

type Attempt =
  | { readonly kind: "merged"; readonly sha: string }
  | { readonly kind: "refused"; readonly error: GitHubError }

/**
 * The only path to a merge. It re-reads the live PR, classifies its risk tier, and then:
 * Tier 0/1 merge on a verified proof for the live head, green required CI, no standing
 * `changes_requested` and no open threads (where the repo needs them). Tier 2 never merges here:
 * it returns `requires_human_merge`, and a repo admin merges natively in GitHub. `squashMerge`
 * takes only a `PolicyClearance`, which is never minted for Tier 2. Each failure stops before it runs.
 */
export const mergeGuarded = Effect.fn("jstack.mergeGuarded")(function* (input: {
  readonly repo: string
  readonly prNumber: number
  readonly taskId?: string | undefined
}) {
  const store = yield* EpicStore
  const verifier = yield* ProofVerifier
  const github = yield* GitHubGateway
  const babysitter = yield* PrBabysitter
  const { repo, prNumber } = input

  const watch = yield* babysitter.watch({ repo, prNumber, taskId: input.taskId, refresh: true })
  const head = watch.headSha
  const rule = watch.rule

  const post = (check: PolicyCheck) =>
    github.postPolicyCheck(repo, head, check).pipe(Effect.orElseSucceed(() => undefined))

  const markMerged = Effect.fn("jstack.markMerged")(function* (taskId: string | undefined | null, mergedAt: string) {
    yield* store.run("UPDATE pr_watches SET state = 'merged', updated_at = ? WHERE repo = ? AND pr_number = ?", mergedAt, repo, prNumber)
    if (taskId !== undefined && taskId !== null) {
      yield* store.run("UPDATE tasks SET status = 'merged', updated_at = ? WHERE id = ?", mergedAt, taskId)
    }
  })

  const squash = (proof: VerifiedProof, clearance: PolicyClearance) =>
    github.squashMerge(repo, prNumber, proof, clearance).pipe(
      Effect.map((merged): Attempt => ({ kind: "merged", sha: merged.sha })),
      Effect.catchTag("GitHubError", (error) => Effect.succeed<Attempt>({ kind: "refused", error })),
    )

  if (watch.pull.merged || watch.pull.state === "closed") {
    return outcome(watch, { reasons: ["the PR is already finished"], nextAction: "none: the PR is finished" })
  }

  if (watch.pull.draft) {
    return outcome(watch, { reasons: ["the PR is a draft"], nextAction: "mark the PR ready for review, then call merge_guarded" })
  }

  // Tier 2 is never merged by an agent. Its check says so, and a repo admin merges in GitHub.
  if (watch.classification.tier === 2) {
    const prUrl = `https://github.com/${repo}/pull/${prNumber}`
    return outcome(watch, {
      status: "requires_human_merge",
      reasons: watch.classification.reasons,
      nextAction: `Tier 2 requires a human merge natively in GitHub: ${prUrl}`,
    })
  }

  // A strict repo needs the head current with the base. A fresh head voids every proof and gate.
  if (rule?.strict === true && watch.pull.mergeableState === "behind") {
    yield* github.updateBranch(repo, prNumber, head)
    return outcome(watch, {
      status: "updating_branch",
      reasons: ["the branch is behind its base"],
      nextAction: "wait for the new head and its checks, prove it again, then call merge_guarded",
    })
  }
  if (rule?.requireConversationResolution === true && watch.signals.threadsUnresolved > 0) {
    const threads = yield* github.listUnresolvedReviewThreads(repo, prNumber)
    return outcome(watch, {
      reasons: [`${threads.length} review thread(s) are unresolved`],
      nextAction: "resolve every open review thread, then call merge_guarded",
      threads: threads.map((t) => ({ id: t.id, path: t.path, line: t.line, body: t.body })),
    })
  }

  const proofOf = verifier.verify(repo, prNumber, head).pipe(
    Effect.map((proof) => ({ proof, why: "" })),
    Effect.catchTag("ProofMissingError", (error) => Effect.succeed({ proof: undefined, why: error.message })),
    Effect.catchTag("ProofShaMismatchError", (error) => Effect.succeed({ proof: undefined, why: error.message })),
  )

  // Tier 0 and 1: the policy clears the merge, no human needed.
  if (rule === undefined) {
    return outcome(watch, { reasons: ["no required-check rule for this repo"], nextAction: "a human decides this merge" })
  }
  const held = yield* proofOf
  if (held.proof === undefined) {
    return outcome(watch, { reasons: [held.why], nextAction: "call submit_proof for this head, then call merge_guarded" })
  }
  const cleared = clearByPolicy({ tier: watch.classification.tier, proof: held.proof, rule, signals: watch.signals })
  if (Option.isNone(cleared)) {
    const reasons = mergeBlockers({ rule, signals: watch.signals })
    const pending = requiredCheckState(rule, watch.signals.checks) === "pending"
    return outcome(watch, {
      status: pending ? "waiting" : "blocked",
      reasons,
      nextAction: pending ? `wait for the ${rule.check ?? "CI"} check, then call merge_guarded` : "fix the blockers, then call merge_guarded",
    })
  }
  yield* post({
    state: "success",
    title: `Tier ${watch.classification.tier}: proof, checks and reviews pass`,
    summary: `Proof ${held.proof.packetId} covers ${head.slice(0, 7)}.`,
  })
  const attempt = yield* squash(held.proof, cleared.value)
  if (attempt.kind === "refused") {
    if (!isRetryable(attempt.error.status)) return yield* attempt.error
    return outcome(watch, {
      status: "waiting",
      reasons: [attempt.error.message],
      nextAction: "GitHub is not ready to merge; wait for its checks, then call merge_guarded",
    })
  }
  const mergedAt = yield* store.stamp
  yield* markMerged(input.taskId ?? watch.taskId, mergedAt)
  return outcome(watch, { status: "merged", merged: true, sha: attempt.sha, mergedAt, nextAction: "none: merged" })
})

/** Webhook path: apply the event. A merge happens only when an agent calls `merge_guarded`. */
export const ingestAndMerge = Effect.fn("jstack.ingestAndMerge")(function* (input: {
  readonly event: string
  readonly body: string
  readonly signature: string | undefined
  readonly secret: string
}) {
  const babysitter = yield* PrBabysitter
  return yield* babysitter.ingest(input)
})

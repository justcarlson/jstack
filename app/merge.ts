import { Effect, Option } from "effect"
import { type IngestOutcome, PrBabysitter, type WatchOutcome } from "./babysit"
import { type GitHubError, InvalidInputError } from "./errors"
import { GitHubGateway, type PolicyCheck } from "./github"
import { clearByPolicy, mergeBlockers, requiredCheckState, reviewState } from "./policy"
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
  decisionId: null,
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
 * `changes_requested` and no open threads (where the repo needs them); Tier 2 also needs a human
 * gate cleared for this exact head. Each failure stops before `squashMerge` runs.
 */
export const mergeGuarded = Effect.fn("jstack.mergeGuarded")(function* (input: {
  readonly repo: string
  readonly prNumber: number
  readonly taskId?: string | undefined
  readonly decisionId?: string | undefined
}) {
  const store = yield* EpicStore
  const verifier = yield* ProofVerifier
  const github = yield* GitHubGateway
  const babysitter = yield* PrBabysitter
  const { repo, prNumber } = input

  const watch = yield* babysitter.watch({ repo, prNumber, taskId: input.taskId, refresh: true })
  const head = watch.headSha
  const binding = { repo, prNumber, headSha: head, baseRef: watch.pull.baseRef }
  const rule = watch.rule

  const post = (check: PolicyCheck) =>
    github.postPolicyCheck(repo, head, check).pipe(Effect.orElseSucceed(() => undefined))

  const markMerged = Effect.fn("jstack.markMerged")(function* (taskId: string | undefined | null, mergedAt: string) {
    yield* store.run("UPDATE pr_watches SET state = 'merged', updated_at = ? WHERE repo = ? AND pr_number = ?", mergedAt, repo, prNumber)
    if (taskId !== undefined && taskId !== null) {
      yield* store.run("UPDATE tasks SET status = 'merged', updated_at = ? WHERE id = ?", mergedAt, taskId)
    }
  })

  const squash = (proof: VerifiedProof, clearance: Parameters<GitHubGateway["Service"]["squashMerge"]>[3]) =>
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

  if (watch.classification.tier === 2) {
    const gate = yield* store.mergeDecision(binding)
    if (gate === undefined) {
      const decisionId = yield* store.openTierGate({ binding, tier: 2, paths: watch.classification.paths, taskId: input.taskId ?? null })
      return outcome(watch, {
        status: "pending_gate",
        decisionId,
        reasons: watch.classification.reasons,
        nextAction: "a human must approve this head with resolve_gate",
      })
    }
    if (input.decisionId !== undefined && input.decisionId !== gate.id) {
      return yield* new InvalidInputError({ message: `decision ${input.decisionId} is not the gate for ${head}` })
    }
    if (gate.status !== "cleared") {
      return outcome(watch, {
        status: "pending_gate",
        decisionId: gate.id,
        reasons: watch.classification.reasons,
        nextAction: "a human must approve this head with resolve_gate",
      })
    }
    const held = yield* proofOf
    if (held.proof === undefined) {
      return outcome(watch, {
        decisionId: gate.id,
        reasons: [held.why],
        nextAction: "the gate is cleared; call submit_proof for this head, then call merge_guarded",
      })
    }
    const ci = rule === undefined ? "success" : requiredCheckState(rule, watch.signals.checks)
    const blockers =
      rule === undefined
        ? reviewState(watch.signals.reviews) === "changes_requested" ? ["a reviewer requested changes"] : []
        : mergeBlockers({ rule, signals: watch.signals })
    if (ci === "pending") {
      yield* store.setAutoMerge(gate.id, true)
      return outcome(watch, {
        status: "waiting",
        decisionId: gate.id,
        reasons: blockers,
        nextAction: "approved: the merge completes when the required check turns green",
      })
    }
    if (blockers.length > 0) {
      yield* store.setAutoMerge(gate.id, false)
      return outcome(watch, { decisionId: gate.id, reasons: blockers, nextAction: "fix the blockers, then call merge_guarded" })
    }
    const clearance = yield* store.clearGate(gate.id, binding)
    yield* post({ state: "success", title: "Tier 2: a human approved this head", summary: `Approved by ${gate.clearedBy ?? "a human"} for ${head.slice(0, 7)}.` })
    const attempt = yield* squash(held.proof, clearance)
    if (attempt.kind === "refused") {
      if (!isRetryable(attempt.error.status)) return yield* attempt.error
      yield* store.setAutoMerge(gate.id, true)
      return outcome(watch, {
        status: "waiting",
        decisionId: gate.id,
        reasons: [attempt.error.message],
        nextAction: "GitHub is not ready to merge; the merge completes when the required check turns green",
      })
    }
    const mergedAt = yield* store.stamp
    yield* store.recordMerge({ taskId: gate.taskId ?? input.taskId ?? null, decisionId: gate.id, mergedAt })
    yield* markMerged(null, mergedAt)
    return outcome(watch, { status: "merged", merged: true, decisionId: gate.id, sha: attempt.sha, mergedAt, nextAction: "none: merged" })
  }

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
      nextAction: pending ? `wait for the ${rule.check} check, then call merge_guarded` : "fix the blockers, then call merge_guarded",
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

/**
 * A human's answer to a gate. A merge gate binds to one PR head: if the head moved, the answer is
 * refused. `cleared` records the clearance and then tries the merge; `denied` leaves the PR blocked.
 */
export const resolveGateFlow = Effect.fn("jstack.resolveGateFlow")(function* (input: {
  readonly decisionId: string
  readonly outcome: "cleared" | "denied"
  readonly note: string
  readonly clearedBy: string
  readonly allowWithoutProof: boolean
}) {
  const store = yield* EpicStore
  const github = yield* GitHubGateway
  const verifier = yield* ProofVerifier
  const found = yield* store.decision(input.decisionId)
  const { repo, prNumber, headSha } = found
  if (found.kind !== "merge" || repo === null || prNumber === null || headSha === null) {
    const resolved = yield* store.resolveGate(input.decisionId, input.outcome, input.note, input.clearedBy)
    return { ...resolved } as { readonly decisionId: string; readonly status: string; readonly merge?: MergeOutcome }
  }
  if (input.outcome === "denied") {
    const resolved = yield* store.resolveGate(input.decisionId, "denied", input.note, input.clearedBy)
    yield* github
      .postPolicyCheck(repo, headSha, { state: "action_required", title: "Tier 2: a human denied this merge", summary: input.note })
      .pipe(Effect.orElseSucceed(() => undefined))
    return { ...resolved } as { readonly decisionId: string; readonly status: string; readonly merge?: MergeOutcome }
  }
  const live = yield* github.pull(repo, prNumber)
  if (live.headSha !== headSha) {
    return yield* new InvalidInputError({
      message: `the head moved from ${headSha} to ${live.headSha}; call merge_guarded to open a gate for the new head`,
    })
  }
  if (found.baseRef !== null && live.baseRef !== found.baseRef) {
    return yield* new InvalidInputError({
      message: `the base moved from ${found.baseRef} to ${live.baseRef}; call merge_guarded to open a gate for the new base`,
    })
  }
  if (input.allowWithoutProof) {
    yield* verifier.override({
      repo,
      prNumber,
      headSha,
      taskId: found.taskId ?? undefined,
      by: input.clearedBy,
      note: input.note,
    })
  }
  // A gate already cleared for the live head only needs the proof override, then another merge try.
  const resolved =
    found.status === "cleared" && input.allowWithoutProof
      ? { decisionId: input.decisionId, status: "cleared" }
      : yield* store.resolveGate(input.decisionId, "cleared", input.note, input.clearedBy)
  const merge = yield* mergeGuarded({ repo, prNumber, taskId: found.taskId ?? undefined })
  return { ...resolved, merge } as { readonly decisionId: string; readonly status: string; readonly merge?: MergeOutcome }
})

/**
 * Webhook path: apply the event, then finish a merge a human already approved once the required
 * check is green. A failed merge attempt never fails the webhook; the gate stays pending for the next event.
 */
export const ingestAndMerge = Effect.fn("jstack.ingestAndMerge")(function* (input: {
  readonly event: string
  readonly body: string
  readonly signature: string | undefined
  readonly secret: string
}) {
  const store = yield* EpicStore
  const babysitter = yield* PrBabysitter
  const seen: IngestOutcome = yield* babysitter.ingest(input)
  if (seen.state !== "ready" || seen.prNumber === null || seen.headSha === null) {
    return { ...seen, merge: undefined as MergeOutcome | undefined }
  }
  const gate = yield* store.mergeDecision({ repo: seen.repo, prNumber: seen.prNumber, headSha: seen.headSha })
  if (gate === undefined || gate.status !== "cleared" || !gate.autoMergePending) {
    return { ...seen, merge: undefined as MergeOutcome | undefined }
  }
  const merge = yield* mergeGuarded({ repo: seen.repo, prNumber: seen.prNumber, taskId: gate.taskId ?? undefined }).pipe(
    Effect.map((value): MergeOutcome | undefined => value),
    Effect.orElseSucceed((): MergeOutcome | undefined => undefined),
  )
  return { ...seen, merge }
})

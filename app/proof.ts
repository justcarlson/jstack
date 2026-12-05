import { Context, Effect, Layer, Schema } from "effect"
import { ProofMissingError, ProofShaMismatchError, type StoreError } from "./errors"
import { decodeProofs, EpicStore } from "./store"

/**
 * Capability token: `GitHubGateway.merge` demands one, so a caller cannot merge without passing
 * through `ProofVerifier.verify`. The schema is private to this module, so nothing else can mint it.
 */
const VerifiedProofSchema = Schema.Struct({
  taskId: Schema.String,
  packetId: Schema.String,
  headSha: Schema.String,
}).pipe(Schema.brand("VerifiedProof"))

export type VerifiedProof = typeof VerifiedProofSchema.Type

const mintVerifiedProof = (input: {
  readonly taskId: string
  readonly packetId: string
  readonly headSha: string
}): VerifiedProof => VerifiedProofSchema.make(input)

export class ProofVerifier extends Context.Service<
  ProofVerifier,
  {
    /** Succeeds only when the task's latest proof is verified for exactly `headSha`. */
    readonly verify: (
      taskId: string,
      headSha: string,
    ) => Effect.Effect<VerifiedProof, ProofMissingError | ProofShaMismatchError | StoreError>
    /** Record the outcome of `proof-pack.py verify` for a head. Exit code zero means verified. */
    readonly submit: (input: {
      readonly taskId: string
      readonly headSha: string
      readonly verifyExitCode: number
      readonly level: string
      readonly summary: string
    }) => Effect.Effect<{ packetId: string; verified: boolean }, StoreError>
  }
>()("jstack/ProofVerifier") {
  static layer: Layer.Layer<ProofVerifier, never, EpicStore> = Layer.effect(
    ProofVerifier,
    Effect.gen(function* () {
      const store = yield* EpicStore
      const verify = Effect.fn("jstack.verifyProof")(function* (taskId: string, headSha: string) {
        const rows = yield* store.all(
          decodeProofs,
          "SELECT id, task_id, head_sha, verified FROM proof_packets WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
          taskId,
        )
        const latest = rows[0]
        if (latest === undefined || latest.verified !== 1) {
          return yield* new ProofMissingError({
            taskId,
            message: `task ${taskId} has no verified proof packet`,
          })
        }
        if (latest.head_sha !== headSha) {
          return yield* new ProofShaMismatchError({
            taskId,
            expected: headSha,
            actual: latest.head_sha,
            message: `proof covers ${latest.head_sha}, but the head is ${headSha}`,
          })
        }
        return mintVerifiedProof({ taskId, packetId: latest.id, headSha })
      })
      const submit = Effect.fn("jstack.submitProof")(function* (input: {
        readonly taskId: string
        readonly headSha: string
        readonly verifyExitCode: number
        readonly level: string
        readonly summary: string
      }) {
        const packetId = yield* store.newId
        const now = yield* store.stamp
        const verified = input.verifyExitCode === 0
        yield* store.run(
          "INSERT INTO proof_packets (id, task_id, head_sha, verified, level, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          packetId,
          input.taskId,
          input.headSha,
          verified ? 1 : 0,
          input.level,
          input.summary,
          now,
        )
        return { packetId, verified }
      })
      return ProofVerifier.of({ verify, submit })
    }),
  )
}

import { Schema } from "effect"

export class ProofMissingError extends Schema.TaggedError<ProofMissingError>()("ProofMissingError", {
  taskId: Schema.String,
  message: Schema.String,
}) {}

export class ProofShaMismatchError extends Schema.TaggedError<ProofShaMismatchError>()(
  "ProofShaMismatchError",
  {
    taskId: Schema.String,
    expected: Schema.String,
    actual: Schema.String,
    message: Schema.String,
  },
) {}

export class SameFamilyReviewError extends Schema.TaggedError<SameFamilyReviewError>()(
  "SameFamilyReviewError",
  {
    family: Schema.String,
    message: Schema.String,
  },
) {}

export class HumanGateRequiredError extends Schema.TaggedError<HumanGateRequiredError>()(
  "HumanGateRequiredError",
  {
    decisionId: Schema.String,
    message: Schema.String,
  },
) {}

export class ScopeConflictError extends Schema.TaggedError<ScopeConflictError>()(
  "ScopeConflictError",
  {
    paths: Schema.Array(Schema.String),
    message: Schema.String,
  },
) {}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("NotFoundError", {
  entity: Schema.String,
  id: Schema.String,
  message: Schema.String,
}) {}

export class InvalidInputError extends Schema.TaggedError<InvalidInputError>()("InvalidInputError", {
  message: Schema.String,
}) {}

export class StoreError extends Schema.TaggedError<StoreError>()("StoreError", {
  message: Schema.String,
}) {}

export class GitHubError extends Schema.TaggedError<GitHubError>()("GitHubError", {
  status: Schema.Number,
  message: Schema.String,
}) {}

export class ModelCallError extends Schema.TaggedError<ModelCallError>()("ModelCallError", {
  status: Schema.Number,
  retryable: Schema.Boolean,
  message: Schema.String,
}) {}

export type JstackError =
  | ModelCallError
  | ProofMissingError
  | ProofShaMismatchError
  | SameFamilyReviewError
  | HumanGateRequiredError
  | ScopeConflictError
  | NotFoundError
  | InvalidInputError
  | StoreError
  | GitHubError

/**
 * Capability tokens. `GitHubGateway.merge` demands both, so a caller cannot merge without
 * passing through `ProofVerifier` and `EpicStore.clearGate`. Only those two modules call the
 * `mint*` functions.
 */
const VerifiedProofSchema = Schema.Struct({
  taskId: Schema.String,
  packetId: Schema.String,
  headSha: Schema.String,
}).pipe(Schema.brand("VerifiedProof"))

export type VerifiedProof = typeof VerifiedProofSchema.Type

export const mintVerifiedProof = (input: {
  readonly taskId: string
  readonly packetId: string
  readonly headSha: string
}): VerifiedProof => VerifiedProofSchema.make(input)

const GateClearanceSchema = Schema.Struct({
  decisionId: Schema.String,
}).pipe(Schema.brand("GateClearance"))

export type GateClearance = typeof GateClearanceSchema.Type

export const mintGateClearance = (input: { readonly decisionId: string }): GateClearance =>
  GateClearanceSchema.make(input)

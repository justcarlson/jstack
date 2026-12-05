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

export class LeaseConflictError extends Schema.TaggedError<LeaseConflictError>()("LeaseConflictError", {
  taskId: Schema.String,
  paths: Schema.Array(Schema.String),
  message: Schema.String,
}) {}

export class LeaseExpiredError extends Schema.TaggedError<LeaseExpiredError>()("LeaseExpiredError", {
  taskId: Schema.String,
  message: Schema.String,
}) {}

export class EpicStoppedError extends Schema.TaggedError<EpicStoppedError>()("EpicStoppedError", {
  epicId: Schema.String,
  message: Schema.String,
}) {}

export class TasteVerificationError extends Schema.TaggedError<TasteVerificationError>()(
  "TasteVerificationError",
  {
    message: Schema.String,
  },
) {}

export type JstackError =
  | LeaseConflictError
  | LeaseExpiredError
  | EpicStoppedError
  | TasteVerificationError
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

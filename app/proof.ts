import { Context, Effect, Layer, Schema } from "effect"
import {
  type GitHubError,
  InvalidInputError,
  ProofMissingError,
  ProofShaMismatchError,
  type StoreError,
} from "./errors"
import { GitHubGateway } from "./github"
import { decodeProofs, EpicStore } from "./store"

/**
 * Capability token: `GitHubGateway.squashMerge` demands one, so a caller cannot merge without
 * passing through `ProofVerifier.verify`. The schema is private to this module, so nothing else can mint it.
 */
const VerifiedProofSchema = Schema.Struct({
  repo: Schema.String,
  prNumber: Schema.Number,
  packetId: Schema.String,
  headSha: Schema.String,
}).pipe(Schema.brand("VerifiedProof"))

export type VerifiedProof = typeof VerifiedProofSchema.Type

const mintVerifiedProof = (input: {
  readonly repo: string
  readonly prNumber: number
  readonly packetId: string
  readonly headSha: string
}): VerifiedProof => VerifiedProofSchema.make(input)

// ---------------------------------------------------------------------------
// The packet, as `proof-pack.py` writes it (`jstack.proof/1`)
// ---------------------------------------------------------------------------

const LEVELS = ["L0", "L1", "L2", "L3", "L4"] as const
/** Captures of these surfaces can show credentials, codes or private windows. */
const GATED_SURFACES = new Set(["auth", "native_gui", "vnc", "desktop"])
/** Blockers an agent must never work around. They need no exhaustion record. */
const GATE_CLASSES = new Set(["captcha", "anti-bot", "2fa", "access-denied", "approval"])

const levelIndex = (level: string | undefined): number => (LEVELS as ReadonlyArray<string>).indexOf(level ?? "")

const Step = Schema.Struct({
  id: Schema.String,
  label: Schema.optional(Schema.String),
  level: Schema.optional(Schema.String),
  argv: Schema.optional(Schema.Array(Schema.String)),
  exit_code: Schema.optional(Schema.NullOr(Schema.Number)),
  expect_fail: Schema.optional(Schema.Boolean),
  timed_out: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.NullOr(Schema.String)),
  allow_empty: Schema.optional(Schema.Boolean),
  head_sha: Schema.optional(Schema.NullOr(Schema.String)),
  log: Schema.optional(Schema.String),
  log_sha256: Schema.optional(Schema.String),
  output_bytes: Schema.optional(Schema.Number),
})
const PackArtifact = Schema.Struct({
  id: Schema.String,
  path: Schema.optional(Schema.String),
  sha256: Schema.optional(Schema.String),
  surface: Schema.optional(Schema.String),
  level: Schema.optional(Schema.String),
  redacted: Schema.optional(Schema.Boolean),
  head_sha: Schema.optional(Schema.NullOr(Schema.String)),
  seq: Schema.optional(Schema.Number),
  added: Schema.optional(Schema.String),
})
const Block = Schema.Struct({
  id: Schema.String,
  surface: Schema.optional(Schema.String),
  class: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
  tried: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  head_sha: Schema.optional(Schema.NullOr(Schema.String)),
  seq: Schema.optional(Schema.Number),
  added: Schema.optional(Schema.String),
})
const Pack = Schema.Struct({
  schema: Schema.optional(Schema.String),
  task: Schema.optional(Schema.String),
  head_sha: Schema.NullOr(Schema.String),
  required_level: Schema.optional(Schema.String),
  visibility: Schema.optional(Schema.String),
  steps: Schema.optional(Schema.Array(Step)),
  artifacts: Schema.optional(Schema.Array(PackArtifact)),
  blocks: Schema.optional(Schema.Array(Block)),
  review_baseline: Schema.optional(
    Schema.Struct({
      non_test_additions: Schema.optional(Schema.Number),
      non_test_deletions: Schema.optional(Schema.Number),
      files: Schema.optional(Schema.Union([Schema.Number, Schema.Record(Schema.String, Schema.Array(Schema.Number))])),
    }),
  ),
})
const decodePack = Schema.decodeUnknownEffect(Schema.fromJsonString(Pack))

/** One file of evidence. `path` is the packet's own path for it (a step `log` or an artifact `path`). */
export interface ProofFile {
  readonly path: string
  /** Inline bytes, as text or base64. Bounded. */
  readonly encoding?: "utf8" | "base64"
  readonly content?: string
  /** Or a commit-pinned `pr-assets` link in this repo, fetched through the GitHub API. */
  readonly url?: string
}

/** Size limits: one file, the whole upload, and the number of files. */
export const MAX_FILE_BYTES = 512 * 1024
export const MAX_TOTAL_BYTES = 2 * 1024 * 1024
export const MAX_FILES = 64

const ASSET_URL =
  /^https:\/\/(?:github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(?:raw|blob)\/([0-9a-f]{40,64})\/([^?#]+)|raw\.githubusercontent\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/([0-9a-f]{40,64})\/([^?#]+))(?:\?[^#]*)?(?:#.*)?$/

const hex = (data: ArrayBuffer): string =>
  Array.from(new Uint8Array(data), (b) => b.toString(16).padStart(2, "0")).join("")
const sha256Of = (data: Uint8Array<ArrayBuffer>): Effect.Effect<string> =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", data)).pipe(Effect.map(hex))

const fromBase64 = (text: string) =>
  Effect.try({
    try: () => {
      const raw = atob(text.replace(/\s+/g, ""))
      const out = new Uint8Array(new ArrayBuffer(raw.length))
      for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
      return out
    },
    catch: () => new InvalidInputError({ message: "a proof file is not valid base64" }),
  })

export interface ProofResult {
  readonly packetId: string
  readonly verified: boolean
  readonly level: string
  readonly headSha: string
  readonly failures: ReadonlyArray<string>
  readonly summary: string
}

export class ProofVerifier extends Context.Service<
  ProofVerifier,
  {
    /** Succeeds only when the PR's latest proof is verified for exactly `headSha`. */
    readonly verify: (
      repo: string,
      prNumber: number,
      headSha: string,
    ) => Effect.Effect<VerifiedProof, ProofMissingError | ProofShaMismatchError | StoreError>
    /**
     * Check a packet on the server, as `proof-pack.py verify` does on disk: every digest is
     * recomputed over the bytes sent, steps dedupe by label, and everything is pinned to the live head.
     */
    readonly submit: (input: {
      readonly repo: string
      readonly prNumber: number
      readonly headSha: string
      readonly taskId?: string | undefined
      readonly packJson: string
      readonly files: ReadonlyArray<ProofFile>
    }) => Effect.Effect<ProofResult, InvalidInputError | ProofShaMismatchError | GitHubError | StoreError>
    /**
     * Record a human's decision to merge a head without a proof pack (Dependabot, a hotfix). Only
     * `resolve_gate` calls it, after the human check, and it is bound to the exact live head.
     */
    readonly override: (input: {
      readonly repo: string
      readonly prNumber: number
      readonly headSha: string
      readonly taskId?: string | undefined
      readonly by: string
      readonly note: string
    }) => Effect.Effect<string, InvalidInputError | ProofShaMismatchError | GitHubError | StoreError>
  }
>()("jstack/ProofVerifier") {
  static layer: Layer.Layer<ProofVerifier, never, EpicStore | GitHubGateway> = Layer.effect(
    ProofVerifier,
    Effect.gen(function* () {
      const store = yield* EpicStore
      const github = yield* GitHubGateway

      const verify = Effect.fn("jstack.verifyProof")(function* (repo: string, prNumber: number, headSha: string) {
        const subject = `${repo}#${prNumber}`
        const rows = yield* store.all(
          decodeProofs,
          "SELECT id, task_id, head_sha, verified FROM proof_packets WHERE repo = ? AND pr_number = ? AND head_sha = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
          repo,
          prNumber,
          headSha,
        )
        const latest = rows[0]
        if (latest === undefined || latest.verified !== 1) {
          const any = yield* store.all(
            decodeProofs,
            "SELECT id, task_id, head_sha, verified FROM proof_packets WHERE repo = ? AND pr_number = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
            repo,
            prNumber,
          )
          const stale = any[0]
          if (stale !== undefined && stale.verified === 1 && stale.head_sha !== headSha) {
            return yield* new ProofShaMismatchError({
              subject,
              expected: headSha,
              actual: stale.head_sha,
              message: `proof covers ${stale.head_sha}, but the head is ${headSha}`,
            })
          }
          return yield* new ProofMissingError({ subject, message: `${subject} has no verified proof packet for ${headSha}` })
        }
        return mintVerifiedProof({ repo, prNumber, packetId: latest.id, headSha })
      })

      /** Resolve every file of evidence to bytes, bounded. */
      const load = Effect.fn("jstack.proof.load")(function* (repo: string, files: ReadonlyArray<ProofFile>) {
        if (files.length > MAX_FILES) {
          return yield* new InvalidInputError({ message: `at most ${MAX_FILES} proof files per submit` })
        }
        const byPath = new Map<string, Uint8Array<ArrayBuffer>>()
        let total = 0
        for (const file of files) {
          const bytes = yield* resolveFile(repo, file)
          if (bytes.length > MAX_FILE_BYTES) {
            return yield* new InvalidInputError({ message: `${file.path} is over ${MAX_FILE_BYTES} bytes; link it from pr-assets` })
          }
          total += bytes.length
          if (total > MAX_TOTAL_BYTES) {
            return yield* new InvalidInputError({ message: `proof files are over ${MAX_TOTAL_BYTES} bytes together` })
          }
          byPath.set(file.path, bytes)
        }
        return byPath
      })

      const resolveFile = Effect.fn("jstack.proof.resolveFile")(function* (repo: string, file: ProofFile) {
        if ((file.url === undefined) === (file.content === undefined)) {
          return yield* new InvalidInputError({ message: `${file.path}: send either content or url` })
        }
        if (file.content !== undefined) {
          return file.encoding === "base64"
            ? yield* fromBase64(file.content)
            : new TextEncoder().encode(file.content)
        }
        const match = ASSET_URL.exec(file.url ?? "")
        const assetRepo = match?.[1] ?? match?.[4]
        const ref = match?.[2] ?? match?.[5]
        const path = match?.[3] ?? match?.[6]
        if (assetRepo === undefined || ref === undefined || path === undefined || assetRepo.toLowerCase() !== repo.toLowerCase()) {
          return yield* new InvalidInputError({
            message: `${file.path}: url must be a commit-pinned link into ${repo}`,
          })
        }
        const decoded = yield* Effect.try({
          try: () => decodeURIComponent(path),
          catch: () => new InvalidInputError({ message: `${file.path}: url path is not valid percent-encoding` }),
        })
        return yield* github.fetchPrAsset(repo, ref, decoded)
      })

      const submit = Effect.fn("jstack.submitProof")(function* (input: {
        readonly repo: string
        readonly prNumber: number
        readonly headSha: string
        readonly taskId?: string | undefined
        readonly packJson: string
        readonly files: ReadonlyArray<ProofFile>
      }) {
        const subject = `${input.repo}#${input.prNumber}`
        const live = yield* github.headSha(input.repo, input.prNumber)
        if (input.headSha !== live) {
          return yield* new ProofShaMismatchError({
            subject,
            expected: live,
            actual: input.headSha,
            message: `you sent ${input.headSha}, but the live head is ${live}`,
          })
        }
        const pack = yield* decodePack(input.packJson).pipe(
          Effect.mapError(() => new InvalidInputError({ message: "pack_json is not a jstack.proof/1 packet" })),
        )
        const bytes = yield* load(input.repo, input.files)
        const failures: string[] = []
        const short = (sha: string | null | undefined) => (sha === null || sha === undefined ? "none" : sha.slice(0, 7))
        const head = live
        const stale = (kind: string, id: string, at: string | null | undefined) => {
          if (at === head) return false
          failures.push(`stale ${kind} ${id}: recorded at ${short(at)}, head is ${short(head)}`)
          return true
        }
        if (pack.head_sha !== head) {
          failures.push(`packet head ${short(pack.head_sha)} is not the live head ${short(head)}`)
        }

        const required = pack.required_level ?? "L1"
        let reached = -1

        // A later step with the same label replaces an earlier one; only the latest counts.
        const effective = new Map<string, typeof Step.Type>()
        for (const step of pack.steps ?? []) effective.set(step.label ?? step.id, step)
        for (const step of effective.values()) {
          const label = step.label ?? step.id
          let ok = true
          if (step.expect_fail === true) {
            if (step.exit_code === 0 || step.exit_code === undefined || step.exit_code === null || step.timed_out === true || (step.error !== undefined && step.error !== null && step.error !== "")) {
              failures.push(`step ${step.id} (${label}): expected a failure but exit was ${step.exit_code ?? "none"}`)
              ok = false
            }
          } else if (step.exit_code !== 0) {
            failures.push(`step ${step.id} (${label}) exited ${step.exit_code ?? "none"}`)
            ok = false
          }
          const log = step.log === undefined ? undefined : bytes.get(step.log)
          if (log === undefined) {
            failures.push(`step ${step.id}: log is missing`)
            ok = false
          } else if ((yield* sha256Of(log)) !== step.log_sha256) {
            failures.push(`step ${step.id}: log hash mismatch`)
            ok = false
          } else if ((step.output_bytes ?? 0) === 0 && step.allow_empty !== true) {
            failures.push(`step ${step.id} (${label}): empty output; add --allow-empty if expected`)
            ok = false
          }
          // A red-first repro runs before the fix, so its head may be an ancestor of the live head.
          const older =
            step.expect_fail === true &&
            step.head_sha !== head &&
            step.head_sha !== undefined &&
            step.head_sha !== null &&
            (yield* github.isAncestor(input.repo, step.head_sha, head).pipe(Effect.orElseSucceed(() => false)))
          if (!older && stale("step", step.id, step.head_sha)) ok = false
          if (ok && !older) reached = Math.max(reached, levelIndex(step.level))
        }

        const orderKey = (rec: { readonly seq?: number | undefined; readonly added?: string | undefined }) =>
          `${String(rec.seq ?? 0).padStart(12, "0")}|${rec.added ?? ""}`
        const provenAfter = new Map<string, string>()
        for (const art of pack.artifacts ?? []) {
          let ok = true
          const file = art.path === undefined ? undefined : bytes.get(art.path)
          if (file === undefined) {
            failures.push(`artifact ${art.id}: file is missing`)
            ok = false
          } else if (file.length === 0) {
            failures.push(`artifact ${art.id}: file is empty`)
            ok = false
          } else if ((yield* sha256Of(file)) !== art.sha256) {
            failures.push(`artifact ${art.id}: sha256 mismatch`)
            ok = false
          }
          if (art.surface !== undefined && GATED_SURFACES.has(art.surface) && pack.visibility !== "private" && art.redacted !== true) {
            failures.push(`artifact ${art.id}: unredacted ${art.surface} capture on a non-private repo`)
            ok = false
          }
          if (stale("artifact", art.id, art.head_sha)) ok = false
          if (ok) {
            const surface = art.surface ?? ""
            const key = orderKey(art)
            const held = provenAfter.get(surface)
            if (held === undefined || key > held) provenAfter.set(surface, key)
            reached = Math.max(reached, levelIndex(art.level))
          }
        }

        for (const block of pack.blocks ?? []) {
          const surface = block.surface ?? ""
          const latest = provenAfter.get(surface)
          if (latest !== undefined && latest > orderKey(block)) continue
          stale("block", block.id, block.head_sha)
          const tried = Object.keys(block.tried ?? {}).length
          // The server has no rig, so a block needs two distinct methods tried.
          if (block.class === undefined || !GATE_CLASSES.has(block.class)) {
            if (tried < 2) failures.push(`block ${block.id}: no rig lanes for this surface; log at least two distinct methods tried`)
          }
          failures.push(`block ${block.id}: ${surface} is blocked (${block.class ?? "other"}): ${block.reason ?? ""}`)
        }

        if (levelIndex(required) < 0) {
          failures.push(`required level ${JSON.stringify(required)} is not one of ${LEVELS.join(", ")}`)
        } else if (reached < levelIndex(required)) {
          failures.push(`level ${required} required, reached ${reached >= 0 ? LEVELS[reached] : "none"}`)
        }

        const baseline = pack.review_baseline
        const churn =
          baseline === undefined
            ? ""
            : `; review baseline +${baseline.non_test_additions ?? 0}/-${baseline.non_test_deletions ?? 0} across ${typeof baseline.files === "number" ? baseline.files : Object.keys(baseline.files ?? {}).length} files`
        const verified = failures.length === 0
        const level = reached >= 0 ? (LEVELS[reached] ?? "none") : "none"
        const summary = verified
          ? `verified at ${short(head)}: level ${level}, ${effective.size} step(s), ${(pack.artifacts ?? []).length} artifact(s)${churn}`
          : `NOT verified at ${short(head)}: ${failures.length} failure(s); ${failures[0] ?? ""}`

        const packetId = yield* store.newId
        const now = yield* store.stamp
        yield* store.run(
          "INSERT INTO proof_packets (id, task_id, repo, pr_number, head_sha, verified, level, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          packetId,
          input.taskId ?? null,
          input.repo,
          input.prNumber,
          head,
          verified ? 1 : 0,
          level,
          summary,
          now,
        )
        return { packetId, verified, level, headSha: head, failures, summary }
      })

      const override = Effect.fn("jstack.overrideProof")(function* (input: {
        readonly repo: string
        readonly prNumber: number
        readonly headSha: string
        readonly taskId?: string | undefined
        readonly by: string
        readonly note: string
      }) {
        const live = yield* github.headSha(input.repo, input.prNumber)
        if (live !== input.headSha) {
          return yield* new ProofShaMismatchError({
            subject: `${input.repo}#${input.prNumber}`,
            expected: live,
            actual: input.headSha,
            message: `the head moved to ${live}; the override named ${input.headSha}`,
          })
        }
        const packetId = yield* store.newId
        const now = yield* store.stamp
        yield* store.run(
          "INSERT INTO proof_packets (id, task_id, repo, pr_number, head_sha, verified, level, summary, created_at) VALUES (?, ?, ?, ?, ?, 1, 'override', ?, ?)",
          packetId,
          input.taskId ?? null,
          input.repo,
          input.prNumber,
          input.headSha,
          `human override by ${input.by}${input.note === "" ? "" : `: ${input.note}`}`,
          now,
        )
        return packetId
      })

      return ProofVerifier.of({ verify, submit, override })
    }),
  )
}

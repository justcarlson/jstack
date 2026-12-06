import {
  array,
  type MutationContext,
  number,
  object,
  type Operation,
  string,
  workflow,
  type WorkflowContext,
} from "apps"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { familyOf, ModelClient } from "./model-client"
import {
  EpicStoppedError,
  InvalidInputError,
  NotFoundError,
  SameFamilyReviewError,
  type StoreError,
  TasteVerificationError,
} from "./errors"
import type { requirements } from "./requirements"
import { TasteRoundView } from "./schema"
import { EpicStore } from "./store"

export const VIEWPORTS = [
  { name: "mobile", width: 390, height: 844 },
  { name: "desktop", width: 1280, height: 900 },
] as const
type Viewport = (typeof VIEWPORTS)[number]

const DIRECTIONS = [
  "calm and spacious",
  "dense and technical",
  "bold and high contrast",
  "soft and rounded",
  "editorial and typographic",
  "playful and colorful",
  "quiet and monochrome",
  "warm and tactile",
  "sharp and geometric",
  "glassy and layered",
  "retro and mechanical",
  "minimal with one accent",
] as const

/** Decides whether a variant renders well at one viewport. A browser-backed layer can replace the static one. */
export class TasteVerifier extends Context.Service<
  TasteVerifier,
  { readonly verify: (html: string, viewport: Viewport) => Effect.Effect<boolean> }
>()("jstack/TasteVerifier") {
  /** Conservative static checks: a viewport meta tag, no fixed width wider than the viewport, no logged errors. */
  static static: Layer.Layer<TasteVerifier> = Layer.succeed(
    TasteVerifier,
    TasteVerifier.of({
      verify: (html, viewport) =>
        Effect.sync(() => {
          const widths = [...html.matchAll(/(?:min-)?width:\s*(\d+)px/gi)].map((m) => Number(m[1]))
          return (
            /<meta[^>]+name=["']viewport["']/i.test(html) &&
            /<\/?html|<body/i.test(html) &&
            !/console\.error/i.test(html) &&
            widths.every((w) => w <= viewport.width)
          )
        }),
    }),
  )
}

const prompt = (brief: string, direction: string): string =>
  `Design one self-contained HTML page (inline CSS, no external requests). Brief: ${brief}\nDirection: ${direction}.\nReply with HTML only.`

/** Fisher-Yates with a CSPRNG, so a blind key reveals neither a model nor its slot. */
const shuffled = <A>(items: ReadonlyArray<A>): Array<A> => {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const [r] = crypto.getRandomValues(new Uint32Array(1))
    const j = (r ?? 0) % (i + 1)
    const a = out[i] as A
    out[i] = out[j] as A
    out[j] = a
  }
  return out
}

interface Spec {
  readonly key: string
  readonly model: string
  readonly family: string
  readonly direction: string
}

interface Passed extends Spec {
  readonly html: string
  readonly mobile: boolean
  readonly desktop: boolean
}

const RoundRow = Schema.Struct({
  id: Schema.String,
  epic_id: Schema.String,
  round: Schema.Number,
  status: Schema.String,
  brief: Schema.String,
  picked_key: Schema.NullOr(Schema.String),
})
const VariantRow = Schema.Struct({
  variant_key: Schema.String,
  model_family: Schema.String,
  direction: Schema.String,
  html_preview: Schema.String,
  verified_mobile: Schema.Number,
  verified_desktop: Schema.Number,
  chosen: Schema.Number,
  revealed: Schema.Number,
})
const StageRow = Schema.Struct({ stage: Schema.String, paused: Schema.Number, aborted: Schema.Number })
const CountRow = Schema.Struct({ n: Schema.Number })
const decodeRounds = Schema.decodeUnknownEffect(Schema.Array(RoundRow))
const decodeVariants = Schema.decodeUnknownEffect(Schema.Array(VariantRow))
const decodeStage = Schema.decodeUnknownEffect(Schema.Array(StageRow))
const decodeCount = Schema.decodeUnknownEffect(Schema.Array(CountRow))

type RoundView = typeof TasteRoundView.Type

export class TasteFanout extends Context.Service<
  TasteFanout,
  {
    /** Ask each model for variants, drop the ones that fail to generate or verify, and wake the human to pick. */
    readonly launch: (input: {
      readonly epicId: string
      readonly brief: string
      readonly models: ReadonlyArray<string>
      readonly count: number
    }) => Effect.Effect<
      RoundView,
      | SameFamilyReviewError
      | TasteVerificationError
      | InvalidInputError
      | NotFoundError
      | EpicStoppedError
      | StoreError
    >
    /** Pick one variant by its blind key. The families show only now, and the epic opens its wave. */
    readonly pick: (input: {
      readonly epicId: string
      readonly roundId: string
      readonly variantKey: string
      readonly steer: string
    }) => Effect.Effect<RoundView, InvalidInputError | NotFoundError | EpicStoppedError | StoreError>
    /** Read a round. The latest round when `roundId` is omitted. Families stay hidden until the pick. */
    readonly round: (
      epicId: string,
      roundId?: string,
    ) => Effect.Effect<RoundView, NotFoundError | StoreError>
  }
>()("jstack/TasteFanout") {
  static layer: Layer.Layer<TasteFanout, never, EpicStore | ModelClient | TasteVerifier> = Layer.effect(
    TasteFanout,
    Effect.gen(function* () {
      const store = yield* EpicStore
      const client = yield* ModelClient
      const verifier = yield* TasteVerifier

      const view = Effect.fn("jstack.taste.view")(function* (epicId: string, roundId?: string) {
        const rounds = yield* store.all(
          decodeRounds,
          roundId === undefined
            ? "SELECT id, epic_id, round, status, brief, picked_key FROM taste_rounds WHERE epic_id = ? ORDER BY round DESC, rowid DESC LIMIT 1"
            : "SELECT id, epic_id, round, status, brief, picked_key FROM taste_rounds WHERE epic_id = ? AND id = ?",
          ...(roundId === undefined ? [epicId] : [epicId, roundId]),
        )
        const round = rounds[0]
        if (round === undefined) {
          return yield* new NotFoundError({ entity: "taste_round", id: roundId ?? epicId, message: "no taste round" })
        }
        const variants = yield* store.all(
          decodeVariants,
          "SELECT variant_key, model_family, direction, html_preview, verified_mobile, verified_desktop, chosen, revealed FROM taste_variants WHERE round_id = ? ORDER BY variant_key",
          round.id,
        )
        return {
          roundId: round.id,
          epicId: round.epic_id,
          round: round.round,
          status: round.status,
          brief: round.brief,
          pickedKey: round.picked_key,
          variants: variants.map((v) => ({
            key: v.variant_key,
            direction: v.direction,
            htmlPreview: v.html_preview,
            verifiedMobile: v.verified_mobile === 1,
            verifiedDesktop: v.verified_desktop === 1,
            chosen: v.chosen === 1,
            family: v.revealed === 1 ? v.model_family : null,
          })),
        } satisfies RoundView
      })

      const generate = (brief: string) =>
        Effect.fn("jstack.taste.generate")(function* (spec: Spec) {
          const html = yield* client.complete(spec.model, prompt(brief, spec.direction))
          const mobile = yield* verifier.verify(html, VIEWPORTS[0])
          const desktop = yield* verifier.verify(html, VIEWPORTS[1])
          if (!mobile || !desktop) {
            return yield* new TasteVerificationError({
              message: `variant ${spec.key} fails at ${mobile ? "desktop" : "mobile"} width`,
            })
          }
          return { ...spec, html, mobile, desktop } satisfies Passed
        })

      const launch = Effect.fn("jstack.taste.launch")(function* (input: {
        readonly epicId: string
        readonly brief: string
        readonly models: ReadonlyArray<string>
        readonly count: number
      }) {
        if (input.models.some((m) => m.trim() === "")) {
          return yield* new InvalidInputError({ message: "model names must not be blank" })
        }
        const families = new Set(input.models.map(familyOf))
        if (families.size < 2) {
          const [only] = [...families]
          return yield* new SameFamilyReviewError({
            family: only ?? "none",
            message: "a taste showcase needs models from at least two families",
          })
        }
        if (!Number.isInteger(input.count) || input.count < 2 || input.count > 24) {
          return yield* new InvalidInputError({ message: "count must be between 2 and 24" })
        }
        const states = yield* store.all(
          decodeStage,
          "SELECT stage, paused, aborted FROM epics WHERE id = ?",
          input.epicId,
        )
        const state = states[0]
        if (state === undefined) {
          return yield* new NotFoundError({ entity: "epic", id: input.epicId, message: `no epic ${input.epicId}` })
        }
        if (state.aborted === 1 || state.paused === 1) {
          return yield* new EpicStoppedError({ epicId: input.epicId, message: "epic is paused or aborted" })
        }
        const ui = yield* store.all(
          decodeCount,
          "SELECT COUNT(*) AS n FROM tasks WHERE epic_id = ? AND surface = 'ui'",
          input.epicId,
        )
        if ((ui[0]?.n ?? 0) === 0) {
          return yield* new InvalidInputError({ message: "this epic has no ui task: a taste showcase is not needed" })
        }
        if (state.stage !== "taste_pending" && state.stage !== "taste_pick") {
          return yield* new InvalidInputError({ message: `no showcase at stage ${state.stage}` })
        }
        const slots = Array.from({ length: input.count }, (_, i) => {
          const model = input.models[i % input.models.length] ?? ""
          return { model, family: familyOf(model), direction: DIRECTIONS[i % DIRECTIONS.length] ?? "balanced" }
        })
        // Keys follow the shuffled order, so v01..vN say nothing about which model made which variant.
        const specs: Spec[] = shuffled(slots).map((slot, i) => ({ ...slot, key: `v${String(i + 1).padStart(2, "0")}` }))
        // One variant failing to render never sinks the round: partition keeps the survivors.
        const [passed, dropped] = yield* Effect.partition(specs, generate(input.brief), { concurrency: 4 })
        if (passed.length === 0) {
          return yield* new TasteVerificationError({
            message: `no variant passed the mobile and desktop checks (${dropped.length} dropped)`,
          })
        }
        const prior = yield* store.all(
          decodeCount,
          "SELECT COUNT(*) AS n FROM taste_rounds WHERE epic_id = ?",
          input.epicId,
        )
        const roundId = yield* store.newId
        const now = yield* store.stamp
        const ids: string[] = []
        for (const _p of passed) ids.push(yield* store.newId)
        const eventId = yield* store.newId
        const launched = yield* store.transact((tx) => {
          const woke = tx.exec(
            "UPDATE epics SET stage = 'taste_pick', taste_round_id = NULL, wake_reason = 'taste_pick', wake_payload = ?, updated_at = ? WHERE id = ? AND stage IN ('taste_pending', 'taste_pick') AND paused = 0 AND aborted = 0 RETURNING id",
            JSON.stringify({ roundId, variants: String(passed.length) }),
            now,
            input.epicId,
          )
          if (woke.toArray().length !== 1) return false
          // A second showcase supersedes the open one.
          tx.exec("UPDATE taste_rounds SET status = 'superseded' WHERE epic_id = ? AND status = 'open'", input.epicId)
          tx.exec(
            "INSERT INTO taste_rounds (id, epic_id, round, brief, status, steer, created_at) VALUES (?, ?, ?, ?, 'open', '', ?)",
            roundId,
            input.epicId,
            (prior[0]?.n ?? 0) + 1,
            input.brief,
            now,
          )
          for (const [i, v] of passed.entries()) {
            tx.exec(
              "INSERT INTO taste_variants (id, epic_id, label, body, chosen, created_at, round_id, variant_key, model_family, direction, html_preview, verified_mobile, verified_desktop, revealed) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, 1, 1, 0)",
              ids[i] ?? "",
              input.epicId,
              v.key,
              v.direction,
              now,
              roundId,
              v.key,
              v.family,
              v.direction,
              v.html,
            )
          }
          tx.exec(
            "INSERT INTO epic_events (id, epic_id, kind, payload, created_at) VALUES (?, ?, 'taste_showcase', ?, ?)",
            eventId,
            input.epicId,
            JSON.stringify({ roundId, variants: String(passed.length), dropped: String(dropped.length) }),
            now,
          )
          return true
        })
        if (!launched) {
          return yield* new EpicStoppedError({ epicId: input.epicId, message: "epic moved while the showcase ran: retry" })
        }
        return yield* view(input.epicId, roundId)
      })

      const pick = Effect.fn("jstack.taste.pick")(function* (input: {
        readonly epicId: string
        readonly roundId: string
        readonly variantKey: string
        readonly steer: string
      }) {
        const states = yield* store.all(
          decodeStage,
          "SELECT stage, paused, aborted FROM epics WHERE id = ?",
          input.epicId,
        )
        const state = states[0]
        if (state === undefined) {
          return yield* new NotFoundError({ entity: "epic", id: input.epicId, message: `no epic ${input.epicId}` })
        }
        if (state.aborted === 1 || state.paused === 1) {
          return yield* new EpicStoppedError({ epicId: input.epicId, message: "epic is paused or aborted" })
        }
        if (state.stage !== "taste_pick") {
          return yield* new InvalidInputError({ message: `no pick at stage ${state.stage}` })
        }
        const current = yield* view(input.epicId, input.roundId)
        if (current.status !== "open") {
          return yield* new InvalidInputError({ message: "this round was already picked" })
        }
        if (!current.variants.some((v) => v.key === input.variantKey)) {
          return yield* new InvalidInputError({ message: `no variant ${input.variantKey} in this round` })
        }
        const now = yield* store.stamp
        const eventId = yield* store.newId
        const done = yield* store.transact((tx) => {
          const closed = tx.exec(
            "UPDATE taste_rounds SET status = 'picked', picked_key = ?, steer = ?, picked_at = ? WHERE id = ? AND status = 'open' AND EXISTS (SELECT 1 FROM epics WHERE id = ? AND stage = 'taste_pick' AND paused = 0 AND aborted = 0) RETURNING id",
            input.variantKey,
            input.steer,
            now,
            input.roundId,
            input.epicId,
          )
          if (closed.toArray().length !== 1) return false
          tx.exec("UPDATE taste_variants SET revealed = 1 WHERE round_id = ?", input.roundId)
          tx.exec(
            "UPDATE taste_variants SET chosen = 1 WHERE round_id = ? AND variant_key = ?",
            input.roundId,
            input.variantKey,
          )
          // Same guard as the round close above, and nothing else runs inside this transaction.
          tx.exec(
            "UPDATE epics SET stage = 'wave_running', taste_round_id = ?, wake_reason = NULL, wake_payload = '{}', updated_at = ? WHERE id = ? AND stage = 'taste_pick' AND paused = 0 AND aborted = 0 RETURNING id",
            input.roundId,
            now,
            input.epicId,
          )
          tx.exec(
            "INSERT INTO epic_events (id, epic_id, kind, payload, created_at) VALUES (?, ?, 'taste_pick', ?, ?)",
            eventId,
            input.epicId,
            JSON.stringify({ roundId: input.roundId, key: input.variantKey, steer: input.steer }),
            now,
          )
          return true
        })
        if (!done) return yield* new InvalidInputError({ message: "this round was already picked" })
        return yield* view(input.epicId, input.roundId)
      })

      return TasteFanout.of({ launch, pick, round: view })
    }),
  )
}

const FanoutInput = object({
  epic_id: string(),
  brief: string(),
  models: array(string()),
  count: number().default(12),
})
const FanoutOutput = object({
  epic_id: string(),
  round_id: string().optional(),
  variants: number(),
  error: string().optional(),
})

/** The step operation: a plain-JSON mutation without approval, so a workflow may run it. */
export type LaunchOperation = Operation<
  { readonly epic_id: string; readonly brief: string; readonly models: ReadonlyArray<string>; readonly count: number },
  { readonly ok: boolean; readonly value?: Schema.Json | undefined; readonly error?: { readonly tag: string; readonly message: string } | undefined },
  "mutation",
  MutationContext<typeof requirements>
>

const decodeRound = Schema.decodeUnknownOption(TasteRoundView)

/** One durable step: launch the showcase. The wake to the human lands in the epic row. */
export const tasteFanoutWorkflow = (launch: LaunchOperation) =>
  workflow(
    {
      input: FanoutInput,
      output: FanoutOutput,
      description: "Fan a UI brief out across model families, verify every variant, then wait for a blind pick.",
    },
    async (ctx: WorkflowContext<typeof requirements>, input) => {
      const reply = await ctx.step.runMutation("launch-showcase", launch, {
        epic_id: input.epic_id,
        brief: input.brief,
        models: input.models,
        count: input.count,
      })
      const round = reply.ok ? decodeRound(reply.value) : Option.none()
      if (Option.isNone(round)) {
        return { epic_id: input.epic_id, variants: 0, error: reply.error?.message ?? "no round came back" }
      }
      return { epic_id: input.epic_id, round_id: round.value.roundId, variants: round.value.variants.length }
    },
  )

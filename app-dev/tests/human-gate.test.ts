import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import app from "../../app/index"
import { sha256Hex } from "../../app/human-gate"
import { EpicStore } from "../../app/store"
import { makeMemorySql, seedTask } from "./helpers"

interface Out { readonly ok: boolean; readonly error?: { readonly tag: string } }
interface GateTool { readonly approval: (c: { toolName: string; toolInput: unknown; signal: AbortSignal }) => Effect.Effect<string>; readonly run: (c: unknown, input: unknown) => Effect.Effect<Out> }
type Native = { evaluate: (c: unknown) => Effect.Effect<{ tools: { children: { resolve_gate: GateTool } } }> }

const account = (token: string) => ({ fields: { token } }), github = account("t"), signal = new AbortController().signal
/** `resolve_gate` of the shipped default export, as the host evaluates it for a caller who holds these operator tokens. */
const gateFor = (tokens: ReadonlyArray<string>) => Effect.gen(function* () {
  const gateVerifier = account(yield* Effect.promise(() => sha256Hex("operator-token")))
  const native = Reflect.get(app, Reflect.ownKeys(app).find((k) => typeof k === "symbol") ?? "") as Native
  return (yield* native.evaluate({ app: { accounts: { github, gateVerifier } }, user: { accounts: { humanOperator: tokens.map(account) } } })).tools.children.resolve_gate
})
const approval = (tool: GateTool) => tool.approval({ toolName: "resolve_gate", toolInput: {}, signal })

describe("the human gate", () => {
  it.effect("approves the matching token, denies anyone else, and an approved human clears a real gate", () => Effect.gen(function* () {
      expect([yield* approval(yield* gateFor(["other"])), yield* approval(yield* gateFor([])), yield* approval(yield* gateFor([""]))]).toEqual(["denied", "denied", "denied"])
      const tool = yield* gateFor(["other", "operator-token"]), sql = makeMemorySql()
      const decisionId = yield* Effect.gen(function* () {
        const { epicId, taskId } = yield* seedTask
        return yield* (yield* EpicStore).openGate({ epicId, taskId, kind: "merge", note: "m", binding: { repo: "o/r", prNumber: 7, headSha: "abc" } })
      }).pipe(Effect.provide(EpicStore.layer(sql)))
      expect([yield* approval(tool), (yield* tool.run({ app: { accounts: { github } }, sql, fetch, signal }, { decision_id: decisionId, outcome: "cleared", note: "" })).ok]).toEqual(["approved", true])
    }))

  it.effect("a direct handler call by an unverified caller (a pre-cutover `apr_*`) is refused with HumanGateRequiredError", () => Effect.gen(function* () {
      const out = yield* (yield* gateFor(["other"])).run({ app: { accounts: { github } }, sql: makeMemorySql(), fetch, signal }, { decision_id: "d", outcome: "cleared", note: "" })
      expect([out.ok, out.error?.tag]).toEqual([false, "HumanGateRequiredError"])
    }))
})

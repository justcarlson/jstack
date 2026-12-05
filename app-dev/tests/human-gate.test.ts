import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { createJstackApp } from "../../app/factory"
import { sha256Hex } from "../../app/human-gate"
import { makeMemorySql } from "./helpers"

interface GateTool {
  readonly approval: (c: { toolName: string; toolInput: unknown; signal: AbortSignal }) => Effect.Effect<string>
  readonly run: (c: unknown, input: unknown) => Effect.Effect<{ ok: boolean; error?: { tag: string } }>
}
type Native = { evaluate: (c: unknown) => Effect.Effect<{ tools: { children: { resolve_gate: GateTool } } }> }

/** `resolve_gate` as the host evaluates it for a caller who holds these operator tokens. */
const gateFor = (tokens: ReadonlyArray<string>) => Effect.gen(function* () {
  const app = createJstackApp({ githubApi: "https://gh.invalid", modelBase: "https://m.invalid/v1", gateVerifierHash: yield* Effect.promise(() => sha256Hex("operator-token")) })
  const native = Reflect.get(app, Reflect.ownKeys(app).find((k) => typeof k === "symbol") ?? "") as Native
  return (yield* native.evaluate({ user: { accounts: { humanOperator: tokens.map((token) => ({ fields: { token } })) } } })).tools.children.resolve_gate
})
const signal = new AbortController().signal
const approval = (tool: GateTool) => tool.approval({ toolName: "resolve_gate", toolInput: {}, signal })

describe("the human gate", () => {
  it.effect("approves a verified human and denies anyone else, whatever else they hold", () => Effect.gen(function* () {
      expect(yield* approval(yield* gateFor(["other", "operator-token"]))).toBe("approved")
      expect([yield* approval(yield* gateFor(["other"])), yield* approval(yield* gateFor([]))]).toEqual(["denied", "denied"])
    }))

  it.effect("a direct handler call by an unverified caller is refused with HumanGateRequiredError", () => Effect.gen(function* () {
      const out = yield* (yield* gateFor(["other"])).run({ app: { accounts: { github: { fields: { token: "t" } } } }, sql: makeMemorySql(), fetch, signal }, { decision_id: "d", outcome: "cleared", note: "" })
      expect([out.ok, out.error?.tag]).toEqual([false, "HumanGateRequiredError"])
    }))
})

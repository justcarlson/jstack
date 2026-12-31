import { Effect, Schema } from "effect"
import { CliFailure, describe } from "../cli.mts"
import { guardActions } from "./guard.mts"

function contract<const Name extends string, const Actions extends readonly string[]>(
  name: Name,
  actions: Actions,
) {
  const action = Schema.Literals(actions)
  const input = Schema.Struct({ action, argv: Schema.Array(Schema.String) })
  const output = Schema.Struct({
    schema: Schema.Literal("jstack.receipt/1"),
    capability: Schema.Literal(name),
    action,
    ok: Schema.Boolean,
    exit_code: Schema.Int,
  })
  const decode = Schema.decodeUnknownEffect(input),
    encode = Schema.decodeUnknownEffect(output)
  const failure = (e: unknown) => new CliFailure(describe(e), 2)
  return {
    actions,
    input,
    output,
    request: (verb: string, argv: string[]) => decode({ action: verb, argv }).pipe(Effect.mapError(failure)),
    receipt: (verb: string, code: number) =>
      encode({
        schema: "jstack.receipt/1",
        capability: name,
        action: verb,
        ok: code === 0,
        exit_code: code,
      }).pipe(Effect.mapError(failure)),
  }
}
export const capabilities = {
  gate: contract("gate", [
    "proof",
    "test-budget",
    "mutate",
    "bench",
    "sprt",
    "distill",
    "guardrails",
    "spec",
    "debt",
    "prose",
  ]),
  wave: contract("wave", [
    "worker",
    "admit",
    "close",
    "status",
    "gate",
    "select",
    "checkpoint",
    "climb",
    "profiles",
    "snapshot",
    "route",
    "self-test",
  ]),
  ship: contract("ship", ["status", "pr-body", "review", "sync", "wait", "merge"]),
  guard: contract("guard", guardActions),
  eval: contract("eval", [
    "hooks",
    "scenarios",
    "ab-prepare",
    "ab-grade",
    "discover",
    "ci-timings",
    "ablate",
  ]),
  "validate-skills": contract("validate-skills", ["validate-skills"]),
  "ci-benchmark": contract("ci-benchmark", ["ci-benchmark"]),
  "check-privacy": contract("check-privacy", ["check-privacy"]),
  "test-budget": contract("test-budget", ["test-budget"]),
  install: contract("install", ["install"]),
  rig: contract("rig", ["rig"]),
  debt: contract("debt", ["debt"]),
  doctor: contract("doctor", ["doctor", "self-test"]),
}
export type Capability = keyof typeof capabilities

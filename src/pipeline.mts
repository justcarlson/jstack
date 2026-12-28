import { Effect } from "effect"
import { createEffectActor, createEffectLogic, setupEffect, waitFor } from "@xstate/effect"
import { CliFailure, describe } from "./cli.mts"

// Do not publish until both input collection and policy evaluation succeed.
export async function pipeline<A, B>(
  read: () => A | Promise<A>,
  decide: (a: A) => B,
  publish: (b: B) => number | void,
) {
  const problems: CliFailure[] = []
  const step = <T,>(work: () => T | Promise<T>) =>
    createEffectLogic({
      effect: () =>
        Effect.tryPromise({
          try: async () => work(),
          catch: (problem) => {
            const failure = problem instanceof CliFailure ? problem : new CliFailure(describe(problem), 2)
            problems.push(failure)
            return failure
          },
        }),
    })
  let input: A, decision: B
  const machine = setupEffect({
    actors: {
      collect: step(async () => {
        input = await read()
      }),
      evaluate: step(() => {
        decision = decide(input)
      }),
      commit: step(() => publish(decision) ?? 0),
    },
  }).createMachine({
    initial: "collecting",
    context: { code: 2 },
    states: {
      collecting: {
        invoke: { src: "collect", onDone: { target: "evaluating" }, onError: { target: "failed" } },
      },
      evaluating: {
        invoke: { src: "evaluate", onDone: { target: "publishing" }, onError: { target: "failed" } },
      },
      publishing: {
        invoke: {
          src: "commit",
          onDone: ({ event }) => ({ target: "done", context: { code: event.output } }),
          onError: { target: "failed" },
        },
      },
      failed: { type: "final" },
      done: { type: "final" },
    },
  })
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const actor = yield* createEffectActor(machine)
        return yield* waitFor(actor, (s) => s.matches("done") || s.matches("failed"))
      }),
    ),
  )
  for (const p of problems) console.error(p.message)
  process.exitCode = problems[0]?.code ?? result.context.code
}

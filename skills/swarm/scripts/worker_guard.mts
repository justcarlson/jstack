import { args, run, ensure, report } from "../../../src/cli.mts"
import { limit } from "../../../src/worker.mts"
run(() => {
  const a = args("tool-calls compactions"),
    calls = Number(a.need("tool-calls")),
    compactions = Number(a.need("compactions"))
  ensure(
    [calls, compactions].every((n) => Number.isSafeInteger(n) && n >= 0),
    "counts must be nonnegative",
    2,
  )
  const message = limit(calls, compactions)
  return report(
    message ? { _tag: "Refuse", problems: [message] } : { _tag: "Pass", message: "Within worker limits." },
  )
})

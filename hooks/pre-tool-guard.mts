import { attempt, read, parse, record, run } from "../src/cli.mts"
import { response } from "../src/guard.mts"
run(() => {
  const reply = response(record(attempt(() => parse(read(0)))), process.env)
  if (reply) console.log(JSON.stringify(reply))
})

import { event } from "./hook-input.mts"
import { response } from "./guard.mts"
import { envelope } from "./envelope.mts"
export function hook(mode: string) {
  const { valid, kind, p, invalid } = event()
  if (mode === "post-compact") p.hook_event_name = "PostCompact"
  const reply = valid
    ? response(p, process.env, process.argv.includes("--evaluate-only"))
    : envelope(kind, invalid, p.hook_event_name === "PostCompact")
  if (reply) console.log(JSON.stringify(reply))
}

import * as fs from "node:fs"
import { isAbsolute, join } from "node:path"
import { mkdir, sha, using, ensure } from "./cli.mts"
import { locked } from "./lock.mts"
export const limit = (calls: number, compactions: number) =>
  calls >= 300 || compactions > 2
    ? `Worker limit reached (${calls} tool calls, ${compactions} compactions). Stop and report partial results and remaining work.`
    : undefined
export function reserve(worker: string, compact: boolean, env: NodeJS.ProcessEnv) {
  const cache = isAbsolute(env.XDG_CACHE_HOME ?? "") ? env.XDG_CACHE_HOME! : join(env.HOME ?? "", ".cache")
  ensure(isAbsolute(cache), "missing worker cache")
  const dir = join(cache, "jstack/worker-guard"),
    path = join(dir, sha(worker))
  mkdir(dir)
  return locked(
    path + ".lock",
    () => {
      const f = fs.constants
      const fd = fs.openSync(path, f.O_RDWR | f.O_APPEND | f.O_CREAT | f.O_NOFOLLOW | f.O_NONBLOCK, 0o600)
      return using(
        () => {
          ensure(fs.fstatSync(fd).isFile(), "invalid worker state")
          const buf = Buffer.alloc(303)
          const events = buf.toString("ascii", 0, fs.readSync(fd, buf, 0, 303, 0))
          const reason = limit(events.split("T").length - 1, events.split("C").length - 1)
          if (!reason) {
            fs.writeSync(fd, compact ? "C" : "T")
            fs.fsyncSync(fd)
          }
          return reason
        },
        () => fs.closeSync(fd),
      )
    },
    5000,
  )
}

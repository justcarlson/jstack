import { Effect, Predicate } from "effect"
import * as fs from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  attempt,
  CliFailure,
  describe,
  ensure,
  fail,
  parse,
  read,
  record,
  stat,
  str,
  using,
  type Options,
} from "../cli.mts"
import { loadRig, validMeteredUrl } from "../rig.mts"
import type { SnapshotProvider } from "./ports.mts"
const configFile = (name: string) =>
  join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "jstack", name)
function bearer(value: unknown) {
  const token = str(value)
  ensure(/^[!-~]+$/.test(token), "invalid metered auth token")
  return token
}
export function meteredAuthFile(path = process.env.JSTACK_METERED_AUTH_FILE) {
  const raw = configFile("metered-auth.token")
  const file = path || (stat(raw) ? raw : configFile("metered-auth.json"))
  function check(info: fs.Stats) {
    ensure(
      info.isFile() && info.uid === process.getuid?.() && !(info.mode & 0o077),
      "unsafe metered auth file permissions",
    )
  }
  const before = stat(file)
  ensure(before, "missing metered auth file")
  check(before)
  const flags = fs.constants
  const fd = attempt(() => fs.openSync(file, flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK))
  ensure(fd !== undefined, "unsafe metered auth file")
  return using(
    () => {
      const opened = fs.fstatSync(fd)
      check(opened)
      ensure(before.dev === opened.dev && before.ino === opened.ino, "unsafe metered auth file")
      const text = read(fd)
      const token = attempt(() => {
        if (!file.endsWith(".json") && !text.trimStart().startsWith("{"))
          return bearer(text.replace(/\r?\n$/, ""))
        const data = record(parse(text))
        return bearer(data.token ?? data.key)
      })
      ensure(token, "invalid metered auth file")
      return token
    },
    () => fs.closeSync(fd),
  )
}
function snapshotUrl(a: Options) {
  const override = a.get("metered-snapshot-url", process.env.JSTACK_METERED_SNAPSHOT_URL)
  if (override) return override
  const config = configFile("rig.json")
  const file =
    a.get("rig", process.env.JSTACK_RIG_PATH) ||
    (stat(config) ? config : join(homedir(), ".config/jstack/rig.json"))
  ensure(fs.statSync(file, { throwIfNoEntry: false })?.isFile(), "missing metered snapshot rig")
  return str(record(loadRig(file).endpoints).metered_snapshot)
}
async function fetchSnapshot(a: Options) {
  const url = snapshotUrl(a)
  ensure(validMeteredUrl(url), "metered snapshot URL requires https or loopback http")
  const file = a.get("metered-auth-file", process.env.JSTACK_METERED_AUTH_FILE)
  const token =
    !file && process.env.JSTACK_METERED_AUTH_TOKEN !== undefined
      ? bearer(process.env.JSTACK_METERED_AUTH_TOKEN)
      : meteredAuthFile(file)
  // oxlint-disable-next-line executor/no-raw-fetch -- the standalone Node CLI needs redirect rejection and a bounded response stream
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(8000),
    headers: { accept: "application/json", "cache-control": "no-store", authorization: "Bearer " + token },
  })
  if (response.status !== 200) {
    await response.body?.cancel()
    fail("metered snapshot http " + response.status)
  }
  ensure(response.body, "invalid metered snapshot")
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    ensure(size <= 65536, "metered snapshot too large")
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString("utf8")
}
export const resolveSnapshot: SnapshotProvider = (a: Options) => {
  return Effect.tryPromise({
    try: async () => {
      const file = a.get("metered-snapshot", process.env.JSTACK_METERED_SNAPSHOT)
      if (file) ensure(stat(file)?.isFile(), "missing metered snapshot")
      const text = file ? read(file) : await fetchSnapshot(a)
      const snap = attempt(() => parse(text))
      ensure(Predicate.isObject(snap), "invalid metered snapshot")
      return { source: file ? "file" : "live", snap }
    },
    catch: (e) => (e instanceof CliFailure ? describe(e) : "metered snapshot fetch failed"),
  }).pipe(Effect.result)
}

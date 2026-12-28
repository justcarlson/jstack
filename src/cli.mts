import { Effect, Match, Result, Predicate } from "effect"
import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { join, dirname, basename } from "node:path"
import { tmpdir } from "node:os"

export class CliFailure extends Error {
  readonly code: number
  constructor(message: string, code: number) {
    super(message)
    this.code = code
  }
}
// Normalize synchronous OS and argument failures once at the Effect entry point.
export function fail(message: string, code = 1): never {
  // oxlint-disable-next-line executor/no-try-catch-or-throw -- abort the current synchronous transaction before any further writes
  throw new CliFailure(message, code)
}
export const describe = (problem: unknown) => (Predicate.isError(problem) ? problem.message : String(problem))
export const attempt = <T,>(read: () => T) => Result.getOrUndefined(Result.try(read))
export function ensure(ok: unknown, message: string, code = 1): asserts ok {
  if (!ok) fail(message, code)
}
export function run(f: () => number | void, code = 2) {
  const command = Effect.try({
    try: f,
    catch: (problem) => (problem instanceof CliFailure ? problem : new CliFailure(describe(problem), code)),
  })
  process.exitCode =
    Effect.runSync(
      command.pipe(
        Effect.catch((failure) =>
          Effect.sync(() => {
            console.error(failure.message)
            return failure.code
          }),
        ),
      ),
    ) ?? 0
}
export const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex")
export const now = () => new Date().toISOString().replace(/\.\d+Z$/, "Z")
export const read = (path: string | number) => fs.readFileSync(path, "utf8")
export const list = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [])
export const mkdir = (path: string) => fs.mkdirSync(path, { recursive: true, mode: 0o700 })
export const remove = (path: string) => fs.rmSync(path, { force: true, recursive: true })
export const stat = (path: string) => fs.lstatSync(path, { throwIfNoEntry: false })
export const json = (data: unknown) => JSON.stringify(data, null, 2) + "\n"
export const output = (data: unknown) => process.stdout.write(json(data))
export type Doc = Record<string, unknown>
export function parse<T = unknown>(text: string): T {
  // oxlint-disable-next-line executor/no-json-parse -- wire decoder for opaque JSON files and subprocess output
  return JSON.parse(text)
}
export const load = <T = Doc,>(file: string) => parse<T>(read(file))
export const record = (v: unknown): Doc => (Predicate.isObject(v) ? v : {})
export const str = (v: unknown) => (typeof v === "string" ? v : "")
export const array = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
export const docs = (v: unknown) => array(v).map(record)
export const compact = (value: unknown): string =>
  Array.isArray(value)
    ? "[" + value.map(compact).join(",") + "]"
    : Predicate.isObject(value)
      ? "{" +
        Object.keys(value)
          .sort()
          .map((k) => JSON.stringify(k) + ":" + compact(value[k]))
          .join(",") +
        "}"
      : JSON.stringify(value)
export function using<T>(body: () => T, release: () => void): T {
  // oxlint-disable-next-line executor/no-try-catch-or-throw -- synchronous file descriptors must close even on OS errors
  try {
    return body()
  } finally {
    release()
  }
}
export function temporary<T>(fn: (dir: string) => T) {
  const path = fs.mkdtempSync(join(tmpdir(), "jstack-"))
  return using(
    () => fn(path),
    () => remove(path),
  )
}
export function syncDir(dir: string) {
  const fd = fs.openSync(dir, "r")
  using(
    () => fs.fsyncSync(fd),
    () => fs.closeSync(fd),
  )
}
export function atomic(file: string, data: string | Buffer, mode = 0o600) {
  const parent = dirname(file)
  mkdir(parent)
  const tmp = fs.mkdtempSync(join(parent, ".write-")),
    name = join(tmp, "new")
  using(
    () => {
      const fd = fs.openSync(name, "wx", mode)
      using(
        () => {
          fs.writeFileSync(fd, data)
          fs.fsyncSync(fd)
        },
        () => fs.closeSync(fd),
      )
      fs.renameSync(name, file)
      syncDir(parent)
    },
    () => remove(tmp),
  )
}
export function proc(
  argv: string[],
  cwd = process.cwd(),
  opts: Partial<SpawnSyncOptionsWithStringEncoding> = {},
) {
  const child = spawnSync(argv[0]!, argv.slice(1), {
    cwd,
    maxBuffer: 128 * 1024 * 1024,
    timeout: 30000,
    ...opts,
    encoding: "utf8",
  })
  return {
    status:
      child.status ?? ((child.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" ? 124 : 127),
    stdout: child.stdout ?? "",
    stderr: child.stderr ?? child.error?.message ?? "",
    signal: child.signal,
  }
}
export function exec(argv: string[], cwd = process.cwd()) {
  const r = proc(argv, cwd)
  ensure(r.status === 0, r.stderr.trim() || argv[0] + " failed", 2)
  return r.stdout.trimEnd()
}
export function args(
  values: string,
  flags = "",
  input: string[] | { usage: string } = process.argv.slice(2),
) {
  const argv = Array.isArray(input) ? input : process.argv.slice(2)
  const multi = new Map<string, string[]>(),
    pos: string[] = [],
    tail: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i] === "-h" ? "--help" : argv[i]!
    if (x === "--") {
      tail.push(...argv.slice(i + 1))
      break
    }
    if (!x.startsWith("--")) {
      pos.push(x)
      continue
    }
    if (x === "--help" && (!Array.isArray(input) || !flags.split(" ").includes("help"))) {
      const words = Array.isArray(input) ? "" : input.usage
      const options = [
        ...values
          .split(" ")
          .filter(Boolean)
          .map((k) => "--" + k + " VALUE"),
        ...flags
          .split(" ")
          .filter((k) => k && k !== "help")
          .map((k) => "--" + k),
      ]
      console.log(
        ["Usage", basename(process.argv[1]!), words, "[options]"].filter(Boolean).join(" ") +
          "\n  " +
          options.join("\n  "),
      )
      process.exit(0)
    }
    const key = x.slice(2).split("=")[0]!
    const flag = flags.split(" ").includes(key)
    ensure(flag || values.split(" ").includes(key), "unknown option --" + key, 2)
    const value = x.includes("=") ? x.slice(key.length + 3) : flag ? "true" : argv[++i]
    ensure(value !== undefined && (x.includes("=") ? !flag : !value.startsWith("--")), "invalid --" + key, 2)
    multi.set(key, [...(multi.get(key) ?? []), value])
  }
  const get = (key: string, fallback = "") => multi.get(key)?.at(-1) ?? fallback
  const need = (key: string) => get(key) || fail("required: --" + key, 2)
  const num = (key: string, defaultValue: number) => {
    const value = Number(get(key, String(defaultValue)))
    ensure(Number.isFinite(value), "invalid --" + key, 2)
    return value
  }
  return {
    pos,
    tail,
    get,
    need,
    num,
    has: (key: string) => multi.has(key),
    all: (key: string) => multi.get(key) ?? [],
    multi,
  }
}
export type Options = ReturnType<typeof args>
export type Verdict =
  | { readonly _tag: "Pass"; readonly message: string }
  | { readonly _tag: "Refuse"; readonly problems: readonly string[] }
export const report = (v: Verdict) =>
  Match.value(v).pipe(
    Match.tag("Pass", ({ message }) => {
      if (message) console.log(message)
      return 0
    }),
    Match.tag("Refuse", ({ problems }) => {
      for (const p of problems) console.error(p)
      return 1
    }),
    Match.exhaustive,
  )

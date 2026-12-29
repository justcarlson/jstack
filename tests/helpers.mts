import { it, expect } from "@effect/vitest"
import { Effect } from "effect"
import { dirname, resolve } from "node:path"
import { proc, temporary, exec, atomic, load } from "../src/cli.mts"

export const root = resolve(import.meta.dirname, "..")
export const fixture = <T,>(name: string) => load<T>(resolve(import.meta.dirname, "fixtures", name + ".json"))
export const test = (name: string, f: (d: string) => void) =>
  it.effect(name, () => Effect.sync(() => temporary(f)), 60000)
export const env = (d: string, extra: NodeJS.ProcessEnv = {}) => ({
  HOME: d,
  PATH: d + ":" + dirname(process.execPath) + ":/usr/bin:/bin",
  LC_ALL: "C",
  ...extra,
})
export const cli = (
  d: string,
  command: string,
  args: string[] = [],
  input = "",
  extra: NodeJS.ProcessEnv = {},
) => {
  const [path, ...prefix] = command.split(" ")
  return proc([process.execPath, resolve(root, path!), ...prefix, ...args], d, { input, env: env(d, extra) })
}
export const ok = (r: ReturnType<typeof proc>) => {
  expect(r.status, r.stderr + r.stdout).toBe(0)
  return r.stdout.trim()
}
export const git = (d: string, ...args: string[]) => exec(["git", ...args], d)
export function repo(d: string) {
  git(d, "init", "-b", "feature")
  for (const [key, value] of Object.entries({
    "user.name": "Test",
    "user.email": "test@example.org",
    "commit.gpgsign": "false",
    "core.hooksPath": "/dev/null",
  }))
    git(d, "config", key, value)
  atomic(d + "/app.mts", "export const live = true\n")
  git(d, "add", ".")
  git(d, "commit", "-m", "initial")
}

// Stop the child at the last publication syscall, after all staging writes.
export function interruptPublish(d: string, destination: string) {
  const file = d + "/fault.mjs"
  atomic(
    file,
    `import fs from "node:fs"
import {resolve} from "node:path"
import {syncBuiltinESMExports} from "node:module"
const rename=fs.renameSync
fs.renameSync=(source,target)=>{
 if(resolve(target)===process.env.INTERRUPT_TARGET)process.exit(86)
 return rename(source,target)
}
syncBuiltinESMExports()
`,
  )
  return { NODE_OPTIONS: "--import=" + file, INTERRUPT_TARGET: destination }
}

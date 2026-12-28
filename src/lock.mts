import { hostname } from "node:os"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import { attempt, ensure, fail, json, list, load, mkdir, remove, stat, using } from "./cli.mts"
import { Result } from "effect"

const host = hostname()
const delay = new Int32Array(new SharedArrayBuffer(4))
export const sleep = (ms: number) => Atomics.wait(delay, 0, 0, ms)
type Owner = { nonce: string; pid: number; host: string; startedAt: number }
function release(dir: string, nonce: string) {
  // A concurrent reaper can only unlink this ticket, never a successor's.
  fs.rmSync(join(dir, nonce), { force: true })
  attempt(() => fs.rmdirSync(dir))
}
function abandoned(file: string, nonce?: string) {
  const info = stat(file)
  if (!info?.isFile()) return false
  const owner = attempt(() => load<Owner>(file))
  if (
    !owner ||
    !Number.isSafeInteger(owner.pid) ||
    owner.pid <= 0 ||
    !owner.host ||
    !owner.nonce ||
    (nonce && owner.nonce !== nonce)
  )
    return Date.now() - info.mtimeMs > 2000
  if (owner.host !== host) return false
  const alive = Result.try(() => process.kill(owner.pid, 0))
  return Result.isFailure(alive) && (alive.failure as NodeJS.ErrnoException).code === "ESRCH"
}
function recover(dir: string) {
  const info = stat(dir)
  if (!info) return
  ensure(info.isDirectory() && !info.isSymbolicLink(), "invalid lock " + dir)
  const entries = attempt(() => list(dir)) ?? []
  if (!entries.length) {
    attempt(() => fs.rmdirSync(dir))
    return
  }
  for (const nonce of entries) if (abandoned(join(dir, nonce), nonce)) release(dir, nonce)
}
export function acquire(path: string, wait = 30000, busyCode = 1) {
  const dir = path + ".d",
    nonce = randomUUID()
  mkdir(dirname(path))
  const stage = fs.mkdtempSync(path + ".claim-")
  const owner: Owner = { nonce, pid: process.pid, host, startedAt: Date.now() }
  // O_EXCL creates a complete ticket before rename publishes the nonempty directory.
  fs.writeFileSync(join(stage, nonce), json(owner), { flag: "wx", mode: 0o600 })
  const deadline = performance.now() + wait
  for (;;) {
    const result = Result.try(() => fs.renameSync(stage, dir))
    if (Result.isSuccess(result)) break
    if (!["EEXIST", "ENOTEMPTY"].includes((result.failure as NodeJS.ErrnoException).code ?? "")) {
      remove(stage)
      fail("cannot acquire " + path + ": " + result.failure)
    }
    recover(dir)
    if (performance.now() >= deadline && stat(dir)) {
      remove(stage)
      fail("already locked: " + path, busyCode)
    }
    sleep(5 + Math.random() * 16)
  }
  // The directory serializes reapers. Publish the complete ticket at the
  // interoperable lock path without ever replacing a live exclusive creator.
  const linked = Result.try(() => {
    for (;;) {
      const claim = Result.try(() => fs.linkSync(join(dir, nonce), path))
      if (Result.isSuccess(claim)) return
      ensure((claim.failure as NodeJS.ErrnoException).code === "EEXIST", "cannot publish " + path)
      if (abandoned(path)) {
        fs.rmSync(path, { force: true })
        continue
      }
      ensure(performance.now() < deadline, "already locked: " + path, busyCode)
      sleep(5 + Math.random() * 16)
    }
  })
  if (Result.isFailure(linked)) {
    release(dir, nonce)
    fail(String(linked.failure), busyCode)
  }
  return () =>
    using(
      () => {
        if (attempt(() => load<Owner>(path).nonce) === nonce) fs.unlinkSync(path)
      },
      () => release(dir, nonce),
    )
}
export function locked<T>(path: string, fn: () => T, wait = 30000, busyCode = 1) {
  return using(fn, acquire(path, wait, busyCode))
}

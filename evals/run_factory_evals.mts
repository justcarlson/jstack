import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { json, parse, record, remove, str, type Doc } from "../src/cli.mts"

const home = mkdtempSync(join(tmpdir(), "factory-eval-"))
const push = randomUUID(),
  read = randomUUID()
const actor = { actorType: "agent", actorId: "fixture" }
const reason = "cannot_reproduce"
const root = "/api/work-items"
const task = root + "/work"
const claim = { ...actor, expiresAt: Date.now() + 60000 }
let item = { id: "work", state: "Formalized" }
const server = createServer(async (req, res) => {
  const get = req.method === "GET"
  const respond = (code: number, value: unknown) =>
    res.writeHead(code, { "content-type": "application/json" }).end(json(value))
  if (req.headers.authorization !== "Bearer " + (get ? read : push)) return respond(401, { error: push })
  if (req.url === root && get) return respond(200, [item])
  if (req.url === task && get) return respond(200, { item })
  if (req.url === root + "/redirect") return res.writeHead(302, { location: task }).end()
  if (req.url === root + "/expired/claim")
    return respond(200, { id: "expired", state: "Claimed", claim: { ...claim, expiresAt: 1 } })
  if (req.url === root + "/wrong") return respond(200, { item })
  if (req.method !== "POST" || !req.headers["content-type"]?.startsWith("application/json"))
    return respond(400, {})
  let body = ""
  for await (const chunk of req) body += chunk
  if (req.url === task + "/claim" && item.state === "Formalized") {
    assert.deepEqual(parse(body), { ...actor, ttlMs: 60000 })
    item = { ...item, state: "Claimed" }
    return respond(200, { ...item, claim, payload: push })
  }
  if (req.url === root + "/fix/stop") {
    assert.deepEqual(parse(body), { actor, reason: "remediated" })
    return respond(200, { id: "fix", state: "Stopped", stopReason: "remediated" })
  }
  if (req.url === task + "/stop" && item.state === "Claimed") {
    assert.deepEqual(parse(body), { actor, reason })
    item = { ...item, state: "Stopped" }
    return respond(200, { ...item, stopReason: reason })
  }
  return respond(409, { error: push })
})

const check = Effect.gen(function* () {
  server.listen(0, "127.0.0.1")
  yield* Effect.promise(() => once(server, "listening"))
  const address = server.address()
  assert(address && typeof address === "object")
  const env = {
    HOME: home,
    JSTACK_WAVE_STATE: join(home, "ledger"),
    T3CODE_THREAD_ID: actor.actorId,
    FACTORY_CORE_URL: "http://127.0.0.1:" + address.port,
    FACTORY_CORE_PUSH_TOKEN: push,
    FACTORY_CORE_READ_TOKEN: read,
  }
  const run = Effect.fnUntraced(function* (argv: string, code = 0, extra: NodeJS.ProcessEnv = {}) {
    const result = yield* Effect.promise(
      () =>
        new Promise<{ status: unknown; stdout: string; stderr: string }>((done) =>
          execFile(
            process.execPath,
            [join(import.meta.dirname, "../bin/jstack.mjs"), "wave", ...argv.split(" ")],
            { cwd: home, env: { ...env, ...extra } },
            (err, stdout, stderr) => done({ status: err?.code ?? 0, stdout, stderr }),
          ),
        ),
    )
    assert(![read, push].some((secret) => (result.stdout + result.stderr).includes(secret)))
    assert.equal(result.status, code, argv)
    const reply = parse<Doc>(result.stdout)
    assert.equal(reply.ok, code === 0)
    return reply
  })
  assert.deepEqual((yield* run("status")).items, [item])
  yield* run("status --task-id wrong", 2)
  yield* run("status --task-id redirect", 2)
  yield* run("status", 3, { FACTORY_CORE_READ_TOKEN: undefined })
  yield* run("admit --task-id work", 2, { FACTORY_CORE_PUSH_TOKEN: undefined })
  yield* run("admit --task-id expired", 2)
  yield* run("status -- --help", 2)
  yield* run("status", 2, { FACTORY_CORE_URL: "http://example.invalid" })
  const admit = "admit --task-id work --ttl-seconds 60"
  assert.equal((yield* run(admit)).lease_id, "work")
  yield* run(admit, 3)
  yield* run("close --lease-id work", 2)
  yield* run("close --lease-id work --reason " + reason)
  yield* run("close --lease-id fix --reason bogus", 2)
  yield* run("close --lease-id fix --reason remediated")
  yield* run("status --backend factory-core --task-id work", 0)
  yield* run("status --backend=factory-core --task-id work", 0)
  yield* run("admit --backend factory-core --task-id work", 2, { FACTORY_CORE_PUSH_TOKEN: undefined })
  yield* run("status -- --backend local", 2)
  yield* run("status --backend local --task-id work", 2)
  yield* run("status --state ledger --task-id work", 2)
  yield* run("close --lease-id work --state ledger --reason cannot_reproduce", 2)
  yield* run("status --backend", 2)
  yield* run("status --backend=", 2)
  yield* run("status --backend bogus", 2)
  yield* run("status --backend local --backend factory-core", 2)
  yield* run("route --backend local --role research", 2)
  assert.deepEqual((yield* run("status --task-id work")).item, { id: "work", state: "Stopped" })
  assert.deepEqual(readdirSync(home), [])
  const snap = {
    observed_at: new Date().toISOString(),
    remaining_usd: "100",
    cycle_reset: new Date(Date.now() + 86400000).toISOString(),
    elapsed_cycle_pct: 50,
    net_spent_pct: 50,
  }
  const snapFile = join(home, "snap.json")
  writeFileSync(snapFile, json(snap))
  const admitted = yield* run(
    'admit --pool metered --profile epic-scout --provider opencode --model venice-gateway/swarm-deepseek-v4-1-flash-1214 --options {"variant":"low"} --task-id t --run-id r --wave-id w --metered-snapshot ' +
      snapFile,
  )
  const localLease = str(record(admitted.lease).lease_id)
  assert.match(localLease, /^lease-[0-9a-f]{16}$/)
  assert.deepEqual((yield* run("status --backend local")).counts, { active: 1 })
  assert.equal(record((yield* run("close --lease-id " + localLease)).lease).status, "closed")
  assert.deepEqual((yield* run("status --backend local")).counts, { closed: 1 })
  assert.deepEqual((yield* run("status --backend factory-core --task-id work")).item, {
    id: "work",
    state: "Stopped",
  })
  yield* run("status --backend factory-core", 2, {
    FACTORY_CORE_URL: undefined,
    FACTORY_CORE_PUSH_TOKEN: undefined,
    FACTORY_CORE_READ_TOKEN: undefined,
  })
  console.log("ok: factory claims, explicit stops, scoped credentials, no redirects or local fallback")
})
await Effect.runPromise(
  check.pipe(
    Effect.ensuring(
      Effect.sync(() => {
        server.close()
        remove(home)
      }),
    ),
  ),
)

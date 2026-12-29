import { Schema } from "effect"
import { join } from "node:path"
import { args, atomic, attempt, ensure, exec, json, load, output, parse, sha, stat } from "./cli.mts"
import { locked } from "./lock.mts"
import { treeHash } from "./tree.mts"

const Head = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/))
const Observation = Schema.Struct({
  pr: Schema.NonEmptyString,
  head: Head,
  tree: Head,
  checks: Schema.Boolean,
  review: Schema.Literals(["APPROVE", "SKIP_LOW_RISK", "PENDING", "CHANGES"]),
  unresolved: Schema.Int,
  full_stop: Schema.Boolean,
  state: Schema.Literals(["open", "queued", "merged", "closed", "unknown"]),
  absent_key: Schema.optionalKey(Schema.NonEmptyString),
  merged_head: Schema.optionalKey(Head),
})
export type Observation = typeof Observation.Type
const decodeObservation = Schema.decodeUnknownSync(Observation)
const Intent = Schema.Struct({
  schema: Schema.Literal("jstack.ship/1"),
  pr: Schema.NonEmptyString,
  head: Head,
  tree: Head,
  key: Schema.NonEmptyString,
  state: Schema.Literals(["pending", "queued", "merged"]),
})
const decodeIntent = Schema.decodeUnknownSync(Intent)
type Intent = typeof Intent.Type
export type Grant = { pr: string; head: string; tree: string; merge: boolean; full_stop: boolean }
export function readiness(view: Observation, grant: Grant, proof: boolean, child = false) {
  const reasons: string[] = []
  if (view.state !== "open") reasons.push(view.state)
  if (child || grant.merge !== true || grant.full_stop !== false || view.full_stop !== false)
    reasons.push("authority")
  if (
    !/^[0-9a-f]{40}$/.test(view.head) ||
    view.head !== grant.head ||
    view.pr !== grant.pr ||
    view.tree !== grant.tree
  )
    reasons.push("stale grant")
  if (!proof) reasons.push("proof")
  if (!view.checks) reasons.push("checks")
  if (view.unresolved !== 0 || !["APPROVE", "SKIP_LOW_RISK"].includes(view.review)) reasons.push("review")
  return { ready: !reasons.length, reasons }
}
type Port = {
  observe: (key?: string) => Observation
  authorize: (view: Observation) => ReturnType<typeof readiness>
  send: (intent: Intent) => void
}
export function reconcile(store: string, pr: string, port: Port, submit = false) {
  return locked(store + ".lock", () => {
    const prior = stat(store) ? decodeIntent(load(store)) : undefined
    const read = (key = prior?.key) => {
      const view = decodeObservation(port.observe(key))
      ensure(view.pr === pr && (!prior || prior.pr === pr), "wrong PR receipt")
      return view
    }
    function save(intent: Intent) {
      atomic(store, json(decodeIntent(intent)))
      return intent
    }
    function reconcileIntent(intent: Intent, view: Observation) {
      if (view.state === "merged" && view.merged_head === intent.head)
        return save({ ...intent, state: "merged" })
      if (view.state === "queued" && view.head === intent.head) return save({ ...intent, state: "queued" })
      return intent
    }
    const view = read()
    // An open PR alone cannot distinguish a lost request from delayed visibility.
    // Never send twice for an unresolved or acknowledged intent.
    if (
      prior &&
      (!submit || prior.state === "merged" || view.state !== "open" || view.absent_key !== prior.key)
    )
      return reconcileIntent(prior, view)
    const ready = port.authorize(view)
    if (!submit || !ready.ready) return ready
    const { head, tree } = view
    const intent = save({
      schema: "jstack.ship/1",
      pr,
      head,
      tree,
      key: sha(json([pr, head, tree])),
      state: "pending",
    })
    const fresh = read(intent.key)
    if (
      (prior && fresh.absent_key !== intent.key) ||
      fresh.head !== head ||
      fresh.tree !== tree ||
      !port.authorize(fresh).ready
    )
      return intent
    port.send(intent)
    return reconcileIntent(intent, read(intent.key))
  })
}
export function ship(action: string) {
  const a = args("pr driver grant repo store snapshot", "json")
  const pr = a.need("pr"),
    repo = a.get("repo", "."),
    store = a.get("store", join(repo, ".proof", "ship-" + sha(pr) + ".json"))
  const submit = action === "merge"
  const child = /^thread:(delegated-task|subagent):/.test(
    decodeURIComponent(process.env.T3CODE_THREAD_ID ?? "").trim(),
  )
  ensure(
    !submit || (!child && a.has("driver") && !a.has("snapshot")),
    "only an owner with a live driver may submit",
  )
  const result = reconcile(
    store,
    pr,
    {
      observe: (key) =>
        decodeObservation(
          a.has("snapshot")
            ? load(a.need("snapshot"))
            : parse(exec([a.need("driver"), "observe", pr, ...(key ? [key] : [])], repo)),
        ),
      authorize: (view) => {
        const file = a.need("grant")
        const owner = stat(file)
        ensure(
          owner?.isFile() && owner.uid === process.getuid?.() && !(owner.mode & 0o077),
          "expected private owner grant",
        )
        const grant = load<Grant>(file)
        const proof = attempt(() => load(join(repo, ".proof/pack.json")))
        const valid =
          proof?.schema === "jstack.proof/1" &&
          proof.head_sha === view.head &&
          proof.verified_head_sha === view.head &&
          exec(["git", "rev-parse", "HEAD"], repo) === view.head &&
          exec(["git", "rev-parse", "HEAD^{tree}"], repo) === view.tree &&
          !!proof.verified_tree_hash &&
          proof.verified_tree_hash === treeHash(repo) &&
          !exec(["git", "status", "--porcelain", "--untracked-files=no"], repo) &&
          !["blocked", "partial"].includes(String(proof.status))
        return readiness(view, grant, valid, child)
      },
      send: (intent) => {
        exec([a.need("driver"), "merge", pr, intent.head, intent.tree, intent.key], repo)
      },
    },
    submit,
  )
  output(result)
  return ("ready" in result ? result.ready : result.state === "merged") ? 0 : 1
}

const query = `
query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      url state headRefOid baseRefName mergeStateStatus
      author { login }
      baseRef { target { oid } }
      comments(last: 100) { nodes { id url body createdAt updatedAt author { login __typename } } }
      reviews(last: 100) {
        nodes { id url state body createdAt submittedAt commit { oid } author { login __typename } }
      }
      reviewThreads(last: 100) {
        nodes {
          isResolved path line
          comments(first: 100) { nodes { id url body author { login __typename } } }
        }
      }
    }
  }
}
`

import { Match, Result } from "effect"
import { join } from "node:path"
import { homedir } from "node:os"
import { writeSync } from "node:fs"
import {
  attempt,
  args,
  fail,
  proc,
  parse,
  ensure,
  record,
  str,
  docs,
  atomic,
  json,
  run,
  load,
  stat,
  sha,
  describe,
  CliFailure,
  type Doc,
} from "../../../src/cli.mts"
import { locked, sleep } from "../../../src/lock.mts"

const transient =
  /HTTP (5\d\d|429)|rate limit|timed? ?out|connection (reset|refused)|EOF|temporar|could not resolve host|TLS handshake|Something went wrong/i
function gh(argv: string[], allowed = [0], retry = 0): string {
  const r = proc(["gh", ...argv], undefined, { timeout: 120000 })
  const temporary = r.status !== 0 && (r.status === 124 || transient.test(r.stderr))
  if (!temporary && allowed.includes(r.status)) {
    if (!r.stdout.trim() && argv[0] === "pr" && argv[1] === "checks") {
      if (r.stderr.includes("no checks reported")) return "[]"
      fail(r.stderr || "gh pr checks returned no data")
    }
    return r.stdout.trim()
  }
  const message = r.stderr.trim().split("\n").at(-1) || "gh exited " + r.status
  if (!temporary || retry === 4) fail(message, temporary ? 75 : 1)
  console.error(message + "; retrying")
  sleep(2000 * 2 ** retry)
  return gh(argv, allowed, retry + 1)
}
const lines = (s: string) => s.split("\n").filter(Boolean)
function protections(repo: string, base: string, skip: boolean) {
  const required = new Set<string>()
  for (const [path, jq] of [
    [
      "rules/branches/" + base,
      '.[] | select(.type == "required_status_checks") | .parameters.required_status_checks[].context',
    ],
    ["branches/" + base + "/protection/required_status_checks", ".contexts[]?, .checks[]?.context"],
  ] as const) {
    const result = Result.try(() => gh(["api", "repos/" + repo + "/" + path, "--jq", jq]))
    if (Result.isFailure(result)) {
      if (result.failure instanceof CliFailure && result.failure.code === 75) fail(result.failure.message, 75)
      if (!describe(result.failure).includes("404")) console.error(describe(result.failure))
    } else for (const name of lines(result.success)) required.add(name)
  }
  const workflows = () =>
    lines(
      gh([
        "api",
        "repos/" + repo + "/actions/workflows",
        "--paginate",
        "--jq",
        '.workflows[] | select(.state == "active") | .path',
      ]),
    )
      .filter((p) => p.startsWith(".github/workflows/"))
      .some((path) => {
        const source = gh([
          "api",
          "-H",
          "Accept: application/vnd.github.raw",
          "repos/" + repo + "/contents/" + path,
        ]).replace(/#.*/g, "")
        return /\bpull_request(?:_target)?\b/.test(
          source.match(/^["']?on["']?\s*:[^\n]*(?:\n(?:[ \t]+[^\n]*|(?=\n)))*/m)?.[0] ?? "",
        )
      })
  return { base, required, zero: !required.size && (skip || attempt(workflows) === false) }
}
const rank: Record<string, number> = { fail: 4, cancel: 3, pending: 2, pass: 1, skipping: 0 }
const bots = {
  codex: "chatgpt-codex-connector",
  greptile: "greptile",
  macroscope: "macroscope",
  coderabbit: "coderabbit",
}
const bot = (name: string) =>
  Object.entries(bots).find(([, needle]) => name.toLowerCase().includes(needle))?.[0]
const login = (node: Doc) => str(record(node.author).login)
const nodes = (v: unknown) => docs(record(v).nodes)
const date = (n: Doc) => str(n.updatedAt || n.submittedAt || n.createdAt)
const snippet = (n: Doc) =>
  str(n.body)
    .replace(/<!--.*?-->/gs, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100)
type Snapshot = {
  reported: string[]
  summaries: Record<string, string>
  base_oid: string
  merge_state: string
  gating_seen: boolean
}
type Delivery = { snapshot: Snapshot; lines: string[]; exit: number | null }
function classify(
  pr: Doc,
  checks: Map<string, Doc>,
  policy: ReturnType<typeof protections>,
  prior: Snapshot | undefined,
  previous: string,
  until: string,
  repo: string,
  number: string,
) {
  const snapshot = structuredClone(
    prior ?? { reported: [], summaries: {}, base_oid: "", merge_state: "", gating_seen: false },
  )
  const events: string[] = [],
    reported = new Set(snapshot.reported)
  const emit = (key: string, line: string) => {
    if (!reported.has(key) && prior) events.push(line)
    reported.add(key)
  }
  const head = str(pr.headRefOid),
    short = head.slice(0, 7),
    base = policy.base,
    oid = str(record(record(pr.baseRef).target).oid)
  const comments = nodes(pr.comments),
    reviews = nodes(pr.reviews),
    threads = nodes(pr.reviewThreads)
  const gate = policy.required.size ? [...policy.required] : [...checks.keys()].filter((k) => !bot(k))
  const bucket = (k: string) => str(checks.get(k)?.bucket) || "pending"
  const failures = gate
    .filter((k) => ["fail", "cancel"].includes(bucket(k)))
    .map((k) => {
      const msg = (policy.required.size ? "required " : "") + "check failed: " + k + " " + checks.get(k)?.link
      emit("fail:" + head + ":" + k + ":" + checks.get(k)?.link, msg)
      return msg
    })
  const watched = [...checks.keys()].filter((k) => bot(k) !== "coderabbit").sort()
  const signature = JSON.stringify([head, base, oid, watched.map((k) => [k, bucket(k)])])
  const complete = (policy.zero || gate.length > 0) && gate.every((k) => bucket(k) !== "pending")
  const green = complete && signature === previous && !failures.length
  const mine = [login(pr), str(pr.viewer)]
  function comment(n: Doc, kind: string) {
    if (mine.includes(login(n))) return
    emit("c:" + n.id, `${kind} from ${login(n)}: ${snippet(n)} ${n.url}`)
  }
  for (const n of comments)
    if (
      !bot(login(n)) &&
      !(
        record(n.author).__typename === "Bot" &&
        /github-actions|vercel|netlify|railway|cloudflare/.test(login(n))
      )
    )
      comment(n, "comment")
  for (const n of reviews)
    if (
      record(n.author).__typename !== "Bot" &&
      (snippet(n) || ["APPROVED", "CHANGES_REQUESTED"].includes(str(n.state)))
    )
      comment(n, "review " + n.state)
  const unresolved: string[] = []
  for (const thread of threads) {
    const replies = nodes(thread.comments)
    if (!thread.isResolved && replies.length) unresolved.push(str(replies[0]!.url))
    replies.forEach((v, i) =>
      comment(v, (i ? "thread reply" : "new thread") + " on " + thread.path + ":" + (thread.line ?? "")),
    )
  }
  type Bot =
    | { readonly _tag: "Pending" }
    | { readonly _tag: "Done" }
    | { readonly _tag: "Blocked"; message: string }
    | { readonly _tag: "Stale"; message: string }
  const states: Bot[] = []
  const statuses: string[] = []
  for (const name of Object.keys(bots)) {
    const own = (v: Doc) => bot(login(v)) === name
    const summaries = comments.filter(own),
      reviewsByBot = reviews.filter(own),
      ci = [...checks.keys()].filter((k) => bot(k) === name)
    if (!summaries.length && !reviewsByBot.length && !ci.length) continue
    const ids = [...summaries, ...reviewsByBot]
      .sort((x, y) => date(y).localeCompare(date(x)))
      .flatMap((n) => {
        const raw = str(n.body).match(/<!--\s*codex-review-state:v1\s*(\{.*?\})\s*-->/s)?.[1]
        const data = raw && attempt(() => parse<Doc>(raw))
        if (!data) return []
        const review = record(data.code_review ?? data),
          sha = str(review.commit_sha).toLowerCase()
        return [
          {
            same: sha.length >= 7 && head.startsWith(sha),
            sha,
            done: ["completed", "complete", "done", "skipped"].includes(str(review.status).toLowerCase()),
            blocked: review.has_unresolved_findings,
            url: n.url,
          },
        ]
      })
    const state = ids.find((s) => s.same) ?? ids[0]
    function verdict(): Bot {
      if (name === "codex" && state) {
        if (!state.done) return { _tag: "Pending" }
        if (!state.same)
          return {
            _tag: "Stale",
            message: `stale codex review on ${short} (last reviewed ${state.sha.slice(0, 7)}); comment '@codex review' to re-run`,
          }
        const ownThreads = threads.filter((t) => own(nodes(t.comments)[0] ?? {}))
        if (state.blocked && (!ownThreads.length || ownThreads.some((t) => !t.isResolved)))
          return { _tag: "Blocked", message: "codex unresolved findings on " + short + ": " + state.url }
        return { _tag: "Done" }
      }
      const done = ci.length
        ? ci.every((k) => bucket(k) !== "pending")
        : reviewsByBot.some((r) => record(r.commit).oid === head) ||
          (name !== "codex" && summaries.some((s) => str(s.body).includes(short)))
      return done ? { _tag: "Done" } : { _tag: "Pending" }
    }
    const v = verdict(),
      key = "bot:" + name + ":" + head,
      wasDone = reported.has(key)
    if (name !== "coderabbit") {
      states.push(v)
      snapshot.gating_seen = true
    }
    statuses.push(
      name +
        " " +
        Match.value(v).pipe(
          Match.tag("Done", () => "done"),
          Match.tag("Pending", () => "pending"),
          Match.tag("Blocked", () => "blocked"),
          Match.tag("Stale", () => "stale"),
          Match.exhaustive,
        ),
    )
    if ("message" in v && v.message.startsWith("stale"))
      emit("codex-stale:" + head + ":" + state?.sha, v.message)
    else if (statuses.at(-1) !== name + " pending")
      emit(key, name + " finished on " + short + (name === "coderabbit" ? " (advisory)" : ""))
    for (const n of summaries) {
      const id = str(n.id),
        hash = sha(str(n.body)).slice(0, 12)
      if (wasDone && snapshot.summaries[id] && snapshot.summaries[id] !== hash)
        emit(
          "summary:" + id + ":" + hash,
          name + " summary changed on " + short + ": " + snippet(n) + " " + n.url,
        )
      snapshot.summaries[id] = hash
    }
  }
  if (oid && snapshot.base_oid && oid !== snapshot.base_oid) {
    const changed =
      attempt(() =>
        lines(
          gh(["api", `repos/${repo}/compare/${snapshot.base_oid}...${oid}`, "--jq", ".files[].filename"]),
        ),
      ) ?? []
    const files = attempt(() => lines(gh(["pr", "diff", number, "-R", repo, "--name-only"]))) ?? []
    const overlap = files.filter((f) => changed.includes(f))
    if (overlap.length) emit("base:" + oid, base + " moved and touches " + overlap.join(", "))
  }
  if (oid) snapshot.base_oid = oid
  const merge = str(pr.mergeStateStatus),
    problem =
      merge === "DIRTY"
        ? "merge state is DIRTY: the branch conflicts with " + base
        : merge === "BEHIND"
          ? "merge state is BEHIND: update the branch from " + base
          : ""
  if (problem && merge !== snapshot.merge_state) emit("merge:" + merge + ":" + head + ":" + oid, problem)
  if (merge !== "UNKNOWN") snapshot.merge_state = merge
  const summary = `${gate.length} gated checks; ${statuses.join(", ") || "no review bot yet"}; ${unresolved.length} unresolved threads; merge state ${merge}`
  const checksKey = "checks:" + head
  const finish = (exit: number | null, ...messages: string[]) => ({
    delivery: {
      snapshot: { ...snapshot, reported: [...reported].sort() },
      lines: [...new Set([...events, ...messages])],
      exit,
    },
    signature,
  })
  if (until !== "any-change") {
    if (merge === "DIRTY") return finish(1, problem)
    if (failures.length) return finish(1, ...failures)
    if (green) {
      const blocked = states.flatMap((v) => ("message" in v ? [v.message] : []))
      const settled = states.length
        ? states.every((v) =>
            Match.value(v).pipe(
              Match.tag("Pending", () => false),
              Match.tag("Done", "Blocked", "Stale", () => true),
              Match.exhaustive,
            ),
          )
        : !snapshot.gating_seen
      if (until === "ready" && blocked.some((m) => m.startsWith("stale")))
        return finish(1, "blocked by " + blocked.find((m) => m.startsWith("stale")))
      if (until === "green" || settled) {
        if (until === "ready") {
          if (unresolved.length)
            return finish(
              1,
              `blocked by ${unresolved.length} unresolved threads on ${short}: ${unresolved.join(" ")}`,
            )
          if (blocked.length) return finish(1, "blocked by " + blocked[0])
          if (problem) return finish(1, problem)
        }
        reported.add(checksKey)
        const behind =
          oid && attempt(() => gh(["api", `repos/${repo}/compare/${oid}...${head}`, "--jq", ".behind_by"]))
        return finish(
          0,
          `${until} on ${short}: ${summary}${behind ? "; " + behind + " commits behind " + base : ""}${until === "ready" && !states.length ? " (no Codex, Greptile, or Macroscope on this PR)" : ""}`,
        )
      }
    }
  }
  if (complete && watched.every((k) => bucket(k) !== "pending") && (!prior || signature === previous))
    emit(checksKey, "checks finished on " + short + ": " + summary)
  return finish(until === "any-change" && events.length ? 0 : null)
}
function watch(repo: string, number: string, until: string, delay: number, skip: boolean, file: string) {
  const [owner, name] = repo.split("/")
  let policy: ReturnType<typeof protections> | undefined
  let prior = attempt(() => load<Snapshot & { pending?: Delivery }>(file))
  const deliver = (batch: Delivery) => {
    for (const line of batch.lines) writeSync(1, "#" + number + " " + line + "\n")
    atomic(file, json(batch.snapshot))
    prior = batch.snapshot
  }
  if (prior?.pending) {
    const batch = prior.pending
    deliver(batch)
    if (batch.exit !== null) return batch.exit
  } else if (Date.now() - (stat(file)?.mtimeMs ?? 0) > 21600000) prior = undefined
  let previous = ""
  function poll() {
    const data = record(
      parse<Doc>(
        gh([
          "api",
          "graphql",
          "-f",
          "query=" + query,
          "-f",
          "owner=" + owner,
          "-f",
          "name=" + name,
          "-F",
          "number=" + number,
        ]),
      ).data,
    )
    const pr = record(record(data.repository).pullRequest)
    pr.viewer = record(data.viewer).login
    if (pr.state === "MERGED" || pr.state === "CLOSED")
      return { terminal: pr.state === "MERGED" ? 0 : 1, url: pr.url }
    ensure(pr.state === "OPEN" && pr.headRefOid, "cannot read PR")
    if (policy?.base !== pr.baseRefName) policy = protections(repo, str(pr.baseRefName), skip)
    const checks = new Map<string, Doc>()
    for (const r of docs(
      parse(gh(["pr", "checks", number, "-R", repo, "--json", "name,bucket,link,description"], [0, 1, 8])),
    )) {
      const key = str(r.name),
        old = checks.get(key)
      if (!old || (rank[str(r.bucket)] ?? 2) > (rank[str(old.bucket)] ?? 2)) checks.set(key, r)
    }
    return classify(pr, checks, policy!, prior, previous, until, repo, number)
  }
  type Phase =
    | { readonly _tag: "Poll"; failures: number }
    | { readonly _tag: "Publish"; batch: Delivery }
    | { readonly _tag: "Backoff"; failures: number }
    | { readonly _tag: "Exit"; code: number }
  function step(state: Phase): Phase {
    return Match.value(state).pipe(
      Match.tag("Poll", ({ failures }): Phase => {
        const result = Result.try(poll)
        if (Result.isFailure(result)) {
          const problem = result.failure
          if (problem instanceof CliFailure && problem.code === 75 && failures < 9)
            return { _tag: "Backoff", failures: failures + 1 }
          console.log("pr-wait stopped: " + describe(problem))
          return { _tag: "Exit", code: 1 }
        }
        const r = result.success
        if ("terminal" in r) {
          console.log(r.terminal ? "closed without merging:" : "merged:", r.url)
          return { _tag: "Exit", code: r.terminal! }
        }
        previous = r.signature
        return { _tag: "Publish", batch: r.delivery }
      }),
      Match.tag("Publish", ({ batch }): Phase => {
        if (batch.lines.length) atomic(file, json({ ...prior, pending: batch }))
        deliver(batch)
        return batch.exit === null ? { _tag: "Backoff", failures: 0 } : { _tag: "Exit", code: batch.exit }
      }),
      Match.tag("Backoff", ({ failures }): Phase => {
        sleep(delay)
        return { _tag: "Poll", failures }
      }),
      Match.tag("Exit", (s) => s),
      Match.exhaustive,
    )
  }
  let state: Phase = { _tag: "Poll", failures: 0 }
  while (!("code" in state)) state = step(state)
  return state.code
}
run(() => {
  const a = args("repo interval until", "allow-no-ci", { usage: "PR" })
  const m = /^(?:https?:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/|#?)(\d+)(?:[/?#]\S*)?$/.exec(
    a.pos[0] ?? "",
  )
  ensure(m && Number(m[2]) > 0, "usage: pr-wait PR [--repo owner/name]", 2)
  const repo =
      a.get("repo") || m[1] || gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]),
    number = m[2]!,
    until = a.get("until", "ready")
  ensure(
    /^[\w.-]+\/[\w.-]+$/.test(repo) && ["ready", "green", "any-change"].includes(until),
    "invalid repo or --until",
    2,
  )
  const path = join(homedir(), ".local/state/pr-wait", repo.replace("/", "__") + "__" + number)
  return locked(
    path + ".lock",
    () =>
      watch(
        repo,
        number,
        until,
        Math.max(5, a.num("interval", 20)) * 1000,
        a.has("allow-no-ci"),
        path + ".json",
      ),
    0,
    2,
  )
})

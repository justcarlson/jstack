import { Option, Schema } from "effect"
import type { ChangedFile, ChangedFiles, CheckRunInfo } from "./github"
import type { VerifiedProof } from "./proof"

/** GitHub Actions. A required check counts only when this app owns the run. */
export const ACTIONS_APP_ID = 15368

/** Where a repo's gate lives: the one required check (or `null` for a 0-CI repo), and how strict its branch rules are. */
export interface RepoRule {
  readonly check: string | null
  readonly integrationId: number
  /** `strict` repos need the branch up to date: a `behind` PR is updated, then waits. */
  readonly strict: boolean
  readonly requireConversationResolution: boolean
}

/** A glob: `**` crosses folders, `*` stays inside one. */
const globToRegExp = (glob: string): RegExp => {
  let out = ""
  for (let i = 0; i < glob.length; i++) {
    const c = glob.charAt(i)
    if (c === "*" && glob.charAt(i + 1) === "*") {
      const slash = glob.charAt(i + 2) === "/"
      out += slash ? "(?:.*/)?" : ".*"
      i += slash ? 2 : 1
    } else if (c === "*") out += "[^/]*"
    else out += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&")
  }
  return new RegExp(`^${out}$`, "i")
}

const ciOk: RepoRule = { check: "ci-ok", integrationId: ACTIONS_APP_ID, strict: false, requireConversationResolution: false }

/** The public default: only this repo has a rule. A fleet overlay adds its own through `JstackOptions`. */
export const DEFAULT_REPO_RULES: Readonly<Record<string, RepoRule>> = {
  "justcarlson/jstack": ciOk,
}

/** The rules and extra protected globs one deployment runs with. */
export interface PolicyConfig {
  readonly repoRules: Readonly<Record<string, RepoRule>>
  readonly protectedExtra: ReadonlyArray<RegExp>
}

/** Merge an overlay's rules (`owner/repo` or `owner/*`) and protected globs over the public defaults. Unknown owners fail closed to Tier 2. */
export const makePolicy = (overlay?: {
  readonly repoRules?: Readonly<Record<string, RepoRule>> | undefined
  readonly extraProtectedGlobs?: ReadonlyArray<string> | undefined
}): PolicyConfig => ({
  repoRules: { ...DEFAULT_REPO_RULES, ...overlay?.repoRules },
  protectedExtra: (overlay?.extraProtectedGlobs ?? []).map(globToRegExp),
})

const VALID_REPO = /^[a-z0-9._-]+\/[a-z0-9._-]+$/i

/** Resolve a rule for `owner/repo`: an exact match beats an `owner/*` wildcard (case-insensitively). Unknown owners return `undefined`. */
export const ruleFor = (policy: PolicyConfig, repo: string): RepoRule | undefined => {
  if (!VALID_REPO.test(repo) || repo.split("/").some((part) => part === "." || part === "..")) return undefined
  const lower = repo.toLowerCase()
  const ownerWild = `${lower.slice(0, lower.indexOf("/"))}/*`
  let wildcard: RepoRule | undefined
  for (const [key, rule] of Object.entries(policy.repoRules)) {
    const k = key.toLowerCase()
    if (k === lower) return rule
    if (k === ownerWild) wildcard = rule
  }
  return wildcard
}

// ---------------------------------------------------------------------------
// Risk tiers
// ---------------------------------------------------------------------------

const PROTECTED_GLOBS: ReadonlyArray<string> = [
  ".github/workflows/**",
  "secrets/**",
  "infrastructure/alchemy/**",
  "hooks/**",
  "hooks.json",
  "plugin.json",
  ".claude/**",
  ".agents/**",
  ".agent/**",
  "_agents/**",
  "_agent/**",
  "**/hooks.json",
  "**/AGENTS.md",
  "**/CLAUDE.md",
  "**/GEMINI.md",
  ".claude-plugin/**",
  ".codex-plugin/**",
  "rules/**",
  "scripts/install.py",
  "**/migrations/**",
  "**/*ruleset*",
  "**/auth/**",
  "**/dns/**",
  "**/ingress/**",
]
/** `app/**` and `install.sh` guard the control plane, so they are protected only in a jstack repo. */
const JSTACK_ONLY_GLOBS: ReadonlyArray<string> = ["app/**", "install.sh"]

const PROTECTED = PROTECTED_GLOBS.map(globToRegExp)
const JSTACK_ONLY = JSTACK_ONLY_GLOBS.map(globToRegExp)

export const isProtectedPath = (policy: PolicyConfig, repo: string, path: string): boolean =>
  PROTECTED.some((re) => re.test(path)) ||
  policy.protectedExtra.some((re) => re.test(path)) ||
  (repo.toLowerCase().endsWith("/jstack") && JSTACK_ONLY.some((re) => re.test(path)))

const DOCS = /(^|\/)(docs?|README[^/]*)(\/|$)|\.(md|mdx|txt)$/i

export type RiskTier = 0 | 1 | 2

export interface Classification {
  readonly tier: RiskTier
  /** The protected paths touched, by new and old name. */
  readonly paths: ReadonlyArray<string>
  /** Why the tier is 2; empty for Tier 0 and 1. */
  readonly reasons: ReadonlyArray<string>
}

const namesOf = (files: ReadonlyArray<ChangedFile>): ReadonlyArray<string> =>
  files.flatMap((f) => (f.previousFilename === null ? [f.filename] : [f.filename, f.previousFilename]))

/** `Door: one-way` in the PR body raises the tier; `two-way` never lowers it. */
const ONE_WAY = /door:\**\s*one-way\b/i

/**
 * Classify a PR. Everything uncertain fails closed to Tier 2: a protected path (checked by both
 * the new and the old name, in the PR file list and the compare), a base that is not the default
 * branch, a file list that may be cut short or that the compare contradicts, a body that fails
 * `lint_pr`, a one-way door, or a repo with no rule.
 */
export const classify = (input: {
  readonly policy: PolicyConfig
  readonly repo: string
  readonly baseRef: string
  readonly defaultBranch: string
  readonly body: string
  readonly pullFiles: ChangedFiles
  /** Absent when the compare failed: that counts as a mismatch. */
  readonly compareFiles: ChangedFiles | undefined
  readonly lintProblems: ReadonlyArray<string>
}): Classification => {
  const reasons: string[] = []
  const pullNames = namesOf(input.pullFiles.files)
  const compareNames = input.compareFiles === undefined ? [] : namesOf(input.compareFiles.files)
  const paths = [...new Set([...pullNames, ...compareNames].filter((p) => isProtectedPath(input.policy, input.repo, p)))].sort()
  if (paths.length > 0) reasons.push(`touches protected paths: ${paths.join(", ")}`)
  if (input.baseRef !== input.defaultBranch) {
    reasons.push(`base is ${input.baseRef}, not the default branch ${input.defaultBranch}`)
  }
  if (input.pullFiles.truncated) reasons.push("the file list may be truncated")
  if (input.compareFiles === undefined) reasons.push("the compare could not be read")
  else if (input.compareFiles.truncated) reasons.push("the compare file list may be truncated")
  else {
    const left = new Set(pullNames)
    const right = new Set(compareNames)
    if (left.size !== right.size || [...left].some((p) => !right.has(p))) {
      reasons.push("the PR file list and the compare disagree")
    }
  }
  if (input.lintProblems.length > 0) reasons.push(`lint_pr failed: ${input.lintProblems.join("; ")}`)
  if (ONE_WAY.test(input.body)) reasons.push("the PR body marks a one-way door")
  if (ruleFor(input.policy, input.repo) === undefined) reasons.push(`no required-check rule for ${input.repo}`)
  if (reasons.length > 0) return { tier: 2, paths, reasons }
  const docsOnly = input.pullFiles.files.length > 0 && input.pullFiles.files.every((f) => DOCS.test(f.filename))
  return { tier: docsOnly ? 0 : 1, paths, reasons: [] }
}

// ---------------------------------------------------------------------------
// Signals
// ---------------------------------------------------------------------------

/** What the policy reads about one PR head. */
export interface Signals {
  /** `appId:name` of each check run on the head, with its latest conclusion (`pending` while it runs). */
  readonly checks: Readonly<Record<string, string>>
  /** The latest decisive review state per reviewer. */
  readonly reviews: Readonly<Record<string, string>>
  readonly threadsUnresolved: number
  readonly mergeableState: string
}

export const checkKey = (appId: number | null, name: string): string => `${appId ?? 0}:${name}`

/** A conclusion that does not block a merge. */
const NON_FAILING = new Set(["success", "neutral", "skipped"])

/** The newest run seen for one `(app, name)`: its id, so a rerun beats an older run, and its state. */
export interface CheckSeen {
  readonly id: number
  readonly state: string
}

/** The state a run is in: `pending` until it completes, then its conclusion. */
export const runState = (status: string, conclusion: string | null): string =>
  status === "completed" ? (conclusion ?? "failure") : "pending"

/** Fold one run into the table. A run older than the one held is dropped. */
export const noteRun = (
  seen: Readonly<Record<string, CheckSeen>>,
  run: { readonly id: number; readonly appId: number | null; readonly name: string; readonly state: string },
): Readonly<Record<string, CheckSeen>> => {
  const key = checkKey(run.appId, run.name)
  const held = seen[key]
  return held !== undefined && held.id > run.id ? seen : { ...seen, [key]: { id: run.id, state: run.state } }
}

/**
 * Reduce the check runs of one head to the latest state per `(app, name)`. The `jstack/policy`
 * run and any run of this app are dropped: the gate must not wait on its own result.
 */
export const latestChecks = (
  runs: ReadonlyArray<CheckRunInfo>,
  selfAppId: number | undefined,
): Readonly<Record<string, CheckSeen>> =>
  runs.reduce<Readonly<Record<string, CheckSeen>>>(
    (seen, run) =>
      isSelfRun(run.appId, run.name, selfAppId)
        ? seen
        : noteRun(seen, { id: run.id, appId: run.appId, name: run.name, state: runState(run.status, run.conclusion) }),
    {},
  )

/** The states alone, as `Signals.checks` holds them. */
export const checkStates = (seen: Readonly<Record<string, CheckSeen>>): Readonly<Record<string, string>> =>
  Object.fromEntries(Object.entries(seen).map(([key, value]) => [key, value.state]))

/** A run the policy ignores: its own Check Run, or any run owned by the jstack GitHub App. */
export const isSelfRun = (appId: number | null | undefined, name: string, selfAppId: number | undefined): boolean =>
  name === "jstack/policy" || (selfAppId !== undefined && appId === selfAppId)

/** The state of the repo's required check: only the run of the named app counts. A 0-CI repo (`check: null`) passes unless a run of `integrationId` is failing or pending. */
export const requiredCheckState = (rule: RepoRule, checks: Readonly<Record<string, string>>): "success" | "pending" | "failure" => {
  if (rule.check === null) {
    const prefix = `${rule.integrationId}:`
    let pending = false
    for (const [key, state] of Object.entries(checks)) {
      if (!key.startsWith(prefix)) continue
      if (state === "pending") pending = true
      else if (!NON_FAILING.has(state)) return "failure"
    }
    return pending ? "pending" : "success"
  }
  const seen = checks[checkKey(rule.integrationId, rule.check)]
  if (seen === undefined || seen === "pending") return "pending"
  return NON_FAILING.has(seen) ? "success" : "failure"
}

/** Solo repos never need self-approval: only a standing `changes_requested` blocks. */
export const reviewState = (reviews: Readonly<Record<string, string>>): "changes_requested" | "approved" | "none" => {
  const states = Object.values(reviews)
  if (states.includes("changes_requested")) return "changes_requested"
  return states.includes("approved") ? "approved" : "none"
}

export type WatchState = "open" | "blocked" | "ready" | "merged" | "closed"

/** One state and one next step for the agent, from the required check, reviews and threads. */
export const settle = (input: {
  readonly state: string
  readonly rule: RepoRule | undefined
  readonly signals: Signals
  /** A draft PR is never ready to merge. */
  readonly draft?: boolean
}): { state: WatchState; nextAction: string } => {
  if (input.state === "merged" || input.state === "closed") {
    return { state: input.state, nextAction: "none: the PR is finished" }
  }
  const rule = input.rule
  if (input.draft === true) return { state: "blocked", nextAction: "the PR is a draft; mark it ready for review" }
  if (reviewState(input.signals.reviews) === "changes_requested") {
    return { state: "blocked", nextAction: "address the requested changes, then push and re-prove" }
  }
  if (rule === undefined) return { state: "blocked", nextAction: "this repo has no required-check rule; a human decides the merge" }
  const ci = requiredCheckState(rule, input.signals.checks)
  const label = rule.check ?? "CI"
  if (ci === "failure") return { state: "blocked", nextAction: `fix the failing ${label} check, then push and re-prove` }
  if (rule.requireConversationResolution && input.signals.threadsUnresolved > 0) {
    return { state: "blocked", nextAction: "resolve the open review threads" }
  }
  if (ci === "success") return { state: "ready", nextAction: "call merge_guarded" }
  return { state: "open", nextAction: `wait for the ${label} check` }
}

// ---------------------------------------------------------------------------
// Clearance
// ---------------------------------------------------------------------------

/**
 * Capability token: `GitHubGateway.squashMerge` demands one. Only `clearByPolicy` mints it, and
 * only for a Tier 0 or 1 PR whose proof, checks and reviews all pass. Tier 2 merges natively in GitHub.
 */
const PolicyClearanceSchema = Schema.Struct({
  headSha: Schema.String,
  tier: Schema.Number,
}).pipe(Schema.brand("PolicyClearance"))

export type PolicyClearance = typeof PolicyClearanceSchema.Type

/** Why a Tier 0 or 1 PR cannot merge yet; empty means it can. */
export const mergeBlockers = (input: {
  readonly rule: RepoRule
  readonly signals: Signals
}): ReadonlyArray<string> => {
  const blockers: string[] = []
  const ci = requiredCheckState(input.rule, input.signals.checks)
  if (ci !== "success") blockers.push(`required check ${input.rule.check ?? "CI"} is ${ci}`)
  if (reviewState(input.signals.reviews) === "changes_requested") blockers.push("a reviewer requested changes")
  if (input.rule.requireConversationResolution && input.signals.threadsUnresolved > 0) {
    blockers.push(`${input.signals.threadsUnresolved} review thread(s) are unresolved`)
  }
  return blockers
}

/** Mint a clearance for a Tier 0 or 1 PR. `none` when the tier is 2. */
export const clearByPolicy = (input: {
  readonly tier: RiskTier
  readonly proof: VerifiedProof
  readonly rule: RepoRule
  readonly signals: Signals
}): Option.Option<PolicyClearance> =>
  input.tier < 2 && mergeBlockers(input).length === 0
    ? Option.some(PolicyClearanceSchema.make({ headSha: input.proof.headSha, tier: input.tier }))
    : Option.none()

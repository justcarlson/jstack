import { homedir } from "node:os"
import { hostAppPath, hostAppReason, mutatesHostApp } from "./host-app.mts"
import { checkRepoCompliance } from "./repo-compliance.mts"
import { client, envelope } from "./envelope.mts"
const AUTH_TOKEN_REASON =
  "Printing a gh credential is blocked by the jstack guard. Use gh auth status to check a login; agents may not read the host token."
const RULESET_REASON =
  "Ruleset and branch-protection edits are blocked by the jstack guard. A human changes them in the GitHub settings."
const PUSH_REASON =
  "This push can update main or master. For an authorized PR, target only its feature branch."
const SCHEDULE_REASON =
  "The native schedule tool keeps the turn running. Use T3 schedule_task for a long wait or watch_pull_request for PR monitoring."
const SELF_SETTLE_REASON =
  "Settle and archive are user actions for this thread. Leave it open for the user to settle in T3."
const CHILD_SETTLE_REASON = "Delegated children cannot settle or archive threads."
const ADMIN_MERGE_REASON =
  "Merging with --admin bypasses branch protection and is blocked by the jstack guard."
const UNGROUP_REASON = "Ungrouping or moving a thread out of its group is blocked by the jstack guard."
const CHILD_WATCH_REASON = "Delegated children may not call watch_pull_request; use jstack ship wait instead."
const CHILD_LAUNCH_REASON =
  "Delegated children cannot launch top-level threads (t3_thread_launch or create_threads). Do the scoped work directly and report back."
const LAUNCHED_FANOUT_REASON =
  'Agent-launched threads (mcp:launch:*) cannot spawn more top-level threads (t3_thread_launch or create_threads). Use nested delegate_task instead (target.projectId for local repos, target.environmentId for linked hosts, isolation: "worktree" for concurrent edits).'
const WORKTREE_BASE_REF_REASON = "Worktree t3_thread_launch requires a non-empty workspaceStrategy.baseRef."
const CODEX_MODEL_REASON =
  "Codex may target only OpenAI models (gpt-*, o1*, o3*, o4*, codex-*). Non-OpenAI models on codex bypass metered routing guards."
const LEASE_REASON =
  "Metered swarm delegation requires a valid, unexpired, target-matching wave lease (JSTACK_WAVE_LEASE or coordinator-scoped wave state file) with no council exception."
const BREAK_GLASS_REASON =
  "A command may not mention JSTACK_HUMAN_BREAK_GLASS. Only a human sets it, before the session."
const SCOPE_REASON =
  "{path} is outside this worker's file scope (JSTACK_ALLOWED_GLOBS). Edit only the files in your brief."

import * as fs from "node:fs"
import { basename, dirname, join, resolve, relative } from "node:path"
import { parseShell, readShellFile, shellPath, type ShellInput } from "./shell.mts"
import { parse as program } from "acorn"
import { Predicate } from "effect"
const unknownTarget = "Cannot verify a privileged tool target. Use literal arguments."
const childMerge = "Delegated children cannot merge pull requests."
const privileged =
  /(?:t3thread(?:organize|launch|group)|createthreads|watchpullrequest|delegatetask|pullrequestmerge|mergepullrequest)$/
const launchedPrefix = /^mcp:launch:/i
export const isChild = (id: string) => /^thread:(delegated-task|subagent):/i.test(decoded(id))
export const isLaunched = (id: string) => launchedPrefix.test(decoded(id))
import {
  attempt,
  ensure,
  read,
  parse,
  proc,
  record,
  compact,
  str,
  load,
  using,
  array,
  stat,
  type Doc,
} from "./cli.mts"
import { reserve } from "./worker.mts"
import { isMeteredSwarmModel } from "./wave-policy.mts"

type Reason = string | undefined
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "")
const knownMcp =
  /^mcp_.+_(t3_?thread_?(?:organize|launch|group)|create_?threads|watch_?pull_?request|delegate_?task|pull_?request_?merge|merge_?pull_?request)$/
const tail = (s: string) =>
  norm(
    s
      .toLowerCase()
      .split(/[.:/]|__/)
      .at(-1)!
      .replace(knownMcp, "$1")
      .replace(/^mcp_[a-z0-9-]+_/, ""),
  )
const object = (v: unknown) => record(typeof v === "string" ? attempt(() => parse(v)) : v)
const flat = (v: unknown) => Object.fromEntries(Object.entries(object(v)).map(([k, x]) => [norm(k), x]))
const decoded = (v: unknown) => (attempt(() => decodeURIComponent(str(v))) ?? str(v)).trim()
const openai = /^(?:openai\/)?(?:gpt-|o[134](?:$|[-.])|codex-)/i
const mutation = /(?:create|update|delete)(?:RepositoryRuleset|BranchProtectionRule)/i
const endpoint = /\/(?:rulesets?|branches\/[^/\s'"]+\/protection)(?:[/?\s'"]|$)/i
const has = (value: string, words: string) => words.split(" ").includes(value)
const dynamic = Symbol("computed")
function literal(v: unknown): unknown {
  const n = record(v)
  if (n.type === "Literal") return n.value
  if (n.type === "Identifier" && n.name === "undefined") return undefined
  if (n.type === "TemplateLiteral" && !array(n.expressions).length)
    return record(record(array(n.quasis)[0]).value).cooked
  if (n.type === "ArrayExpression") return array(n.elements).map(literal)
  if (n.type === "ObjectExpression") {
    const out: Doc = {}
    for (const item of array(n.properties)) {
      const prop = record(item),
        key = record(prop.key)
      const name = prop.computed ? literal(key) : (key.name ?? key.value)
      if (typeof name === "string" && name !== "__proto__") out[name] = literal(prop.value)
      else return dynamic
    }
    return out
  }
  return dynamic
}
function currentTarget(path: string) {
  function follow(file: string, hops: number): string {
    const entry = stat(file)
    if (!entry && dirname(file) !== file) return join(follow(dirname(file), hops), basename(file))
    if (!entry?.isSymbolicLink()) return fs.realpathSync(file)
    const target = attempt(() => fs.realpathSync(file))
    if (target) return target
    ensure(hops < 40, "too many symbolic links")
    return follow(resolve(fs.realpathSync(dirname(file)), fs.readlinkSync(file)), hops + 1)
  }
  return attempt(() => follow(path, 0))
}
function patchHeaderTargets(command: unknown) {
  const lines = str(command).trim().split(/\r?\n/)
  if (lines.shift() !== "*** Begin Patch" || lines.pop() !== "*** End Patch") return
  const files: string[] = []
  let canMove = false
  for (const line of lines) {
    const header = /^\*\*\* (Add File|Update File|Delete File|Move to):(.+)$/.exec(line)
    if (header) {
      const path = header[2]!.trim()
      if (!path || path.includes("\0") || (header[1] === "Move to" && !canMove)) return
      files.push(path)
      canMove = header[1] === "Update File"
    } else {
      if (!files.length || (line && !/^(?:[+\- ]|@@|\*\*\* End of File$)/.test(line))) return
      canMove = false
    }
  }
  return files.length ? files : undefined
}
function glob(p: string) {
  const rx = p
    .match(/\/\*\*$|\*\*\/|\*\*|./g)
    ?.map((t) =>
      t === "/**"
        ? "(?:/.*)?"
        : t === "**/"
          ? "(?:.*/)?"
          : t === "**"
            ? ".*"
            : t === "*"
              ? "[^/]*"
              : t === "?"
                ? "[^/]"
                : t.replace(/[.+^$(){}|[\]\\]/g, "\\$&"),
    )
    .join("")
  return new RegExp("^" + rx + "$", "s")
}
function leaseValid(
  env: NodeJS.ProcessEnv,
  self: string,
  isAg: boolean,
  agConv: string,
  provider: string,
  model: string,
  options: Doc,
) {
  const state = env.JSTACK_WAVE_STATE?.trim()
  function valid(v: unknown) {
    const l = record(v),
      t = object(l.target)
    return (
      l.schema === "jstack.wave-lease/1" &&
      l.status === "active" &&
      !l.fenced &&
      "lease_id run_id wave_id seat_id coordinator_id task_id nonce expires_at"
        .split(" ")
        .every((k) => str(l[k]).trim()) &&
      Date.parse(str(l.expires_at)) > Date.now() &&
      provider &&
      model &&
      provider ===
        str(t.providerInstanceId || t.provider)
          .trim()
          .toLowerCase() &&
      model === str(t.model).trim() &&
      compact(options) === compact(object(t.options))
    )
  }
  if (env.JSTACK_WAVE_LEASE !== undefined) {
    const raw = env.JSTACK_WAVE_LEASE.trim(),
      lease = raw.startsWith("{") ? parse<Doc>(raw) : load(raw)
    if (!valid(lease)) return false
    if (!state) return true
    const live = record(record(load(state).leases)[str(lease.lease_id)])
    return (
      live.status === "active" &&
      !live.fenced &&
      live.nonce === lease.nonce &&
      Date.parse(str(live.expires_at)) > Date.now()
    )
  }
  if (isAg ? !agConv : !self) return false
  const file =
    state || join(env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local/state"), "jstack/wave/state.json")
  const privateFile = (s: fs.Stats) => s.isFile() && s.uid === process.getuid?.() && (s.mode & 0o077) === 0
  if (!privateFile(fs.lstatSync(file))) return false
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  return using(
    () => {
      if (!privateFile(fs.fstatSync(fd))) return false
      const data = parse<Doc>(read(fd))
      return (
        data.schema === "jstack.wave-state/1" &&
        Object.values(record(data.leases)).some((v) => {
          if (!valid(v)) return false
          const l = record(v)
          if (!isAg) return decoded(l.coordinator_id) === self
          const conv = decoded(l.conversation_id)
          return conv ? conv === agConv : decoded(l.coordinator_id) === agConv
        })
      )
    },
    () => fs.closeSync(fd),
  )
}
function creationReason(env: NodeJS.ProcessEnv, problems: string[] = []) {
  const template = env.JSTACK_REPO_TEMPLATE?.trim() || "<owner/repo>"
  return [
    `Create with gh repo create --template ${template} or use --source <dir> after scaffolding AGENTS.md (## Code Review Rules) and Effect/TypeScript oxlint and strict tsconfig.json. Verify with jstack gate guardrails repo-compliance.`,
    ...problems,
  ].join("\n")
}
function createRepo(flags: string[], cwd: string, env: NodeJS.ProcessEnv): Reason {
  let template = "",
    source = ""
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i]!
    if (flag === "--help" || flag === "--help=true" || (flag === "-h" && i === flags.length - 1)) return
    if (
      has(
        flag,
        "--description -d --gitignore -g --homepage -h --license -l --remote -r --team -t --repo -R --hostname",
      )
    ) {
      i++
      continue
    }
    const match = /^(--template|-p|--source|-s)(?:=([\s\S]*))?$/.exec(flag)
    if (!match) continue
    const value = match[2] ?? flags[++i] ?? ""
    const arg = value.trim() && !value.startsWith("-") ? value : ""
    if (has(match[1]!, "--template -p")) template = arg
    else source = arg
  }
  if (template) return
  if (!source) return creationReason(env)
  const result = checkRepoCompliance(shellPath(cwd, source, env), { strictTs: true })
  if (!result.ok) return creationReason(env, result.problems)
}
const creationEndpoint =
  /^(?:--url=)?(?:(?:https?:\/\/)?(?:[^/?#\s]*@)?api\.github\.com(?::\d+)?\/|\/?)(?:user|orgs\/[^/?#\s]+)\/repos\/?(?:[?#]|$)/i
const createsRepository = (text: string) =>
  /\bcreateRepository\b/.test(text) && /\b(?:graphql|mutation)\b/i.test(text)
function github(
  name: string,
  args: string[],
  child: boolean,
  cwd: string,
  env: NodeJS.ProcessEnv,
  stdin: ShellInput,
): Reason {
  const joined = args.join(" ")
  if (child && /\/merge(?:[/?#\s]|$)|\bmergePullRequest\b/i.test(joined)) return childMerge
  let write = false,
    method = ""
  if (name === "gh") {
    const words: string[] = []
    for (let i = 0; i < args.length; i++) {
      const x = args[i]!
      if (has(x, "-R --repo --hostname") || (x === "-h" && words[0] !== "repo")) i++
      else if (!x.startsWith("-")) words.push(x)
    }
    const [group, verb] = words,
      flags = args.slice(0, args.includes("--") ? args.indexOf("--") : args.length)
    if (
      group === "auth" &&
      (verb === "token" ||
        (verb === "status" &&
          flags.some(
            (f) => /^--show-token($|=)|^-[^-]\w*t|^-t/.test(f) && f.toLowerCase() !== "--show-token=false",
          )))
    )
      return AUTH_TOKEN_REASON
    if (
      group === "pr" &&
      verb === "merge" &&
      flags.some((f) => /^--admin($|=)/.test(f) && f.toLowerCase() !== "--admin=false")
    )
      return ADMIN_MERGE_REASON
    if (child && group === "pr" && verb === "merge") return childMerge
    if (group === "repo" && verb && has(verb, "create new")) return createRepo(flags, cwd, env)
    if (group !== "api") return
  }
  const httpie = has(name, "http https xh")
  for (const [i, x] of args.entries()) {
    if (httpie && /^(get|head|post|put|patch|delete)$/i.test(x)) method = x
    if (httpie && /^[\w.-]+(?::?=(?!=)|@)/.test(x)) write = true
    const request = /^(?:-[046sLSkfiv]*X|--method|--request)=?(.*)$/.exec(x)
    if (request) method = request[1] || args[i + 1] || ""
    if (!method && name === "curl" && has(x, "-G --get")) method = "GET"
    if (
      (name === "gh"
        ? /^(-[fF]|--(field|raw-field|input)($|=))/
        : /^(-[046sSLkfiv]*[dF]|--(data(-raw|-binary|-ascii|-urlencode)?|form(-string)?|json|post-(data|file)|body-(data|file))($|=))/
      ).test(x)
    )
      write = true
  }
  const writing = method ? !/^(get|head)$/i.test(method) : write
  if (mutation.test(joined) || (endpoint.test(joined) && writing)) return RULESET_REASON
  if (writing && args.some((arg) => creationEndpoint.test(decoded(arg)))) return creationReason(env)
  if (createsRepository(joined)) return creationReason(env)
  if (!/\bgraphql\b/i.test(joined)) return
  const payload = stdin.includes(undefined) ? undefined : stdin.join(" ")
  for (const [i, arg] of args.entries()) {
    const file =
      args[i - 1] === "--input"
        ? arg
        : /^(?:--input=|(?:--[\w-]+=|-[a-zA-Z]*[dfF])?(?:[\w.-]+=)?@)(.+)$/.exec(arg)?.[1]
    if (!file) continue
    const body = file === "-" ? payload : readShellFile(shellPath(cwd, file, env))
    if (body === undefined) return unknownTarget
    if (/\bcreateRepository\b/.test(body)) return creationReason(env)
  }
}
function gitCommand(argv: string[], base: string, cwd: string, env: NodeJS.ProcessEnv): Reason {
  const args = [...argv]
  while (args[0]?.startsWith("-")) {
    const x = args.shift()!
    if (x.startsWith("-C")) {
      const dir = x.slice(2) || args.shift() || "."
      base = shellPath(base, dir, env)
      cwd = shellPath(cwd, dir, env)
    } else if (has(x, "-c --git-dir --work-tree --namespace")) args.shift()
  }
  const operation = args.shift()
  if (
    operation === "apply" &&
    (!args.includes("--check") || args.includes("--apply")) &&
    (hostAppPath(base) || hostAppPath(currentTarget(base) ?? ""))
  )
    return hostAppReason
  if (operation !== "push" && operation !== "commit") return
  const flags = args.slice(0, args.includes("--") ? args.indexOf("--") : args.length)
  if (flags.some((f) => /^--no-verify($|=)/.test(f) || (operation === "commit" && /^-[avqes]*n/.test(f))))
    return "Git verification hooks are required."
  if (operation !== "push") return
  const refs: string[] = []
  let remote = "positional"
  while (args.length) {
    const x = args.shift()!
    if (has(x, "--all --branches --mirror")) return PUSH_REASON
    if (has(x, "-o --push-option --receive-pack --exec")) args.shift()
    else if (/^--repo($|=)/.test(x)) {
      if (x === "--repo") args.shift()
      remote = "flag"
    } else if (!x.startsWith("-")) refs.push(x)
  }
  if (remote === "positional") refs.shift()
  const defaults = ["main", "master"]
  if (!refs.length && !argv.includes("--tags")) refs.push("HEAD")
  for (const ref of refs) {
    const name = ref.replace(/^\+/, "")
    const dest = name.split(":").at(-1)!
    if (
      name === ":" ||
      (dest === "HEAD" &&
        [...new Set([base, cwd])].some((dir) =>
          defaults.includes(proc(["git", "branch", "--show-current"], dir).stdout.trim()),
        ))
    )
      return PUSH_REASON
    const re = glob(dest.startsWith("refs/") ? dest : "refs/heads/" + dest)
    if (defaults.some((d) => re.test("refs/heads/" + d))) return PUSH_REASON
  }
}

export function evaluate(p: Doc, env: NodeJS.ProcessEnv): Reason {
  const ag = record(p.toolCall),
    name = str(ag.name || p.tool_name),
    input = ag.args ?? p.tool_input
  const patch = norm(name) === "applypatch"
  const workspace = patch ? str(p.workspace_cwd) || str(record(input).workspace_cwd) : ""
  const cwd = str(p.cwd) || workspace || str(array(p.workspacePaths)[0]) || process.cwd()
  const self = decoded(env.T3CODE_THREAD_ID),
    isAg = client(p) === "antigravity",
    agConv = isAg ? decoded(p.conversationId) || decoded(p.conversation_id) : "",
    child = isChild(self),
    launched = isLaunched(self)
  if (env.JSTACK_HUMAN_BREAK_GLASS === "1") return
  function protectedPath(file: string, base = cwd) {
    const path = shellPath(base, file, env)
    return hostAppPath(file) || hostAppPath(path) || hostAppPath(currentTarget(path) ?? "")
  }
  function tool(id: string, params: unknown): Reason {
    const key = tail(id),
      v = flat(params),
      action = str(v.action).trim().toLowerCase()
    if (child && (key.endsWith("pullrequestmerge") || key.endsWith("mergepullrequest"))) return childMerge
    if (key === "t3threadlaunch" || key === "createthreads") {
      if (child) return CHILD_LAUNCH_REASON
      if (launched) return LAUNCHED_FANOUT_REASON
    }
    if (
      privileged.test(key) &&
      !Predicate.isObject(typeof params === "string" ? attempt(() => parse(params)) : params)
    )
      return unknownTarget
    if (
      (key === "t3threadorganize" || key === "t3threadgroup") &&
      !action &&
      params !== undefined &&
      Object.keys(v).length
    )
      return unknownTarget
    if (id === "schedule") return SCHEDULE_REASON
    if (
      /ruleset|branchprotection/.test(norm(id)) &&
      !/^(get|list|read|view|check|fetch|search|describe|show)/.test(key)
    )
      return RULESET_REASON
    if (key === "watchpullrequest" && child) return CHILD_WATCH_REASON
    if (key === "t3threadgroup" && has(action, "ungroup remove move")) return UNGROUP_REASON
    if (key === "t3threadorganize" && has(action, "settle archive")) {
      if (child) return CHILD_SETTLE_REASON
      const target = decoded(v.threadid)
      if (!target || (target === self && !v.environmentid)) return SELF_SETTLE_REASON
    }
    if (key === "t3threadlaunch") {
      const ws = flat(v.workspacestrategy)
      if (str(ws.type).trim().toLowerCase() === "worktree" && !str(ws.baseref).trim())
        return WORKTREE_BASE_REF_REASON
    }
    if (key === "delegatetask" || (key.endsWith("delegatetask") && /^(mcp_|tools\.)/i.test(id))) {
      const t = flat(v.target),
        provider = str(t.providerinstanceid || t.provider)
          .trim()
          .toLowerCase(),
        driver = str(t.driverkind).trim().toLowerCase(),
        model = str(t.model).trim()
      if ((/^codex($|[-_:])/.test(provider) || driver === "codex") && model && !openai.test(model))
        return CODEX_MODEL_REASON
      if (
        isMeteredSwarmModel(provider, model, driver) ||
        "JSTACK_WAVE_LEASE" in env ||
        env.JSTACK_WAVE_ENFORCE === "1"
      ) {
        if (!attempt(() => leaseValid(env, self, isAg, agConv, provider || driver, model, object(t.options))))
          return LEASE_REASON
      }
    }
  }
  function code(text: string): Reason {
    const writing = /\b(POST|PUT|PATCH|DELETE)\b/i.test(text)
    if (
      createsRepository(text) ||
      (writing &&
        [...text.matchAll(/(["'`])([^"'\n`]+)\1/g)].some((match) =>
          creationEndpoint.test(decoded(match[2]).replace(/^(?:POST|PUT|PATCH|DELETE)\s+/i, "")),
        ))
    )
      return creationReason(env)
    if (
      /\btools[\w.\-[\]"'\s]*?(?:create|update|delete|set|put|edit)_?\w*?(?:ruleset|branch_?protection)/i.test(
        text,
      ) ||
      mutation.test(text) ||
      (endpoint.test(text) && writing)
    )
      return RULESET_REASON
    function visit(node: unknown): Reason {
      if (!Predicate.isObjectOrArray(node)) return
      const n = record(node)
      if (n.type === "CallExpression") {
        const callee = record(n.callee),
          prop = record(callee.property)
        const target = callee.computed ? literal(prop) : (callee.name ?? prop.name ?? prop.value)
        if (target === dynamic && /^tools\b/.test(text.slice(Number(callee.start), Number(callee.end))))
          return unknownTarget
        const id = str(target)
        if (privileged.test(tail(id))) {
          const params = literal(array(n.arguments)[0])
          const computed = (v: unknown): boolean =>
            v === dynamic || (Predicate.isObjectOrArray(v) && Object.values(v).some(computed))
          if (computed(params) || !Predicate.isObject(params)) return unknownTarget
          const why = tool(id, params)
          if (why) return why
        }
      }
      for (const v of Object.values(node)) {
        const why = visit(v)
        if (why) return why
      }
    }
    if (
      /t3_?thread|create_?threads|watch_?pull_?request|delegate_?task|pull_?request_?merge|merge_?pull_?request|\btools\s*(?:\?\.|\[|\.)/i.test(
        text,
      )
    ) {
      const ast = attempt(() =>
        program(text, {
          ecmaVersion: "latest",
          allowAwaitOutsideFunction: true,
          allowReturnOutsideFunction: true,
        }),
      )
      return ast ? visit(ast) : unknownTarget
    }
  }
  function wrapped(words: string[], stdin: string[], depth: number): Reason {
    const id = words.find((w) => privileged.test(tail(w))) ?? ""
    let parsed = false
    const items = words.some((w) => w === "-" || w.endsWith("=-")) ? [...words, ...stdin] : words
    for (let i = 0; i < items.length; i++) {
      let text = items[i]!
      const match = /^(--input-file|--file|-f|--input)(?:=(.*))?$/.exec(text)
      if (match) {
        const raw = match[2] ?? items[++i] ?? ""
        text = match[1] === "--input" ? raw : (attempt(() => read(resolve(cwd, raw)).slice(0, 1e6)) ?? "")
      }
      const data = attempt(() => parse(text))
      if (Predicate.isObject(data)) parsed = true
      const why =
        data === undefined
          ? (!text.startsWith("-") ? tool(text, {}) : undefined) || code(text)
          : tool(id, data) || walk(data, depth + 1)
      if (why) return why
    }
    if (id && !parsed) return unknownTarget
  }
  const bodies: string[] = []
  function shell(text: string, depth = 0, base = cwd): Reason {
    if (depth > 12) return unknownTarget
    if (text.includes("JSTACK_HUMAN_BREAK_GLASS")) return BREAK_GLASS_REASON
    const parsed = parseShell(text, (nested) => shell(nested, depth + 1, base), unknownTarget, bodies)
    if (!parsed.segments) return parsed.denial
    let prevDir = env.OLDPWD || base
    const stack: [string, string][] = []
    for (const [i, { separator, words, outputs, stdin }] of parsed.segments.entries()) {
      if (separator === "(") stack.push([base, prevDir])
      if (separator === ")" && stack.length) [base, prevDir] = stack.pop()!
      if (outputs.some((file) => protectedPath(file, base))) return hostAppReason
      const input = stdin.map((item) =>
        typeof item === "string" ? item : readShellFile(shellPath(base, item.file, env)),
      )
      const why = command(words, depth, input, base)
      if (why) return why
      if (words[0] === "cd") {
        const dest = words[1] ? words.at(-1)! : "~"
        const next = dest === "-" ? prevDir : shellPath(base, dest, env)
        const after = parsed.segments[i + 1]?.separator
        if (after !== "&&" && !protectedPath(next) && !attempt(() => fs.statSync(next).isDirectory()))
          continue
        prevDir = base
        base = next
      }
    }
  }
  function command(words: string[], depth: number, input: ShellInput, base: string): Reason {
    if (depth > 12) return unknownTarget
    let cmd = basename(words[0] ?? ""),
      args = words.slice(1)
    if (!cmd) return
    if (
      /^[A-Za-z_]\w*=/.test(words[0]!) ||
      has(words[0]!, "if then elif else fi do done while until { } ! function coproc")
    ) {
      if (cmd === "function" || (cmd === "coproc" && args[1] === "{")) args.shift()
      return command(args, depth, input, base)
    }
    if (words[0]?.includes("\u0001")) return unknownTarget
    function changeDirectory(flag: string) {
      const match = /^(?:-C(.*)|--(?:chdir|cd)(?:=(.*))?)$/.exec(flag)
      if (!match) return false
      base = shellPath(base, match[1] || match[2] || args.shift() || ".", env)
      return true
    }
    if (has(cmd, "env command exec sudo nohup time nice builtin doas timeout stdbuf xargs")) {
      while (args.length && /^(-|[a-z_]\w*=)/i.test(args[0]!)) {
        const flag = args.shift()!
        if (cmd === "env" && changeDirectory(flag)) continue
        if (
          has(
            flag,
            cmd === "xargs"
              ? "-I -J -L -n -P -d -E -s -a -R -S --max-args --max-procs --max-lines --delimiter --arg-file --max-chars --process-slot-var"
              : "-u --unset -C --chdir -g -n -p -s -k",
          )
        )
          args.shift()
      }
      if (cmd === "timeout") args.shift()
      return command(args, depth, input, base)
    }
    if (cmd === "mise") {
      while (args[0]?.startsWith("-")) {
        const flag = args.shift()!
        if (!changeDirectory(flag) && has(flag, "-E --env --profile -j --jobs")) args.shift()
      }
      if (!has(args.shift() ?? "", "exec x")) return
      const delimited = args.some((v) => has(v, "-- -c --command") || v.startsWith("--command="))
      while (args.length) {
        const v = args[0]!
        if (v === "--") return command(args.slice(1), depth, input, base)
        if (!v.startsWith("-") && !v.includes("@") && !delimited) break
        args.shift()
        if (changeDirectory(v)) continue
        if (has(v, "-c --command") || v.startsWith("--command="))
          return shell(v.startsWith("--command=") ? v.slice(10) : (args[0] ?? ""), depth + 1, base)
      }
      return command(args, depth, input, base)
    }
    const stdin = input.filter(Predicate.isNotUndefined)
    if (cmd === "apply_patch") {
      const files = patchHeaderTargets([...args, ...stdin].join("\n"))
      if (!files) return "Cannot verify apply_patch targets."
      if (files.some((file) => protectedPath(file, base))) return hostAppReason
    }
    if (
      stdin.length &&
      (has(cmd, "sh bash zsh dash ksh") ||
        (has(cmd, "docker podman kubectl nerdctl") &&
          args.some((arg) => has(basename(arg), "sh bash zsh dash ksh"))))
    ) {
      const why = shell(stdin.join("\n"), depth + 1, base)
      if (why) return why
    }
    if (has(cmd, "sh bash zsh dash ksh eval ssh su sc-remote mosh")) {
      for (const [i, v] of args.entries()) {
        const why =
          (v.includes(" ") ? shell(v, depth + 1, base) : undefined) ||
          command(args.slice(i), depth + 1, input, base)
        if (why) return why
      }
    }
    if (has(cmd, "git gh curl wget http https xh") && args.some((x) => x.includes("\u0001")))
      return unknownTarget
    if (mutatesHostApp(cmd, args, stdin, (file) => protectedPath(file, base))) return hostAppReason
    if (cmd === "git") return gitCommand(args, base, cwd, env)
    if (cmd === "gh" || has(cmd, "curl wget http https xh")) return github(cmd, args, child, base, env, input)
    if (has(cmd, "node nodejs bun deno tsx")) {
      if (stdin.length) {
        const why = code(stdin.join("\n"))
        if (why) return why
      }
      for (const [i, x] of args.entries()) {
        if (has(x, "-e --eval -p --print")) return code(args[i + 1] ?? "")
        if (x.startsWith("--eval=")) return code(x.slice(7))
      }
    }
    if (cmd === "codex") {
      for (let i = 0; i < args.length && args[i] !== "--"; i++) {
        const flag = args[i]!
        const value = has(flag, "-m --model -c --config")
          ? args[++i]
          : flag.replace(/^(-m=?|--model=|-c=|--config=)/, "")
        if (!value || value === flag) continue
        const m = /^(-c|--config)/.test(flag) ? value.match(/^model=['"]?([^"']+)/)?.[1] : value
        if (m?.trim() && !openai.test(m.trim())) return CODEX_MODEL_REASON
      }
    }
    if (has(cmd, "node nodejs npx bunx pnpx uvx bun pnpm yarn deno tsx electron t3") || cmd.startsWith("$")) {
      const index = args.findIndex((v) => /^(executor|acp-mcp-call)(\.[cm]?[jt]s)?$/.test(basename(v)))
      if (index >= 0) {
        cmd = "executor"
        args = args.slice(index + 1)
      }
    }
    if (has(cmd, "executor acp-mcp-call")) return wrapped(args, stdin, depth)
  }
  function walk(v: unknown, depth: number): Reason {
    if (depth > 12) return unknownTarget
    const entries = Object.entries(record(v))
    const params = entries.find(([k]) =>
      has(norm(k), "arguments args input params parameters toolinput toolargs toolarguments"),
    )?.[1]
    for (const [key, item] of entries) {
      const k = key.toLowerCase(),
        s = str(item)
      if (
        has(
          k,
          "content contents text body new_string old_string file_text codecontent replacementcontent targetcontent message description prompt comment title",
        )
      )
        continue
      let why: Reason
      if (
        has(norm(k), "name tool toolname function toolpath") ||
        (k === "path" && (params !== undefined || /^tools[.[]/.test(s)))
      )
        why = tool(s, params)
      else if (has(k, "command commandline cmd script shell_command bash")) why = shell(s, depth)
      else if (has(k, "code program source"))
        why = code(s) || (!s.trim().includes("\n") ? shell(s, depth) : undefined)
      else if (has(k, "query mutation") && mutation.test(s)) why = RULESET_REASON
      if (why) return why
      const nested = /^\s*[[{]/.test(s) ? attempt(() => parse(s)) : item
      if (Predicate.isObjectOrArray(nested)) {
        const found = walk(nested, depth + 1)
        if (found) return found
      }
    }
    if (Array.isArray(v))
      for (const item of v) {
        const why = walk(item, depth + 1)
        if (why) return why
      }
  }
  function scope(): Reason {
    const raw = env.JSTACK_ALLOWED_GLOBS?.trim()
    if (
      !patch &&
      !has(
        norm(name),
        "write edit multiedit notebookedit writefile editfile writetofile replacefilecontent multireplacefilecontent deletefile",
      )
    )
      return
    const fields = record(input)
    const paths = patch
      ? patchHeaderTargets(
          typeof input === "string"
            ? input
            : (fields.command ?? fields.patchText ?? fields.patch ?? fields.input),
        )
      : Object.entries(fields)
          .filter(([k]) => has(norm(k), "filepath path targetfile notebookpath filename"))
          .map(([, v]) => str(v).trim())
          .filter(Boolean)
    if (!paths) return "Cannot verify apply_patch targets."
    if (paths.some((path) => protectedPath(path))) return hostAppReason
    if (!raw) return
    const globs = raw
      .split(",")
      .filter((x) => x.trim())
      .map((g) => glob(g.trim().replaceAll("\\", "/").replace(/^\.\//, "")))
    const base = currentTarget(resolve(cwd))
    if (!base) return SCOPE_REASON.replace("{path}", cwd)
    const workspaceAnchor = workspace && workspace !== cwd ? currentTarget(resolve(workspace)) : base
    if (!workspaceAnchor) return SCOPE_REASON.replace("{path}", workspace)
    const root =
      proc(["git", "rev-parse", "--show-toplevel"], workspaceAnchor, { timeout: 5000 }).stdout.trim() ||
      workspaceAnchor
    for (const file of paths) {
      const target = currentTarget(shellPath(base, file, env))
      if (!target) return SCOPE_REASON.replace("{path}", file)
      const rel = relative(root, target)
      if (/^\.\.(\/|$)/.test(rel) || (!/^\.proof(\/|$)/.test(rel) && !globs.some((g) => g.test(rel))))
        return SCOPE_REASON.replace("{path}", rel)
    }
  }
  if (!name && p.hook_event_name !== "PostCompact") return unknownTarget
  if (
    name &&
    !Predicate.isObject(input) &&
    !(typeof input === "string" && (patch || has(name.toLowerCase(), "bash shell run_command exec_command")))
  )
    return unknownTarget
  if (
    has(name.toLowerCase(), "bash shell run_command exec_command") &&
    typeof input !== "string" &&
    !Object.entries(record(input)).some(
      ([k, v]) => has(norm(k), "command commandline cmd script shellcommand bash") && str(v).trim(),
    )
  )
    return unknownTarget
  if (patch) return scope()
  const deny =
    tool(name, input) ||
    scope() ||
    (typeof input === "string" && has(name.toLowerCase(), "bash run_command shell exec_command")
      ? shell(input)
      : walk(input, 0))
  return deny
}
export function response(p: Doc, env: NodeJS.ProcessEnv, preview = false) {
  const kind = client(p)
  const event = kind === "opencode" && p.tool ? { ...p, tool_name: p.tool, tool_input: p.args } : p
  const result = attempt(() => {
    const denial = evaluate(event, env)
    const id = decoded(env.T3CODE_THREAD_ID)
    if (preview || denial || !isChild(id) || env.JSTACK_HUMAN_BREAK_GLASS === "1") return { denial }
    return { denial: reserve(id, event.hook_event_name === "PostCompact", env) }
  })
  return envelope(
    kind,
    result ? result.denial : "Worker reservation or policy check failed.",
    event.hook_event_name === "PostCompact",
  )
}

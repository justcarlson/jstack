export const TOP_KEYS = [
  "schema",
  "harnesses",
  "endpoints",
  "lanes",
  "media_uploader",
  "fallback",
  "aliases",
  "roles",
  "skills",
  "references",
]
export const ROLE_NAMES = [
  "lead",
  "worker_cheap",
  "worker_strong",
  "review",
  "council",
  "design",
  "fallback",
  "swarm_orchestrator",
  "swarm_worker",
]
export const LANE_TOOLS: Record<string, string[]> = {
  web: ["agent-browser", "browser-harness", "playwright", "chromium", "google-chrome-stable", "firefox"],
  auth: ["oathtool", "ykman", "op", "bw"],
  native_gui: ["cua-driver", "grim", "slurp", "wtype", "ydotool", "xdotool", "screencapture", "cliclick"],
  vnc: ["vncviewer", "remmina", "wayvnc", "x11vnc"],
  video: ["ffmpeg", "ffprobe", "wf-recorder"],
  audio: ["whisper", "whisper-cli", "whisper-cpp", "arecord", "parecord", "pw-record", "sox", "say"],
  vm: ["qemu-system-x86_64", "virsh", "limactl", "multipass", "quickemu", "docker", "podman"],
  ssh: ["ssh", "mosh", "scp", "tailscale"],
  secrets: ["op", "bw", "pass", "gopass", "vault", "sops"],
}
export const UPLOADER_TOOLS = ["gh", "rclone", "aws", "gcloud", "wrangler", "scp"]
export const LOOPBACK_ENDPOINTS = { opencode: 4096, ollama: 11434, llama_server: 8080 }
export const HARNESSES = [
  ["claude", ".claude", "claude"],
  ["codex", ".codex", "codex"],
  ["cursor", ".cursor", null],
  ["antigravity", ".gemini", null],
  ["opencode", ".config/opencode", "opencode"],
  ["pi", ".pi", "pi"],
  ["t3", ".t3", null],
]
const secrets = [
  new RegExp("://[^/\\s@]*@", ""),
  new RegExp("[?&;](?:access_?token|token|key|apikey|api_key|secret|password|pass|auth|sig|signature)=", "i"),
  new RegExp("\\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}", ""),
  new RegExp("github_pat_[A-Za-z0-9_]{16,}", ""),
  new RegExp("\\bsk-[A-Za-z0-9_-]{12,}", ""),
  new RegExp("\\bxox[abprs]-[A-Za-z0-9-]{6,}", ""),
  new RegExp("\\bAKIA[0-9A-Z]{16}\\b", ""),
  new RegExp("\\bAIza[0-9A-Za-z_-]{30,}", ""),
  new RegExp("\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.", ""),
  new RegExp("-----BEGIN", ""),
  new RegExp("\\bbearer\\s+\\S{8,}", "i"),
  new RegExp("(?:password|passwd|secret|token|api[_-]?key|credential|authorization)\\s*[:=]", "i"),
  new RegExp("\\b[0-9a-fA-F]{32,}\\b", ""),
]

import { Predicate, Result, Schema } from "effect"
import { array, attempt, compact, ensure, load, record, sha, str, type Doc } from "./cli.mts"
import { isMeteredSwarmModel } from "./wave-policy.mts"
export const schema = "jstack.rig/2"
export const supportedSchemas = ["jstack.rig/1", schema]
const familyTokens = [
  ["anthropic", /^(?:claude(?:agent)?\d*|anthropic)$/],
  ["openai", /^(?:openai|gpt|codex|o[134])$/],
  ["google", /^(?:google|gemini)$/],
  ["xai", /^(?:xai|grok)$/],
  ["deepseek", /^deepseek$/],
  ["local", /^(?:qwen|local)$/],
] as const
export const isFamily = Schema.is(Schema.Literals(familyTokens.map(([family]) => family)))
export function modelFamily(name: string) {
  const tokens = name.toLowerCase().split(/[/:._-]/)
  return familyTokens.find(([, pattern]) => tokens.some((token) => pattern.test(token)))?.[0]
}
const aliasRef = Schema.String.check(Schema.isStartingWith("@"))
const aliasRefs = (max: number) =>
  Schema.optionalKey(Schema.Array(aliasRef).check(Schema.isBetweenLength(1, max)))
const Skill = Schema.Struct({
  primary: aliasRef,
  secondary: aliasRefs(4),
  avoid: aliasRefs(8),
  notes: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(120), Schema.isPattern(/^[^\r\n\u2028\u2029]*$/)),
  ),
})
const Skills = Schema.Record(Schema.String, Skill).check(
  Schema.isMaxProperties(24),
  Schema.isPropertyNames(Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,31}$/))),
)
const decodeSkills = Schema.decodeUnknownResult(Skills, { onExcessProperty: "error" })
type Rig = Doc & { skills?: typeof Skills.Type }
export const cap = 2048
export const overlayCap = (rig: Doc) => (Object.keys(record(rig.skills)).length ? cap : 1024)
const simple = /^(?:[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,63}|<[A-Za-z0-9._ -]{1,40}>)$/
const lane = /^[a-z][a-z0-9_]{0,23}$/
const alias = /^[a-z][a-z0-9._-]{0,31}$/
const url =
  /^https?:\/\/(?:[A-Za-z0-9.-]+|\[[\da-fA-F:]+\]|<[A-Za-z0-9._ -]{1,20}>)(?::(?:\d{1,5}|<[A-Za-z0-9._ -]{1,20}>))?(?:\/[A-Za-z0-9._/-]*)?$/
function secret(value: string) {
  return (
    secrets.some((re) => re.test(value)) ||
    [...value.matchAll(/[A-Za-z0-9+_=]{32,}/g)].some(([chunk]) => /[a-z]/i.test(chunk) && /\d/.test(chunk))
  )
}
export const digest = (rig: Doc) =>
  sha(compact(rig).replace(/[\x80-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")))
export function binding(rig: Doc, raw: unknown): Doc {
  const entry: Doc = typeof raw === "string" ? { alias: raw.slice(1) } : record(raw)
  return { ...record(record(rig.aliases)[str(entry.alias)]), ...entry }
}
const defaults: Record<string, string> = { swarm_orchestrator: "lead", swarm_worker: "worker_cheap" }
export function roleList(rig: Doc, name: string) {
  const roles = record(rig.roles)
  const resolve = (raw: unknown) =>
    (Array.isArray(raw) ? raw : [raw]).map((v) => binding(rig, v)).filter((v) => v.model && v.provider)
  const entries = resolve(roles[name]),
    fallback = defaults[name]
  return entries.length || !fallback ? entries : resolve(roles[fallback])
}
export function hasMeteredSwarmWorker(rig: Doc): boolean {
  return roleList(rig, "swarm_worker").some(({ provider, model, providers }) =>
    [provider, ...array(providers)].some((p) => isMeteredSwarmModel(str(p).toLowerCase(), str(model))),
  )
}
export function validServiceUrl(value: string) {
  return (
    url.test(value) &&
    URL.canParse(value) &&
    (value.startsWith("https://") || /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?=[:/]|$)/i.test(value))
  )
}
export function validate(rig: Doc) {
  const errors: string[] = []
  const problem = (label: string) => errors.push(label + ": invalid value. Use plain names only, no secrets.")
  const check = (label: string, v: unknown, re = simple) => {
    if (!str(v) || !re.test(str(v)) || secret(str(v)) || str(v).includes("\n")) problem(label)
  }
  if (!supportedSchemas.includes(str(rig.schema)))
    errors.push("schema must be " + supportedSchemas.join(" or "))
  if (Object.keys(rig).some((k) => !TOP_KEYS.includes(k))) problem("unknown top-level key")
  if ("harnesses" in rig && !Array.isArray(rig.harnesses)) problem("harnesses")
  for (const h of array(rig.harnesses)) check("harnesses", h)
  if ("media_uploader" in rig)
    check("media_uploader", rig.media_uploader, /^[A-Za-z0-9<][A-Za-z0-9._:/@+<>= ,-]{0,79}$/)
  for (const key of ["endpoints", "lanes", "aliases", "roles", "references"]) {
    if (key in rig && !Predicate.isObject(rig[key])) problem(key)
    if (["lanes", "aliases", "references"].includes(key) && Object.keys(record(rig[key])).length > 16)
      problem(key)
  }
  for (const [key, value] of Object.entries(record(rig.endpoints))) {
    check("endpoint name", key, lane)
    check("endpoints", value, url)
  }
  if (hasMeteredSwarmWorker(rig) && !validServiceUrl(str(record(rig.endpoints).metered_snapshot)))
    errors.push(
      "roles.swarm_worker includes a metered swarm model; endpoints.metered_snapshot (https or loopback http) is required",
    )
  for (const [key, value] of Object.entries(record(rig.lanes))) {
    check("lane name", key, lane)
    if (!Array.isArray(value) || value.length > 16) problem("lanes")
    for (const item of array(value)) check("tool", item)
  }
  for (const [key, value] of Object.entries(record(rig.references))) {
    check("reference name", key, /^[a-z][a-z0-9_-]{0,31}$/)
    check("references", value, /^(?:[\w./~:@+-]{1,160}|<[A-Za-z0-9._ -]{1,40}>)$/)
    if (str(value).split("/").includes("..")) problem("reference path")
  }
  const aliases = record(rig.aliases)
  if ("skills" in rig) {
    const skills = decodeSkills(rig.skills)
    if (rig.schema !== schema || Result.isFailure(skills)) problem("skills")
    else
      for (const skill of Object.values(skills.success)) {
        const refs = [skill.primary, ...(skill.secondary ?? []), ...(skill.avoid ?? [])]
        if (refs.some((ref) => !Object.hasOwn(aliases, ref.slice(1)))) problem("skills: unknown alias")
        if (new Set(refs).size !== refs.length) problem("skills: duplicate or overlapping alias")
        if (skill.notes && secret(skill.notes)) problem("skills.notes")
      }
  }
  function model(label: string, raw: unknown) {
    const v: Doc = typeof raw === "string" && raw.startsWith("@") ? { alias: raw.slice(1) } : record(raw)
    const ref = "alias" in v
    const allowed = ref ? ["alias"] : ["provider", "model"]
    if (label === "aliases") {
      allowed.push("family")
      if ("family" in v && (!isFamily(v.family) || (rig.schema === schema && v.family === "anthropic")))
        problem("aliases.family")
    }
    if (label !== "fallback") allowed.push("variant", "providers", "max_concurrent")
    if (Object.keys(v).some((k) => !allowed.includes(k))) problem(label)
    if (ref) {
      check(label, v.alias, alias)
      if (label === "aliases" || !Object.hasOwn(aliases, str(v.alias))) problem("unknown alias")
    } else {
      check(label + ".provider", v.provider)
      check(label + ".model", v.model)
    }
    if (
      rig.schema === schema &&
      [v.provider, v.model, ...array(v.providers)].some((value) => modelFamily(str(value)) === "anthropic")
    )
      problem(label + ".family")
    if ("variant" in v) check(label + ".variant", v.variant)
    if ("providers" in v) {
      const providers = array(v.providers)
      if (!providers.length || providers.length > 8) problem(label + ".providers")
      providers.forEach((x) => check(label, x))
    }
    const n = v.max_concurrent
    if ("max_concurrent" in v && !(typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 64))
      problem(label + ".max_concurrent")
  }
  for (const [key, v] of Object.entries(aliases)) {
    check("alias", key, alias)
    model("aliases", v)
  }
  if ("fallback" in rig) model("fallback", rig.fallback)
  for (const [key, v] of Object.entries(record(rig.roles))) {
    if (!ROLE_NAMES.includes(key)) {
      problem("role name")
      continue
    }
    if (!Array.isArray(v)) {
      model("roles." + key, v)
      continue
    }
    if (!["council", "swarm_worker"].includes(key) || v.length < 2 || v.length > 4) problem("role list")
    const seen = new Set<string>()
    for (const item of v) {
      model("roles." + key, item)
      const b = binding(rig, item),
        id = compact([b.provider, b.model, b.variant ?? null, array(b.providers).slice().sort()])
      if (key === "swarm_worker" && seen.has(id)) errors.push("duplicate entry after alias resolution")
      seen.add(id)
    }
  }
  return errors
}
export function loadRig(path: string) {
  const rig = attempt(() => load(path))
  ensure(Predicate.isObject(rig), "rig is not valid JSON", 2)
  const errors = validate(rig)
  ensure(!errors.length, "rig file is invalid:\n" + errors.join("\n"), 2)
  return rig as Rig
}
const slots: Record<string, string[]> = {
  roles: [
    "council",
    "design",
    "fallback",
    "lead",
    "review",
    "worker_cheap",
    "worker_strong",
    ...Object.keys(defaults),
  ],
  "review-roles": ["review", "council", "lead", "worker_strong"],
}
const tick = (s: unknown) => "\x60" + s + "\x60"
function member(b: Doc, multi = false, limits = true) {
  const alias = b.alias ? (multi ? "@" + b.alias + " " : " (@" + b.alias + ")") : ""
  const details = [
    limits && b.providers ? "spread " + array(b.providers).join(",") : "",
    b.variant ? (multi ? "" : "variant ") + b.variant : "",
    limits && b.max_concurrent ? "max " + b.max_concurrent : "",
  ].filter(Boolean)
  return (
    alias +
    (multi ? "" : ": ") +
    tick(b.provider + "/" + b.model) +
    (details.length ? " (" + details.join("; ") + ")" : "")
  )
}
function slotBody(slot: string, rig: Doc, short = false): string {
  const lines: string[] = [],
    fallback = binding(rig, rig.fallback),
    seen = new Map<string, string>()
  if (slot === "rig") {
    if (fallback.model) lines.push("- Fallback model" + member(fallback))
    if (rig.media_uploader) lines.push("- Media uploader: " + tick(rig.media_uploader))
    for (const [key, tools] of Object.entries(record(rig.lanes)).sort())
      if (array(tools).length) lines.push("- Lane " + key + ": " + array(tools).map(tick).join(", "))
  }
  for (const name of slots[slot] ?? []) {
    let roles = roleList(rig, name)
    if (!roles.length && name === "fallback" && fallback.model) roles = [fallback]
    if (!roles.length) continue
    const prefix = "- Role " + name
    if (roles.length > 1)
      lines.push(prefix + ": " + roles.map((b) => member(b, true, name === "swarm_worker")).join(", "))
    else {
      const key = compact(roles[0]),
        previous = seen.get(key),
        original = prefix + member(roles[0]!),
        same = prefix + ": same as " + previous
      lines.push(short && previous && same.length < original.length ? same : original)
      if (!previous) seen.set(key, name)
    }
  }
  const refs = Object.entries(record(rig.references)).sort()
  if (slot === "roles" && refs.length)
    lines.push(
      "- References (read-only; grep before trusting memory): " +
        refs.map(([k, v]) => k + "=" + tick(v)).join(", "),
    )
  if (slot === "roles" && rig.skills) {
    const skills = Object.entries(record(rig.skills)).sort()
    if (skills.length) lines.push("Skills:")
    for (const [name, value] of skills) {
      const { primary, secondary, avoid } = record(value)
      const details = [
        secondary && "alt: " + array(secondary).join(", "),
        avoid && "avoid: " + array(avoid).join(", "),
      ].filter(Boolean)
      lines.push(`- Skill ${name}: ${primary}` + (details.length ? " (" + details.join("; ") + ")" : ""))
    }
  }
  if (!lines.length) return ""
  const body =
    "\nLocal rig, rendered by jstack from the rig file. Edit the rig file, not this skill.\n" +
    lines.join("\n") +
    "\n"
  return slot === "roles" && !short && Buffer.byteLength(body) > overlayCap(rig)
    ? slotBody(slot, rig, true)
    : body
}
export const slotPattern = /<!-- jstack:slot:([a-z0-9][a-z0-9-]*) -->(.*?)<!-- \/jstack:slot:\1 -->/s
export const render = (stock: string, rig: Doc) =>
  stock.replace(new RegExp(slotPattern, "gs"), (all, slot) => {
    const body = slotBody(slot, rig)
    return body ? "<!-- jstack:slot:" + slot + " -->" + body + "<!-- /jstack:slot:" + slot + " -->" : all
  })

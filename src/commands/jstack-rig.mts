import { accessSync, existsSync, statSync, constants } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { connect } from "node:net"
import { Predicate, Result } from "effect"
import {
  args,
  atomic,
  attempt,
  describe,
  ensure,
  fail,
  json,
  parse,
  read,
  record,
  proc,
  str,
  array,
  output,
  type Doc,
  type Options,
} from "../cli.mts"
import { pipeline } from "../pipeline.mts"
import { meteredAuthFile } from "../quota.mts"
import {
  hasMeteredSwarmWorker,
  schema,
  validate,
  HARNESSES,
  LANE_TOOLS,
  LOOPBACK_ENDPOINTS,
  UPLOADER_TOOLS,
} from "../rig.mts"
const which = (name: string) =>
  (process.env.PATH ?? "").split(":").some((folder) =>
    attempt(() => {
      accessSync(join(folder, name), constants.X_OK)
      return true
    }),
  )
function probe(port: number) {
  return new Promise<boolean>((done) => {
    const socket = connect(port, "127.0.0.1")
    const end = (found: boolean) => {
      socket.destroy()
      done(found)
    }
    socket
      .setTimeout(300, () => end(false))
      .once("connect", () => end(true))
      .once("error", () => end(false))
  })
}
async function discover(a: Options) {
  const home = a.get("home", homedir())
  const harnesses = Object.fromEntries(
    HARNESSES.map(([name, folder, binary]) => [
      name!,
      existsSync(join(home, folder!)) || (!!binary && which(binary)),
    ]),
  )
  const lanes = Object.fromEntries(
    Object.entries(LANE_TOOLS).map(([lane, tools]) => [lane, tools.filter(which)]),
  )
  const endpoints: Doc = {}
  if (!a.has("no-net"))
    for (const [name, port] of Object.entries(LOOPBACK_ENDPOINTS))
      if (await probe(port)) endpoints[name] = "http://127.0.0.1:" + port
  const installed = which("gh")
  const gh =
    a.has("no-gh") || a.pos[0] !== "discover"
      ? null
      : {
          installed,
          authenticated: installed
            ? proc(["gh", "auth", "status"], undefined, { timeout: 10000 }).status === 0
            : null,
        }
  return {
    schema: "jstack.discover/1",
    harnesses,
    lanes,
    endpoints,
    uploader_candidates: UPLOADER_TOOLS.filter(which),
    gh,
    network_probed: !a.has("no-net"),
    rig: {
      schema,
      endpoints,
      lanes: Object.fromEntries(Object.entries(lanes).filter(([, v]) => v.length)),
      harnesses: Object.keys(harnesses)
        .filter((k) => harnesses[k])
        .sort(),
    },
  }
}
function decode(path: string, exit = 2) {
  const v = attempt(() => parse(read(path === "-" ? 0 : path)))
  ensure(Predicate.isObject(v), "rig is not valid JSON", exit)
  return v
}
function model(spec: string, previous: unknown, aliasAllowed: boolean) {
  const prev = record(previous)
  const [base = "", variant, ...other] = spec.split("#")
  ensure(variant !== "" && !other.length, "invalid variant", 2)
  if (aliasAllowed && base.startsWith("@")) {
    const alias = base.slice(1)
    return variant ? { ...(prev.alias === alias ? prev : {}), alias, variant } : base
  }
  const i = base.indexOf("/")
  ensure(i > 0 && i < base.length - 1, "expected PROVIDER/MODEL", 2)
  return {
    ...(prev.alias ? {} : prev),
    provider: base.slice(0, i),
    model: base.slice(i + 1),
    ...(variant ? { variant } : {}),
  }
}
function edits(rig: Doc, a: Options) {
  if (!("schema" in rig)) rig.schema = schema
  if (a.has("fallback")) rig.fallback = model(a.need("fallback"), null, true)
  if (a.has("uploader")) rig.media_uploader = a.need("uploader")
  if (a.has("harness")) rig.harnesses = [...new Set(a.all("harness"))].sort()
  for (const [flag, field] of Object.entries({
    alias: "aliases",
    role: "roles",
    reference: "references",
    lane: "lanes",
    endpoint: "endpoints",
  })) {
    for (const pair of a.all(flag)) {
      const i = pair.indexOf("="),
        key = pair.slice(0, i),
        value = pair.slice(i + 1)
      ensure(i > 0 && key !== "__proto__" && (flag !== "endpoint" || value), "invalid --" + flag + " pair", 2)
      const map = { ...record(rig[field]) }
      if (!value) delete map[key]
      else if (flag === "lane") map[key] = value.split(",").filter(Boolean)
      else if (flag === "role" && value.includes(","))
        map[key] = value.split(",").map((x) => model(x, null, true))
      else if (flag === "alias" || flag === "role") map[key] = model(value, map[key], flag === "role")
      else map[key] = value
      if (Object.keys(map).length || flag === "lane") rig[field] = map
      else delete rig[field]
    }
  }
}
async function collect() {
  const a = args(
    "home path input fallback uploader harness lane endpoint alias role reference",
    "human no-net no-gh from-discover merge dry-run strict",
    { usage: "discover | check | write | self-test" },
  )
  const file = a.get(
    "path",
    join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "jstack/rig.json"),
  )
  const cmd = a.pos[0]
  const found = cmd === "discover" || a.has("from-discover") ? await discover(a) : undefined
  let rig: Doc = {}
  if (cmd === "check") rig = decode(file, 1)
  if (cmd === "write") {
    if (a.has("merge") && existsSync(file)) rig = decode(file)
    if (found)
      for (const [key, v] of Object.entries(found.rig))
        if (key !== "schema") rig[key] = Predicate.isObject(v) ? { ...record(rig[key]), ...v } : v
    if (a.has("input")) {
      const data = decode(a.need("input"))
      Object.assign(rig, data.rig ?? data)
    }
    edits(rig, a)
  }
  return { a, cmd, file, found, rig }
}
await pipeline(
  collect,
  (input) => {
    const { cmd, file, rig } = input
    if (cmd === "self-test") {
      for (const v of [
        { roles: { swarm_worker: ["@a", "@a"] } },
        { references: { bad: "../out" } },
        { lanes: { web: ["line\n"] } },
        { aliases: { a: { model: "m" } } },
        { roles: { lead: "@other" } },
      ])
        ensure(validate({ schema, ...v }).length, "invalid rig accepted")
      ensure(
        !validate({
          schema,
          aliases: { a: { provider: "p", model: "m" } },
          roles: { lead: "@a", council: ["@a", "@a"] },
        }).length,
        "valid aliases refused",
      )
    } else if (cmd === "write" || cmd === "check") {
      const errors = validate(rig)
      if (cmd === "check" && statSync(file).mode & 0o077) errors.push("run chmod 600 on the rig file")
      ensure(!errors.length, errors.join("\n"), cmd === "check" ? 1 : 2)
    } else if (cmd !== "discover") fail("expected discover | write | check | self-test", 2)
    return input
  },
  ({ a, cmd, file, found, rig }) => {
    if (cmd === "discover" && found) {
      if (!a.has("human")) output(found)
      else {
        console.log("harnesses", found.rig.harnesses.join(", "), "\nlane    tools found")
        for (const [lane, tools] of Object.entries(found.lanes)) console.log(lane, tools.join(", "))
        console.log(
          "uploaders",
          found.uploader_candidates.join(", "),
          "\nendpoints",
          found.endpoints,
          "\ngh",
          found.gh,
        )
      }
    } else if (cmd === "write") {
      if (a.has("dry-run")) output(rig)
      else {
        atomic(file, json(rig))
        console.log("wrote", file, "(mode 0600)")
      }
    } else if (cmd === "check") {
      const warnings: string[] = []
      if (hasMeteredSwarmWorker(rig)) {
        const auth = Result.try(() => meteredAuthFile())
        if (Result.isFailure(auth)) warnings.push(describe(auth.failure))
      }
      for (const [lane, v] of Object.entries(record(rig.lanes)))
        for (const item of array(v))
          if (!str(item).startsWith("<") && !which(str(item)))
            warnings.push(lane + ": " + item + " is not on PATH")
      for (const [name, v] of Object.entries(record(rig.references)))
        if (
          !str(v).startsWith("<") &&
          !statSync(str(v).replace(/^~\//, homedir() + "/"), { throwIfNoEntry: false })?.isDirectory()
        )
          warnings.push(name + " is not a directory")
      for (const k of ["fallback", "media_uploader"]) if (!rig[k]) warnings.push(k + " not set")
      for (const warning of warnings) console.log("warn:", warning)
      if (warnings.length && a.has("strict")) return 1
      console.log("ok:", file, "valid")
    } else console.log("self-test: ok")
    return 0
  },
)

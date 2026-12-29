import { Effect, Result } from "effect"
import { join, resolve } from "node:path"
import { spawnSync } from "node:child_process"
import { args, describe, ensure, output, run, stat, type CliFailure } from "../src/cli.mts"
import { capabilities, type Capability } from "../src/contracts/capabilities.mts"
import { debt } from "../src/debt.mts"
import type { Receipt } from "../src/cartridges/ports.mts"
import { captain } from "../src/cartridges/t3-captain.mts"
import { hostPlugins } from "../src/cartridges/host-plugins.mts"
import { localSink } from "../src/cartridges/hindsight-sink.mts"

const root = resolve(import.meta.dirname, "..")
const list = Object.keys(capabilities) as Capability[]
const [major, minor] = process.versions.node.split(".").map(Number)
const supported = major! > 24 || (major === 24 && minor! >= 22)
const runtimeHint =
  "Install the full jstack plugin with install.sh to use bin/jstack.mjs and its companion files."
function checked<T>(effect: Effect.Effect<T, CliFailure>) {
  const result = Effect.runSync(Effect.result(effect))
  if (Result.isFailure(result)) {
    console.error(result.failure.message)
    process.exit(result.failure.code)
  }
  return result.success
}

async function dispatch(group: Capability, action: string, argv: string[]) {
  const set = (...words: string[]) => process.argv.splice(2, Infinity, ...words, ...argv)
  set()
  if (group === "doctor") {
    const full =
      stat(join(root, "bin/jstack-guard.mjs"))?.isFile() && stat(join(root, "skills"))?.isDirectory()
    const receipt = checked(capabilities.doctor.receipt(action, supported ? 0 : 1))
    output({
      ...receipt,
      node: process.versions.node,
      capabilities: list,
      full_install: !!full,
      plugins: hostPlugins.discover(root),
      ...(!full ? { diagnostic: runtimeHint } : {}),
    })
    process.exitCode = receipt.exit_code
    return
  }
  if (group === "install") {
    ensure(stat(join(root, ".claude-plugin/plugin.json")) && stat(join(root, "bin/jstack.mjs")), runtimeHint)
    return import("../scripts/install.mts")
  }
  if (group === "rig") return import("../skills/jstack-setup/scripts/jstack-rig.mts")
  if (group === "guard") {
    set(action)
    return import("./jstack-guard.mts")
  }
  if (group === "debt" || (group === "gate" && action === "debt"))
    return run(() => {
      const a = args("root file", "json")
      output(debt(a.get("root", "."), a.get("file", "debt.md")))
    })
  if (group === "gate") {
    if (action === "proof" || action === "mutate") {
      if (action === "mutate") set("mutation")
      return import("../skills/prove/scripts/proof-pack.mts")
    }
    if (action === "test-budget") return import("../scripts/test-budget.mts")
    if (action === "spec") {
      if (argv[0] === "check-report" && !argv.includes("--strict-liveness"))
        process.argv.push("--strict-liveness")
      return import("../skills/model-protocol/scripts/spec-lock.mts")
    }
    if (action === "distill") return import("../skills/distill/scripts/distill-metrics.mts")
    set("eval-sprt")
    return import("../skills/hill-climb/scripts/climb.mts")
  }
  if (group === "wave") {
    if (action === "climb") return import("../skills/hill-climb/scripts/climb.mts")
    if (action === "checkpoint") {
      if (!argv[0] || argv[0].startsWith("-")) set("checkpoint")
      return import("../skills/epic/scripts/epic-state.mts")
    }
    set(action)
    return import("../skills/swarm/scripts/wave.mts")
  }
  if (group === "ship") {
    if (action === "pr-body") return import("../skills/pr/scripts/check-pr-body.mts")
    if (action === "review") {
      const { runCli, writeResult } = await import("../skills/prove/scripts/review-context/review-brief.mts")
      return writeResult(runCli(process.argv.slice(2)))
    }
    if (action === "wait") {
      const directive = captain.wait(argv[0] ?? "", process.env)
      if (directive.tool === "watch_pull_request") {
        output(directive)
        return
      }
      return import("../skills/babysit-pr/scripts/pr-wait.mts")
    }
    const { ship } = await import("../src/ship.mts")
    return run(() => ship(action))
  }
  if (action === "discover") return import("../skills/hindsight/scripts/hindsight-discover.mts")
  if (action === "ci-timings") return import("../skills/ci-retro/scripts/ci-timings.mts")
  if (action === "hooks") {
    if (!argv.length) set("--self-test")
    return import("../evals/run_hook_evals.mts")
  }
  if (action === "scenarios") {
    const suite = argv[0] === "hill-climb" ? "hill-climb" : "epic"
    if (argv[0] === suite) argv.shift()
    set(...(argv.length ? [] : ["--self-test"]))
    const { scenarios } = await import("../src/scenarios.mts")
    return scenarios(suite)
  }
  const { evaluateArms } = await import("../src/eval-ab.mts")
  return run(() => evaluateArms(action))
}

async function main() {
  const argv = process.argv.slice(2)
  const receipt = argv[0] === "--json"
  if (receipt) argv.shift()
  const first = argv.shift() ?? "doctor"
  if (["--help", "-h"].includes(first)) {
    for (const group of list) console.log(group, capabilities[group].actions.join(" | "))
    return
  }
  const group = (first === "self-test" ? "doctor" : first) as Capability
  ensure(Object.hasOwn(capabilities, group), "unknown capability " + group)
  const definition = capabilities[group]
  const action = ["install", "rig", "doctor", "debt"].includes(group) ? first : (argv.shift() ?? "")
  if (action === "--help") {
    console.log(definition.actions.join(" | "))
    return
  }
  checked<unknown>(definition.request(action, argv))
  if (receipt && group !== "doctor") {
    const child = spawnSync(process.execPath, [import.meta.filename, ...process.argv.slice(3)], {
      stdio: ["inherit", group === "guard" ? "pipe" : "ignore", "inherit"],
      encoding: "utf8",
    })
    const denied =
      group === "guard" &&
      /"(?:decision|permissionDecision)":"(?:deny|block|continue)"/.test(child.stdout ?? "")
    const result = checked<Receipt>(definition.receipt(action, denied ? 1 : (child.status ?? 1)))
    if (process.env.JSTACK_EVENTS_FILE) localSink(process.env.JSTACK_EVENTS_FILE).record?.(result)
    output(process.env.JSTACK_CAPTAIN === "1" ? captain.submit(result) : result)
    process.exitCode = result.exit_code
    return
  }
  await dispatch(group, action, argv)
}
const finished = await Effect.runPromise(Effect.result(Effect.tryPromise({ try: main, catch: describe })))
if (Result.isFailure(finished)) {
  console.error(finished.failure)
  process.exitCode = 2
}

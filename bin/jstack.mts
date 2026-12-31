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
  "Missing jstack runtime. npx skills add installs judgment skills only. Use ./install.sh or the full Claude/Codex plugin for bin/jstack.mjs and bin/jstack-guard.mjs."
const fullInstall = () =>
  [
    "bin/jstack.mjs",
    "bin/jstack-guard.mjs",
    ".claude-plugin/plugin.json",
    "skills/design-principles/SKILL.md",
  ].every((file) => stat(join(root, file))?.isFile())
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
    const full = fullInstall()
    const receipt = checked(capabilities.doctor.receipt(action, supported && full ? 0 : 1))
    output({
      ...receipt,
      node: process.versions.node,
      capabilities: list,
      full_install: full,
      plugins: hostPlugins.discover(root),
      ...(!full ? { diagnostic: runtimeHint } : {}),
    })
    process.exitCode = receipt.exit_code
    return
  }
  if (group === "validate-skills") return import("../scripts/validate-skills.mts")
  if (group === "ci-benchmark") return import("../scripts/ci-benchmark.mts")
  if (group === "check-privacy") return import("../scripts/check-privacy.mts")
  if (group === "test-budget") return import("../scripts/test-budget.mts")
  if (group === "install" || group === "rig") {
    ensure(fullInstall(), runtimeHint)
    if (group === "rig") return import("../src/commands/jstack-rig.mts")
    const { runInstaller } = await import("../scripts/install.mts")
    return runInstaller()
  }
  if (group === "guard") {
    const guard = join(root, "bin/jstack-guard.mjs")
    ensure(stat(guard)?.isFile(), runtimeHint)
    process.exitCode = spawnSync(process.execPath, [guard, action, ...argv], { stdio: "inherit" }).status ?? 1
    return
  }
  if (group === "debt" || (group === "gate" && action === "debt"))
    return run(() => {
      const a = args("root file", "json")
      output(debt(a.get("root", "."), a.get("file", "debt.md")))
    })
  if (group === "gate") {
    if (action === "proof" || action === "mutate") {
      if (action === "mutate") set("mutation")
      return import("../src/commands/proof-pack.mts")
    }
    if (action === "prose") {
      const { runProse } = await import("../src/prose.mts")
      return run(runProse)
    }
    if (action === "test-budget") return import("../scripts/test-budget.mts")
    if (action === "spec") {
      if (argv[0] === "check-report" && !argv.includes("--strict-liveness"))
        process.argv.push("--strict-liveness")
      return import("../src/commands/spec-lock.mts")
    }
    if (action === "guardrails") return import("../src/commands/guardrails.mts")
    if (action === "distill") return import("../src/commands/distill-metrics.mts")
    set("eval-sprt")
    return import("../src/commands/climb.mts")
  }
  if (group === "wave") {
    if (action === "worker") return import("../src/commands/worker_guard.mts")
    if (action === "climb") return import("../src/commands/climb.mts")
    if (action === "checkpoint") {
      if (!argv[0] || argv[0].startsWith("-")) set("checkpoint")
      return import("../src/commands/epic-state.mts")
    }
    set(action)
    return import("../src/commands/wave.mts")
  }
  if (group === "ship") {
    if (action === "pr-body") return import("../src/commands/check-pr-body.mts")
    if (action === "review") {
      const { runCli, writeResult } = await import("../src/commands/review-brief.mts")
      return writeResult(runCli(process.argv.slice(2)))
    }
    if (action === "wait") {
      const directive = captain.wait(argv[0] ?? "", process.env)
      if (directive.tool === "watch_pull_request") {
        output(directive)
        return
      }
      return import("../src/commands/pr-wait.mts")
    }
    const { ship } = await import("../src/ship.mts")
    return run(() => ship(action))
  }
  if (action === "discover") return import("../src/commands/hindsight-discover.mts")
  if (action === "ci-timings") return import("../src/commands/ci-timings.mts")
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
  const action = definition.actions[0] === group ? first : (argv.shift() ?? "")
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
      /"(?:decision|permissionDecision)":"(?:deny|block|continue)"|"continue":false/.test(child.stdout ?? "")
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

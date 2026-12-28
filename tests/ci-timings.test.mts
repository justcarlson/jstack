import { expect } from "@effect/vitest"
import { cli, ok, test } from "./helpers.mts"
import { atomic, json, parse } from "../src/cli.mts"
const iso = (s: number) => new Date(s * 1000).toISOString()
const step = (name: string, a: number, b: number) => ({ name, started_at: iso(a), completed_at: iso(b) })
const job = (name: string, q: number, end: number, steps: unknown[], conclusion = "success") => ({
  ...step(name, q, end),
  created_at: iso(0),
  steps,
  conclusion,
})
test("recorded jobs split setup from work, exclude skips, and preserve wall time and failure percentiles", (d) => {
  const run = (flag: string) => cli(d, "skills/ci-retro/scripts/ci-timings", ["o/r", flag])
  atomic(
    d + "/gh",
    '#!/bin/sh\ncase "$4" in */jobs*) cat "$(basename "$(dirname "$4")")";; *) cat runs;; esac\n',
    0o755,
  )
  const ids = Array.from({ length: 10 }, (_, i) => i + 1)
  const runs = (ids: number[]) =>
    atomic(
      d + "/runs",
      json({
        workflow_runs: ids.map((id) => ({ id, name: "CI", created_at: iso(0), updated_at: iso(100) })),
      }),
    )
  runs([1])
  atomic(
    d + "/1",
    json({
      jobs: [
        job("test", 20, 80, [
          step("Set up job", 20, 22),
          step("actions/checkout@v4", 22, 30),
          step("npm ci", 30, 35),
          step("Run tests", 35, 75),
        ]),
        job("lint", 5, 30, [step("Set up job", 5, 6), step("Run lint", 6, 28)]),
        job("docs", 0, 0, [], "skipped"),
      ],
    }),
  )
  expect(
    ok(run("--json"))
      .split("\n")
      .map((s) => parse(s)),
  ).toMatchObject([
    { job: "test", queue: 20, setup: 15, run_s: 40, total: 80 },
    { job: "lint", queue: 5, setup: 1, run_s: 22, total: 30 },
  ])
  runs(ids)
  for (const i of ids)
    atomic(
      d + "/" + i,
      json({
        jobs: [
          job(
            "test",
            i,
            i + 50,
            [step("Set up job", i, i + 10), step("Run tests", i + 10, i + 50)],
            i === 10 ? "failure" : "success",
          ),
        ],
      }),
    )
  const out = ok(run("--steps"))
  expect(out).toMatch(/CI \/ test\s+10 6\/10 10\/10 40\/40 1/)
  expect(out).toContain("CI / test / Run tests")
  expect(out).toMatch(/p50\s+100s\s+p90\s+100s.*n=10/)
  atomic(d + "/gh", "#!/bin/sh\necho offline >&2; exit 1\n", 0o755)
  expect(run("--json").stderr).toContain("offline")
})

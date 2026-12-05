import { describe, expect, it } from "@effect/vitest"
import { lintPrBody } from "../../app/lint-pr"

const body = (cut: ReadonlyArray<string> = []) =>
  [
    "## Summary",
    "One sentence.",
    "```",
    "a -> b",
    "```",
    "## Evidence",
    "**Before:** it broke.",
    "**After:** it works.",
    "## Merge Danger",
    "**Door:** two-way",
    "**Blast Radius:** one app",
    "Created with a tool",
  ]
    .filter((line) => !cut.some((part) => line.startsWith(part)))
    .join("\n")

describe("lintPrBody", () => {
  it("accepts a complete body and rejects a missing section, a bad footer or a repeated heading", () => {
    expect(lintPrBody(body())).toEqual([])
    expect(lintPrBody(body(["## Evidence", "**Before"]))).toContain("missing section: ## Evidence")
    expect(lintPrBody(body(["Created with"]))).toContain("missing the Created with line")
    expect(lintPrBody(`${body()}\ntrailing text`)).toContain("the Created with line must come last")
    expect(lintPrBody(`${body()}\n## Summary\nagain`)).not.toEqual([])
  })

  it("rejects a Door line outside Merge Danger", () => {
    const moved = body(["**Door"]).replace("## Evidence", "**Door:** two-way\n## Evidence")
    expect(lintPrBody(moved)).toContain("Merge Danger needs **Door:** one-way or two-way")
  })
})

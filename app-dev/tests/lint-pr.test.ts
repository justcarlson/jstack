import { describe, expect, it } from "@effect/vitest"
import { lintPrBody } from "../../app/lint-pr"

const body = (parts: { footer?: boolean; evidence?: boolean; swapFooter?: boolean } = {}) =>
  [
    "## Summary",
    "One sentence.",
    "```",
    "a -> b",
    "```",
    ...(parts.evidence === false ? [] : ["## Evidence", "**Before:** it broke.", "**After:** it works."]),
    ...(parts.swapFooter === true ? ["Created with a tool"] : []),
    "## Merge Danger",
    "**Door:** two-way",
    "**Blast Radius:** one app",
    ...(parts.footer === false || parts.swapFooter === true ? [] : ["Created with a tool"]),
  ].join("\n")

describe("lintPrBody", () => {
  it("accepts a complete body", () => {
    expect(lintPrBody(body())).toEqual([])
  })

  it("rejects a body that lacks a section", () => {
    expect(lintPrBody(body({ evidence: false }))).toContain("missing section: ## Evidence")
  })

  it("rejects a Created with line that is not last", () => {
    expect(lintPrBody(body({ swapFooter: true }))).toContain("the Created with line must come last")
  })

  it("rejects a body with no Created with line", () => {
    expect(lintPrBody(body({ footer: false }))).toContain("missing the Created with line")
  })
})

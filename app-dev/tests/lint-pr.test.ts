import { describe, expect, it } from "@effect/vitest"
import { lintPrBody } from "../../app/lint-pr"
const body = (cut: ReadonlyArray<string> = []) => "## Summary|One sentence.|```|a -> b|```|## Evidence|**Before:** it broke.|**After:** it works.|## Merge Danger|**Door:** two-way|**Blast Radius:** one app|Created with a tool".split("|").filter((line) => !cut.some((part) => line.startsWith(part))).join("\n")
const ONE = "Reviewed with sol-loop: 1 round", problems = (text: string) => lintPrBody(text).join("\n")
const cited = (ledger: string, cite = ONE) => body().replace("Created with", `${cite}\n${ledger && `## Review ledger\n${ledger}\n`}Created with`)
const row = (severity: string, decision: string, reason = "why") => `| Id | Severity | Decision | Reason |\n|---|---|---|---|\n| S1 | ${severity} | ${decision} | ${reason} |`
describe("lintPrBody", () => it("checks sections, footer, visual, placeholders and every Review ledger rule", () => {
  expect(lintPrBody(body())).toEqual([])
  for (const ledger of ["No findings.", row("should", "accepted", ""), row("nit", "declined"), row("P1", "fixed")]) expect(lintPrBody(cited(ledger))).toEqual([])
  expect(lintPrBody(body().replace("a -> b", "## Review ledger\n### x"))).toEqual([])
  const moved = body(["**Door"]).replace("## Evidence", "**Door:** two-way\n## Evidence"), fenced = body().replace("a -> b", "## Review ledger").replace("Created with", `${ONE}\nCreated with`)
  const bad: ReadonlyArray<readonly [string, string]> = [[body(["## Evidence", "**Before"]), "missing section: ## Evidence"], [body(["Created with"]), "missing the Created with line"], [`${body()}\ntrailing text`, "must come last"], [`${body()}\n## Summary\nagain`, "once each"], [moved, "needs **Door:**"], [body(["```", "a ->"]), "Summary needs a visual"], [body().replace("One sentence.", "<one-word description>"), "template placeholders"], [fenced, "lacks a ## Review ledger"],
    [cited("No findings.", "Reviewed with sol-loop: 2 rounds"), "Multi-round"], [cited("### Sub\nNo findings."), "subheading"], [cited("Nothing here."), "needs a Markdown table"], [cited("| Id | Decision |\n|---|---|\n| S1 | declined |"), "missing: severity"], [cited(row("minor", "deferred")), "minor/nit finding must be declined"], [cited(row("nit", "accepted")), "minor/nit finding must be declined"],
    [cited(row("critical", "deferred")), "blocker cannot be deferred"], [cited(row("should", "declined", "")), "declined finding needs a Reason"], [cited(row("should", "fixed in follow-up", "")), "deferred finding needs a Reason"]]
  for (const [text, message] of bad) expect(problems(text)).toContain(message)
}))

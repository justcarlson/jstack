import { declineReason } from "../../../src/decline.mts"
import { Match } from "effect"
import { args, read, run, proc } from "../../../src/cli.mts"
const word = (s: string) =>
  s
    .trim()
    .replace(/^[*_\x60]+|[*_\x60]+$/g, "")
    .split(/[:;(,.—–]| - /)[0]!
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
function table(s: string) {
  const rows: string[][] = []
  for (const line of s.split("\n")) {
    if (line.trim().startsWith("|")) {
      const cells = line
        .trim()
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((t) => t.trim())
      if (!cells.every((c) => /^:?-{2,}:?$/.test(c))) rows.push(cells)
    } else if (rows.length) break
  }
  return rows
}
function ledger(text: string) {
  const blocks = text.replace(/^ {0,3}(\x60{3}|~~~).*?^ {0,3}\1[^\n]*$/gms, "")
  const get = (s: string) =>
    new RegExp("^## +" + s + "[ \\t]*$([\\s\\S]*?)(?=^#{1,2} |(?![\\s\\S]))", "im").exec(blocks)?.[1]
  const council = get("council review"),
    data = get("review ledger")
  const sol = /^Reviewed with sol-loop:\s*(\d{1,3}) rounds?\b/m.exec(text)
  if (data === undefined)
    return sol || council !== undefined ? ["Body cites a review but lacks a ## Review ledger section."] : []
  if (/^#{3,6}\s/m.test(data)) return ["Review ledger must not hold a subheading"]
  const [header, ...rows] = table(data)
  if (!header) {
    const rounds = Number(
      council?.match(/^Rounds:\s*(\d+)/m)?.[1] ??
        Math.max(
          0,
          ...table(council ?? "").flatMap((r) =>
            r.map((c, i) => (/^\d{1,2}(?:\.\d+)?\s*\/\s*10$/.test(c) ? i : 0)),
          ),
        ),
    )
    if (rounds > 1 || Number(sol?.[1]) > 1) return ["Multi-round review must log findings"]
    return /^\s*no findings\.?\s*$/im.test(data)
      ? []
      : ["Review ledger needs a Markdown table or 'No findings.'"]
  }
  const keys = header.map(word),
    missing = ["id", "severity", "decision", "reason"].filter((k) => !keys.includes(k))
  if (missing.length) return ["Review ledger missing: " + missing.join(", ")]
  if (!rows.length) return ["Review ledger table has no rows"]
  return rows.flatMap((row) => {
    if (row.length < keys.length) return ["Review ledger row has too few cells"]
    const value = (k: string) => row[keys.indexOf(k)]!
    const id = value("id").replace(/[*_\x60 ]/g, "")
    if (!/^[A-Za-z]{0,3}-?\d{1,4}(?:[.-]\d{1,3})?$/.test(id)) return [id + " is not a finding id"]
    const severity = word(value("severity")).split("_")[0]!,
      decision = word(value("decision"))
    const errors: string[] = []
    if (!/^(blocker|critical|p0|major|high|p1|important|medium|should|p2|minor|low|nit)$/.test(severity))
      errors.push(id + " invalid Severity")
    const defer = /(^|_)(later|defer|deferred|follow_?up)(_|$)/.test(decision)
    const decline = !defer && /^(declined?|reject(ed)?|won_?t_?fix|disagree|dropped)(_|$)/.test(decision)
    if (!defer && !decline && !/^(accept(ed)?|fix(ed)?|done|applied|taken)(_|$)/.test(decision))
      errors.push(id + " invalid Decision")
    if (/^(minor|nit|low)$/.test(severity) && !decline)
      errors.push(id + " minor/nit finding must be declined")
    if (/^(blocker|critical|p0)$/.test(severity) && defer) errors.push(id + " blocker cannot be deferred")
    if (!value("reason").replace(/[*_\x60 -]/g, "")) errors.push(id + " needs a Reason")
    if (decline && !declineReason.test(value("reason")))
      errors.push(id + " needs a canonical decline reason code and explanation")
    return errors
  })
}
function check(body: string, loc: number) {
  const problems = ledger(body)
  const text = body.replace(/^ {0,3}(\x60{3}|~~~).*?^ {0,3}\1[^\n]*$/gms, (m) => m.replace(/^#/gm, " "))
  const headings = [...text.matchAll(/^## +(.+?)\s*$/gm)].map((m) => m[1]!)
  const wanted = ["Summary", "Evidence", "Merge Danger"]
  if (headings.filter((h) => wanted.includes(h)).join() !== wanted.join())
    problems.push("Use ## Summary, ## Evidence, ## Merge Danger once each and in that order.")
  if (!text.trimStart().startsWith("## Summary")) problems.push("Start with ## Summary, no preamble.")
  const section = (name: string) => text.split(/^## +/m).find((s) => s.split("\n")[0]?.trim() === name) ?? ""
  if (!/^ {0,3}(\x60{3}|~~~)|!\[/m.test(section("Summary"))) problems.push("Summary needs a visual")
  for (const label of ["Before", "After"]) {
    const chunk = section("Evidence")
      .split("**" + label + ":**")[1]
      ?.split(/\*\*(Before|After):\*\*/)[0]
      ?.trim()
    if (!chunk) problems.push("Evidence needs a filled **" + label + ":** line.")
  }
  if (!/\*\*Door:\*\* *(one|two)-way\b/i.test(section("Merge Danger")))
    problems.push("Merge Danger needs **Door:** one-way or two-way.")
  if (!/\*\*Blast Radius:\*\* *\S/.test(section("Merge Danger")))
    problems.push("Merge Danger needs **Blast Radius:**")
  if (
    /<(diagram, diff-sketch, or tree|screenshot\/output\/[^>]*|one-way or two-way|one-word description|optional:[^>]*)>/.test(
      body,
    )
  )
    problems.push("Replace template placeholders")
  if (loc > 0 && !/^### +New tests[ \t]*\n\s*(?!#)\S/m.test(text))
    problems.push("Add a filled ### New tests section.")
  return problems
}
run(() => {
  const a = args("base test-loc", "require-new-tests", { usage: "[FILE | -]" }),
    file = a.pos[0]
  const input: { readonly _tag: "File"; file: string } | { readonly _tag: "Env" } = file
    ? { _tag: "File", file }
    : { _tag: "Env" }
  const body = Match.value(input).pipe(
    Match.tag("File", (x) => read(x.file === "-" ? 0 : x.file)),
    Match.tag("Env", () => process.env.PR_BODY ?? ""),
    Match.exhaustive,
  )
  const n =
    a.has("require-new-tests") && !a.has("test-loc")
      ? proc(["git", "diff", "--numstat", "--no-renames", a.get("base", "origin/main") + "...HEAD"])
          .stdout.split("\n")
          .reduce((sum, line) => {
            const [added, deleted, path] = line.split("\t")
            return path &&
              /(^|\/)(tests?|__tests__|spec)\/|(^|\/)test_[^/]*$|[._-](test|spec)\.\w+$/.test(path)
              ? sum + (Number(added) - Number(deleted) || 0)
              : sum
          }, 0)
      : 0
  const problems = check(body.replaceAll("\r\n", "\n"), a.has("require-new-tests") ? a.num("test-loc", n) : 0)
  for (const p of problems) console.log("::error title=PR body::" + p)
  return problems.length ? 1 : 0
})

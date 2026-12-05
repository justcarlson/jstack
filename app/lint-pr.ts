const SECTIONS = ["Summary", "Evidence", "Merge Danger"] as const
const FOOTER = /^Created with\b/
const PLACEHOLDERS =
  /<(?:diagram, diff-sketch, or tree|screenshot\/output\/[^>]*|one-way or two-way|one-word description|optional:[^>]*)>/g
const FENCE_BLOCK = /^ {0,3}(```|~~~)[\s\S]*?^ {0,3}\1[^\n]*$/gm
// Review ledger vocabulary, as in `skills/pr/scripts/check-pr-body.py`.
const FINDING_ID = /^[A-Za-z]{0,3}-?\d{1,4}(?:[.-]\d{1,3})?$/
const SEVERITIES: ReadonlySet<string> = new Set(["blocker", "major", "should", "minor", "nit"])
const SEVERITY_WORDS: Readonly<Record<string, string>> = {
  critical: "blocker", p0: "blocker", high: "major", p1: "major", important: "major",
  medium: "should", p2: "should", low: "minor"
}
const DECISION_WORDS: Readonly<Record<string, string>> = {
  accept: "accepted", accepted: "accepted", fixed: "accepted", fix: "accepted", done: "accepted",
  applied: "accepted", taken: "accepted",
  decline: "declined", declined: "declined", rejected: "declined", reject: "declined",
  wontfix: "declined", wont_fix: "declined", won_t_fix: "declined", disagree: "declined", dropped: "declined",
  defer: "deferred", deferred: "deferred", later: "deferred", follow_up: "deferred", followup: "deferred"
}
const DEFER = /(^|_)(later|defer|deferred|followup|follow_up)(_|$)/

/** Strip fenced blocks, so a heading inside a code sample does not count. */
const unfenced = (body: string): string => body.replace(FENCE_BLOCK, "")

/** Keep fenced blocks but blank their leading `#`, so a visual stays and a heading in it does not count. */
const neutral = (body: string): string => body.replace(FENCE_BLOCK, (block) => block.replace(/^#/gm, " "))

/** Lines under each `## heading` (lowercase key), skipping code fences, plus the headings that hold a deeper one. */
const ledgerSections = (body: string): { readonly found: Map<string, Array<string>>; readonly deep: Set<string> } => {
  const found = new Map<string, Array<string>>()
  const deep = new Set<string>()
  let current: string | undefined
  let fenced = false
  for (const line of body.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    if (/^#{1,6}\s/.test(line)) {
      const heading = /^##\s+(.+?)\s*$/.exec(line)?.[1]?.toLowerCase()
      if (heading !== undefined) {
        current = heading
        if (!found.has(heading)) found.set(heading, [])
      } else {
        if (current !== undefined && /^#{3,6}\s/.test(line)) deep.add(current)
        current = undefined
      }
    } else if (current !== undefined) {
      found.get(current)?.push(line)
    }
  }
  return { found, deep }
}

/** The first Markdown table in `lines` as header cells and rows of cells. */
const tableOf = (lines: ReadonlyArray<string>): readonly [ReadonlyArray<string>, ReadonlyArray<ReadonlyArray<string>>] => {
  const rows: Array<Array<string>> = []
  for (const raw of lines) {
    const line = raw.trim()
    if (line.startsWith("|")) {
      const cells = line.replace(/^\|+|\|+$/g, "").split("|").map((cell) => cell.trim())
      if (!cells.every((cell) => /^:?-{2,}:?$/.test(cell))) rows.push(cells)
    } else if (rows.length > 0) break
  }
  return rows.length > 0 ? [rows[0] ?? [], rows.slice(1)] : [[], []]
}

/** The leading word or phrase of a table cell as a snake_case token. */
const wordOf = (cell: string): string => {
  const head = cell.trim().replace(/^[*_`]+|[*_`]+$/g, "").split(/[:;(,.—–]| - /)[0] ?? ""
  return head.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "")
}

/** The value the first one to three words of `token` name, or "other". */
const named = (token: string, words: Readonly<Record<string, string>>, allowed: ReadonlySet<string> = new Set()): string => {
  const parts = token.split("_")
  for (let size = Math.min(parts.length, 3); size > 0; size--) {
    const head = parts.slice(0, size).join("_")
    const value = Object.hasOwn(words, head) ? words[head] : undefined
    if (value !== undefined) return value
    if (allowed.has(head)) return head
  }
  return "other"
}

/** A defer word anywhere wins: `fixed in follow-up` is deferred. */
const decided = (token: string): string => (DEFER.test(token) ? "deferred" : named(token, DECISION_WORDS))

const councilRounds = (lines: ReadonlyArray<string>): number => {
  for (const line of lines) {
    const match = /^Rounds:\s*(\d{1,3})\b/.exec(line.trim())
    if (match) return Math.min(Number(match[1]), 255)
  }
  let scored = 0
  for (const cells of tableOf(lines)[1]) {
    cells.forEach((cell, i) => {
      if (i > 0 && /^\d{1,2}(?:\.\d{1,2})?\s*\/\s*10$/.test(cell)) scored = Math.max(scored, i)
    })
  }
  return Math.min(scored, 255)
}

const ledgerProblems = (body: string): ReadonlyArray<string> => {
  const { found, deep } = ledgerSections(body)
  const sol = /^Reviewed with sol-loop:\s*(\d{1,3}) rounds?\b/m.exec(body)
  let rounds = sol ? Math.min(Number(sol[1]), 255) : 0
  const council = found.get("council review")
  if (council) rounds = Math.max(rounds, councilRounds(council))
  const lines = found.get("review ledger")
  if (lines === undefined) {
    return sol || council ? ["Body cites a review (sol-loop/council) but lacks a ## Review ledger section."] : []
  }
  if (deep.has("review ledger")) {
    return ["## Review ledger must not hold a ### subheading: the table is read only up to the next heading."]
  }
  const [header, rows] = tableOf(lines)
  if (header.length === 0) {
    if (rounds > 1) return ["Multi-round review cannot use 'No findings.' — log all rounds' findings in ## Review ledger."]
    if (lines.some((line) => /^\s*no findings\.?\s*$/i.test(line))) return []
    return ["## Review ledger needs a Markdown table or 'No findings.' (single-round clean approval only)."]
  }
  const names = header.map(wordOf)
  const missing = ["id", "severity", "decision"].filter((name) => !names.includes(name))
  if (missing.length > 0) {
    return [`## Review ledger table needs the columns Id, Severity and Decision; missing: ${missing.join(", ")}.`]
  }
  if (rows.length === 0) return ["## Review ledger table has no rows; use 'No findings.' for a single-round clean approval."]
  const problems: Array<string> = []
  rows.forEach((cells, index) => {
    const number = index + 1
    if (cells.length < names.length) {
      problems.push(`Review ledger row ${number} has ${cells.length} cells but the header has ${names.length}.`)
      return
    }
    const cell = (name: string): string => cells[names.lastIndexOf(name)] ?? ""
    const id = cell("id").replace(/^[*_` ]+|[*_` ]+$/g, "")
    if (!FINDING_ID.test(id)) {
      problems.push(`Review ledger row ${number}: Id '${id}' is not a finding id such as S1, F2 or R2-1.`)
      return
    }
    const severity = named(wordOf(cell("severity")), SEVERITY_WORDS, SEVERITIES)
    const decision = decided(wordOf(cell("decision")))
    if (severity === "other") {
      problems.push(`Review ledger row ${id}: Severity '${cell("severity")}' is not blocker, major, should, minor or nit.`)
    }
    if (decision === "other") {
      problems.push(`Review ledger row ${id}: Decision '${cell("decision")}' is not accepted, declined or deferred.`)
    }
    if ((severity === "minor" || severity === "nit") && decision !== "declined") {
      problems.push(`Review ledger row ${id}: a minor/nit finding must be declined, not ${decision}; reclassify a verified bug to should/blocker.`)
    }
    if (severity === "blocker" && decision === "deferred") {
      problems.push(`Review ledger row ${id}: a blocker cannot be deferred; accept it or decline it with a reason.`)
    }
    if ((decision === "declined" || decision === "deferred") && cell("reason").replace(/^[*_`\- ]+|[*_`\- ]+$/g, "") === "") {
      problems.push(`Review ledger row ${id}: a ${decision} finding needs a Reason.`)
    }
  })
  return problems
}

/** The text under each `## heading`, up to the next one. A repeated heading adds to its first entry. */
const sectionsOf = (text: string): ReadonlyMap<string, string> => {
  const found = new Map<string, string>()
  let current: string | undefined
  for (const line of text.split("\n")) {
    const heading = /^## +(.+?)\s*$/.exec(line)?.[1]
    if (heading !== undefined) {
      current = heading
      if (!found.has(heading)) found.set(heading, "")
    } else if (current !== undefined) {
      found.set(current, `${found.get(current) ?? ""}${line}\n`)
    }
  }
  return found
}

/** Pure PR body linter, in step with `skills/pr/scripts/check-pr-body.py`. An empty list means the body is fine. */
export const lintPrBody = (rawBody: string): ReadonlyArray<string> => {
  const body = rawBody.replace(/\r\n/g, "\n")
  const problems: Array<string> = []
  const text = neutral(body)
  const headings = Array.from(text.matchAll(/^## +(.+?)\s*$/gm), (match) => match[1] ?? "")
  const seen = headings.filter((heading) => (SECTIONS as ReadonlyArray<string>).includes(heading))
  for (const section of SECTIONS) {
    if (!seen.includes(section)) problems.push(`missing section: ## ${section}`)
  }
  const exact = seen.length === SECTIONS.length && seen.every((heading, i) => heading === SECTIONS[i])
  if (!exact && problems.length === 0) {
    problems.push("use the sections Summary, Evidence, Merge Danger once each and in that order")
  }
  if (!body.trimStart().startsWith("## Summary")) problems.push("body must start at ## Summary")
  const sections = sectionsOf(text)
  const summary = sections.get("Summary") ?? ""
  if (!/^ {0,3}(```|~~~)/m.test(summary) && !summary.includes("![")) {
    problems.push("Summary needs a visual: a fenced diagram, tree, diff, or code block.")
  }
  const evidence = sections.get("Evidence") ?? ""
  if (!/\*\*Before:\*\*\s*\S/.test(evidence) || !/\*\*After:\*\*\s*\S/.test(evidence)) {
    problems.push("Evidence needs filled **Before:** and **After:** lines")
  }
  const danger = sections.get("Merge Danger") ?? ""
  if (!/\*\*Door:\*\* *(one|two)-way\b/i.test(danger)) {
    problems.push("Merge Danger needs **Door:** one-way or two-way")
  }
  if (!/\*\*Blast Radius:\*\* *\S/.test(danger)) {
    problems.push("Merge Danger needs a filled **Blast Radius:** line")
  }
  const placeholders = new Set(body.match(PLACEHOLDERS) ?? [])
  if (placeholders.size > 0) problems.push(`Replace template placeholders: ${Array.from(placeholders).sort().join(", ")}`)
  const lines = unfenced(body).split("\n").filter((line) => line.trim() !== "")
  const footerAt = lines.findIndex((line) => FOOTER.test(line))
  if (footerAt === -1) problems.push("missing the Created with line")
  else if (footerAt !== lines.length - 1) problems.push("the Created with line must come last")
  return [...problems, ...ledgerProblems(body)]
}

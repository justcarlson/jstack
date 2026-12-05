const SECTIONS = ["Summary", "Evidence", "Merge Danger"] as const
const FOOTER = /^Created with\b/

/** Strip fenced blocks, so a heading inside a code sample does not count. */
const unfenced = (body: string): string =>
  body.replace(/^ {0,3}(```|~~~)[^\n]*\n[\s\S]*?^ {0,3}\1[^\n]*$/gm, "")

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
  const text = unfenced(body)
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
  const lines = text.split("\n").filter((line) => line.trim() !== "")
  const footerAt = lines.findIndex((line) => FOOTER.test(line))
  if (footerAt === -1) problems.push("missing the Created with line")
  else if (footerAt !== lines.length - 1) problems.push("the Created with line must come last")
  return problems
}

const SECTIONS = ["Summary", "Evidence", "Merge Danger"] as const
const FOOTER = /^Created with\b/

/** Strip fenced blocks, so a heading inside a code sample does not count. */
const unfenced = (body: string): string =>
  body.replace(/^ {0,3}(```|~~~)[^\n]*\n[\s\S]*?^ {0,3}\1[^\n]*$/gm, "")

/** Pure PR body linter. Returns the problems; an empty list means the body is fine. */
export const lintPrBody = (rawBody: string): ReadonlyArray<string> => {
  const body = rawBody.replace(/\r\n/g, "\n")
  const problems: Array<string> = []
  const text = unfenced(body)
  const headings = Array.from(text.matchAll(/^## +(.+?)\s*$/gm), (match) => match[1] ?? "")
  const seen = headings.filter((heading) => (SECTIONS as ReadonlyArray<string>).includes(heading))
  for (const section of SECTIONS) {
    if (!seen.includes(section)) problems.push(`missing section: ## ${section}`)
  }
  const inOrder = SECTIONS.filter((section) => seen.includes(section))
  if (seen.length === inOrder.length && seen.some((heading, i) => heading !== inOrder[i])) {
    problems.push("sections out of order: use Summary, Evidence, Merge Danger")
  }
  if (!body.trimStart().startsWith("## Summary")) problems.push("body must start at ## Summary")
  if (!/\*\*Before:\*\*\s*\S/.test(body) || !/\*\*After:\*\*\s*\S/.test(body)) {
    problems.push("Evidence needs filled **Before:** and **After:** lines")
  }
  if (!/\*\*Door:\*\* *(one|two)-way\b/i.test(body)) {
    problems.push("Merge Danger needs **Door:** one-way or two-way")
  }
  if (!/\*\*Blast Radius:\*\* *\S/.test(body)) {
    problems.push("Merge Danger needs a filled **Blast Radius:** line")
  }
  const lines = body.split("\n").filter((line) => line.trim() !== "")
  const footerAt = lines.findIndex((line) => FOOTER.test(line))
  if (footerAt === -1) problems.push("missing the Created with line")
  else if (footerAt !== lines.length - 1) problems.push("the Created with line must come last")
  return problems
}

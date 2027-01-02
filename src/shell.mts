import { homedir } from "node:os"
import { resolve } from "node:path"

export const shellPath = (base: string, path: string, env: NodeJS.ProcessEnv) =>
  resolve(
    base,
    path.replace(/^~(?=\/|$)/, () => env.HOME || homedir()),
  )

type Segment = { separator: string; words: string[]; outputs: string[]; stdin: string[] }
export function parseShell(
  text: string,
  inspect: (nested: string) => string | undefined,
  unknownTarget: string,
  bodies: string[],
) {
  const raw = text.replace(
    /(?<!<)<<-?[ \t]*(['"]?)(\w+)\1([^\n]*)\n(.*?)^[ \t]*\2[ \t]*$/gms,
    (_, _quote, _name, head, body) => " \u0002" + bodies.push(body) + " " + head,
  )
  const substitutionPlaceholder = "\u0001"
  let source = "",
    quote = ""
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (ch === "\\" && quote !== "'") {
      source += raw.slice(i, i + 2)
      i++
      continue
    }
    if (quote !== "'" && (ch === "\x60" || raw.startsWith("$(", i))) {
      const tick = ch === "\x60",
        start = i + (tick ? 1 : 2)
      let level = 1,
        q = ""
      for (i = start; i < raw.length; i++) {
        const c = raw[i]!
        if (c === "\\" && q !== "'") {
          i++
          continue
        }
        if (q) {
          if (c === q) q = ""
          continue
        }
        if (c === "'" || c === '"') {
          q = c
          continue
        }
        if (tick && c === "\x60") break
        if (!tick && c === "(") level++
        if (!tick && c === ")" && --level === 0) break
      }
      if (i >= raw.length) return { denial: unknownTarget }
      const why = inspect(raw.slice(start, i))
      if (why) return { denial: why }
      source += substitutionPlaceholder
      continue
    }
    if (ch === quote) quote = ""
    else if (!quote && (ch === "'" || ch === '"')) quote = ch
    source += ch
  }

  const segment = (separator: string): Segment => ({ separator, words: [], outputs: [], stdin: [] })
  const segments = [segment("")]
  const groups: string[][] = []
  let redirect = ""
  const tokens =
    source.match(
      /(?:\d*>>?[&|]?|&>>?|<<<)|(?:[^\s\\"'();|&#>]|\\.|'(?:[^']*)'|"(?:\\.|[^"\\])*")+|#[^\n]*|&&|\|[|&]|[();|&\n]/g,
    ) ?? []
  for (const token of tokens) {
    if (token.startsWith("#")) continue
    const current = segments.at(-1)!
    if (/^(?:\d*>|&>|<<<)/.test(token)) {
      redirect = token
      continue
    }
    if (/^[();|&\n]+$/.test(token)) {
      redirect = ""
      const next = segment(token)
      if (token === "(") {
        groups.push([])
        next.stdin.push(...current.stdin)
      } else if (token === "|" || token === "|&" || groups.length) {
        const [cmd, ...args] = current.words
        if (cmd === "printf" && args.length > 1) {
          const format = args.shift()!
          args.unshift(format.replace(/%s/g, () => args.shift() ?? ""))
        }
        const output = token === "|" || token === "|&" ? next.stdin : groups.at(-1)!
        output.push(...current.stdin, ...args)
        if (token === ")") next.stdin.push(...groups.pop()!)
      }
      segments.push(next)
      continue
    }
    const word = token.replace(
      /'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)/g,
      (_, a, b, c) => a ?? b?.replace(/\\(["\\])/g, "$1") ?? c,
    )
    if (token.startsWith("\u0002")) current.stdin.push(bodies[Number(token.slice(1)) - 1] ?? "")
    else if (redirect === "<<<") current.stdin.push(word)
    else if (redirect) {
      if (!redirect.endsWith("&") || !/^(?:\d+|-)$/.test(word)) current.outputs.push(word)
    } else current.words.push(word)
    redirect = ""
  }
  return { segments }
}

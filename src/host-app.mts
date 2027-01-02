export const hostAppReason =
  "The jstack guard blocks modifying installed host application bundles. Use documented configuration, plugins, or MCP APIs instead."

export const hostAppPath = (path: string) =>
  /(?:^|\/)(?:T3 Code\.app|app\.asar(?:\.unpacked)?|\.local\/share\/t3code)(?:\/|$)|^\/(?:opt|usr\/lib)\/t3code(?:\/|$)/i.test(
    path,
  )

const rsyncValues = new Set(
  "--exclude --exclude-from --include --include-from --filter --rsh --bwlimit --log-file --link-dest --compare-dest --copy-dest --backup-dir --suffix --temp-dir --chmod --chown --files-from --out-format --port".split(
    " ",
  ),
)

export function mutatesHostApp(
  cmd: string,
  args: string[],
  stdin: string[],
  protectedPath: (path: string) => boolean,
) {
  function destination(flag: RegExp, stdout = false) {
    return args.some((arg, i) => {
      const match = flag.exec(arg)
      if (!match) return false
      const file = arg.slice(match[0].length) || args[i + 1] || ""
      return !(stdout && file === "-") && protectedPath(file)
    })
  }
  if (cmd === "dd") return destination(/^of=/)
  if (cmd === "curl") {
    const directory = /^--output-dir(?:=|$)/
    const remote = args.some((a) => /^(?:-[a-zA-Z046]*O[a-zA-Z046]*|--remote-name(?:-all)?)$/.test(a))
    return (
      destination(/^(?:-[046fsSLkvi]*o|--output(?:=|$))/, true) ||
      destination(directory) ||
      (remote && !args.some((a) => directory.test(a)) && protectedPath("."))
    )
  }
  if (cmd === "wget") {
    if (args.includes("--spider")) return false
    const output = /^(?:-[qnvc]*O|--output-document(?:=|$))/
    const directory = /^(?:-[qnvc]*P|--directory-prefix(?:=|$))/
    return (
      destination(output, true) ||
      destination(directory) ||
      (!args.some((a) => output.test(a) || directory.test(a)) && protectedPath("."))
    )
  }
  if (cmd === "unzip")
    return (
      !args.some((a) => /^-[ltp]/.test(a)) &&
      (destination(/^-d/) || (!args.some((a) => a.startsWith("-d")) && protectedPath(".")))
    )
  if (cmd === "tar") {
    const extract = args.some(
      (a, i) =>
        a === "--extract" ||
        a === "--get" ||
        /^-[a-zA-Z]*x[a-zA-Z]*$/.test(a) ||
        (i === 0 && /^x[a-zA-Z]*$/.test(a)),
    )
    const directory = /^(?:-C|--directory(?:=|$))/
    return extract && (args.some((a) => directory.test(a)) ? destination(directory) : protectedPath("."))
  }
  if (cmd === "patch") {
    if (args.includes("--dry-run")) return false
    const directory = /^(?:-d|--directory(?:=|$))/
    return (
      destination(directory) ||
      args.some(
        (arg, i) =>
          !arg.startsWith("-") && args[i - 1] !== "-i" && args[i - 1] !== "--input" && protectedPath(arg),
      ) ||
      (!args.some((a) => directory.test(a)) && protectedPath("."))
    )
  }
  if (
    cmd === "find" &&
    (args.includes("-delete") ||
      args.some((a, i) => /^-exec(dir)?$/.test(a) && /^(?:.*\/)?rm$/.test(args[i + 1] ?? "")))
  )
    return args.some(protectedPath)
  if (/^(?:tee|rm|chmod|chown|touch|truncate|unlink|rmdir|mkdir)$/.test(cmd)) return args.some(protectedPath)
  if (cmd === "rsync") {
    let dest = ""
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!
      if (arg === "--") return protectedPath(args.at(-1) === "--" ? dest : args.at(-1)!)
      if (rsyncValues.has(arg) || /^-[a-zA-Z]*[feT]$/.test(arg)) i++
      else if (!arg.startsWith("-")) dest = arg
    }
    return protectedPath(dest)
  }
  if (/^(?:cp|install|ln|mv)$/.test(cmd)) {
    if (cmd === "mv" && args.some(protectedPath)) return true
    const target = args.findIndex((arg) => /^(?:-t|--target-directory(?:=|$))/.test(arg))
    if (target >= 0)
      return protectedPath(
        args[target]!.replace(/^(?:-t|--target-directory)=?/, "") || args[target + 1] || "",
      )
    if (cmd === "install" && args.some((arg) => arg === "-d" || arg === "--directory"))
      return args.some(protectedPath)
    return protectedPath(args.findLast((arg) => !arg.startsWith("-")) ?? "")
  }
  if (/^(?:g?sed|perl)$/.test(cmd) && args.some((arg) => /^(-[a-zA-Z]*i|--in-place(?:=|$))/.test(arg)))
    return args.some(protectedPath)
  if (
    cmd === "asar" ||
    (/^(?:npx|pnpm|bunx|yarn)$/.test(cmd) && args.some((a) => /^(?:@electron\/)?asar(?:@|$)/.test(a)))
  ) {
    const action = args.findIndex((a) => /^(?:pack|p|extract|e)$/.test(a))
    return action >= 0 && protectedPath(args[action + 2] ?? "")
  }
  if (!/^(?:python[\d.]*|nodejs|node|bun|deno|ruby|perl|tsx)$/.test(cmd)) return false
  const script = [...args, ...stdin].join("\n").replace(/\b(?:process|sys)\.std(?:out|err)\.write\s*\(/g, "(")
  const mutation =
    /\bopen\b[^;\n]*['"]>>?['"]|\b(?:write(?:TextFile|File|_text|_bytes)?|appendFile|createWriteStream|unlink|rename|remove|rm|rmdir|replaceFile|chmod|chown|truncate|symlink|link|copyFile|copy|move|rmtree|mkdir|touch)(?:Sync)?\s*\(|\bopen(?:Sync)?\s*\([^)]*['"][rwax+bt]*[wax+][rwax+bt]*['"]/
  if (!mutation.test(script)) return false
  return (
    args.some(protectedPath) || [...script.matchAll(/(['"`])([^\n]*?)\1/g)].some((m) => protectedPath(m[2]!))
  )
}

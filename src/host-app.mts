export const hostAppReason =
  "The jstack guard blocks modifying installed host application bundles. Use documented configuration, plugins, or MCP APIs instead."

export const hostAppPath = (path: string) =>
  /(?:^|\/)(?:T3 Code\.app|app\.asar(?:\.unpacked)?|\.local\/share\/t3code)(?:\/|$)|^\/(?:opt|usr\/lib)\/t3code(?:\/|$)/i.test(
    path,
  )

export function mutatesHostApp(cmd: string, args: string[], protectedPath: (path: string) => boolean) {
  if (/^(?:tee|rm|chmod|chown|touch|truncate|unlink|rmdir|mkdir)$/.test(cmd)) return args.some(protectedPath)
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
  if (!/^(?:python[\d.]*|nodejs|node|bun|deno)$/.test(cmd)) return false
  const script = args.join(" ").replace(/\b(?:process|sys)\.std(?:out|err)\.write\s*\(/g, "(")
  const mutation =
    /\b(?:write(?:File|_text|_bytes)?|appendFile|createWriteStream|unlink|rename|remove|rm|rmdir|replaceFile|chmod|chown|truncate|symlink|link|copyFile|copy|move|rmtree|mkdir|touch)(?:Sync)?\s*\(|\bopen(?:Sync)?\s*\([^)]*['"][rwax+bt]*[wax+][rwax+bt]*['"]/
  if (!mutation.test(script)) return false
  return (
    args.some(protectedPath) || [...script.matchAll(/(['"`])([^\n]*?)\1/g)].some((m) => protectedPath(m[2]!))
  )
}

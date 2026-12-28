const hidden = "[REDACTED]"
export const redact = (s: string) =>
  s
    .replace(
      /\bgh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|\bsk-[A-Za-z0-9_-]{12,}|\bxox[abprs]-[A-Za-z0-9-]{6,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{30,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
      hidden,
    )
    .replace(/:\/\/[^/\s@]+@/g, "://" + hidden + "@")
    .replace(/\bbearer\s+[^\s"']+/gi, "Bearer " + hidden)
    .replace(
      /(["']?)\b([A-Za-z0-9_-]*(?:password|passwd|secret|token|api[_-]?key|authorization))\b\1(\s*[:=]\s*)(?:(["'])(?:\\.|(?!\4).)*\4|[^\s"',;&}\]]+)/gi,
      "$1$2$1$3$4" + hidden + "$4",
    )
    .replace(/\/(?:home|Users)\/[A-Za-z0-9._-]+/g, "~")
    .replace(/\b[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.ts\.net\b/gi, "<tailnet-host>")
    .replace(/(?<![\d.])100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}(?!\d)/g, "<cgnat-ip>")
export function safeArgv(argv: string[]) {
  let hide = false
  return argv.map((arg) => {
    const next = hide
    hide = false
    if (next && !arg.startsWith("-")) return hidden
    const k = arg.split("=")[0]!
    if (
      /^-[\w-]+$/.test(k) &&
      /[-_](token|password|passwd|pass|secret|api[-_]?key|private[-_]key|authorization|cookie|bearer|credentials?|auth)([-_]|$)/i.test(
        k,
      )
    ) {
      if (arg.includes("=")) return k + "=" + hidden
      hide = true
    }
    return /^\w*(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|CREDENTIAL|PRIVATE_?KEY|COOKIE)\w*=/i.test(arg)
      ? k + "=" + hidden
      : redact(arg)
  })
}

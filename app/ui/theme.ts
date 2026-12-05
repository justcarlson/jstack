import type { ThemeMode } from "./logic/types"

/**
 * The browser side of the theme. The mode itself lives in `ShellLogic`; this
 * file only reads and writes what the page and the browser keep for it.
 */
const STORAGE_KEY = "jstack.theme"
const LIGHT = "#f3efe8"
const DARK = "#191714"

const isMode = (value: unknown): value is ThemeMode => value === "auto" || value === "light" || value === "dark"

export const readStoredTheme = (): ThemeMode => {
  // oxlint-disable-next-line executor/no-try-catch-or-throw -- browser storage adapter: blocked storage throws.
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY)
    return isMode(stored) ? stored : "auto"
  } catch {
    // Private windows and blocked storage throw. The page then starts on auto.
    return "auto"
  }
}

const systemDark = (): boolean => window.matchMedia("(prefers-color-scheme: dark)").matches

/** The colour the page really shows, for the browser's own chrome. */
export const resolvedColor = (mode: ThemeMode): string =>
  mode === "dark" || (mode === "auto" && systemDark()) ? DARK : LIGHT

const paint = (mode: ThemeMode): void => {
  const root = document.documentElement
  root.dataset.theme = mode
  const color = resolvedColor(mode)
  root.style.background = color
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (meta === null) {
    meta = document.createElement("meta")
    meta.name = "theme-color"
    document.head.appendChild(meta)
  }
  meta.content = color
}

let current: ThemeMode = "auto"
let watching = false

/** Set the mode on the page, remember it, and follow the system while it is auto. */
export const applyTheme = (mode: ThemeMode): void => {
  current = mode
  paint(mode)
  // oxlint-disable-next-line executor/no-try-catch-or-throw -- browser storage adapter: blocked storage throws.
  try {
    window.localStorage.setItem(STORAGE_KEY, mode)
  } catch {
    // The theme still shows. It just will not be remembered.
  }
  if (!watching) {
    watching = true
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
      if (current === "auto") paint("auto")
    })
  }
}

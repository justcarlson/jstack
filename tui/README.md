# jstack tui

The terminal host for the Executor app. It shares the `.logic()` modules in `app/ui/logic/` with the web page, so a key press and a click run the same code.

Run it: `bun tui/main.ts` (Bun 1.3.14 or newer), or `node --experimental-ffi tui/main.ts` (Node 26.4 or newer). OpenTUI draws through a native library, so a real terminal and one of those runtimes are needed. It runs on the demo client; the live client is the browser `apps/client` bridge.

Keys: `1`-`4` tabs, `a` approve, `r` reject, `y` confirm, `n` or `escape` cancel, `s` ship the taste pick, `t` cycle the theme, `l` message log on the Rig tab, `f` refresh, `q` quit.

Tests need no native library: `app-dev/tests/tui.test.ts` mounts the same screens on `TestHost` with `TestOpenTuiEvents`, so CI runs them headless.

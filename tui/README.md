# jstack tui

The terminal host for the Executor app. It shares the `.logic()` modules in `app/ui/logic/` with the web page, so a key press and a click run the same code.

It runs live on Executor V2. `ExecutorMcpClientLive.ts` posts JSON-RPC to `<host>/mcp` (MCP Streamable HTTP, JSON or event-stream answers, one session, a new one after a 404) and calls the app as `tools.jstack.<tool>` through Executor's `call` meta-tool.

Run it: `bun tui/main.ts` (Bun 1.3.14 or newer), or `node --experimental-ffi tui/main.ts` (Node 26.4 or newer). After an install, `jstack-tui` runs the same file. OpenTUI draws through a native library, so a real terminal and one of those runtimes are needed.

Host: `--host <url>`, then `EXECUTOR_HOST`, then `~/.config/executor/host` (or `host` in `~/.config/executor/config.json`).
Token: `EXECUTOR_TOKEN`, then `EXECUTOR_API_KEY`, then `~/.config/executor/token` (mode 0600). There is no token flag: an argument shows in `ps`.

With no host or token the TUI stops with an error that says what to set. It never falls back to sample data. `--demo` opts in to fixed sample data and talks to no server.

`--check` (or `--status`) needs no terminal: it reads the epic, the inbox and the hindsight digest once through the live client, prints one JSON line such as `{"ok":true,"epic":"epic-1","inbox":2,"hindsight":1}`, and exits 0, or 1 with `{"ok":false,"error":"..."}`.

Keys: `1`-`4` tabs, `a` approve, `r` reject, `y` confirm, `n` or `escape` cancel, `s` ship the taste pick, `t` cycle the theme, `l` message log on the Rig tab, `f` refresh, `q` quit.

Tests need no native library: `app-dev/tests/tui.test.ts` mounts the same screens on `TestHost` with `TestOpenTuiEvents`, and `app-dev/tests/tui-mcp-client.test.ts` runs the live client against a stub `fetch`, so CI runs both headless.

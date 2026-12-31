# Installer JSON API v1 and v2

Use Node 24.22 or later. Call the checkout's `scripts/install.mjs` from any directory. The installer and all installed commands run without a package manager. Existing integrations that imported the Python installer should switch to this process boundary.

```sh
node scripts/install.mjs --json-api meta --home "$HOME" --rig "$rig" --render-dir "$render"
node scripts/install.mjs plan --json --home "$HOME" --client codex --only project-goals
node scripts/install.mjs render --json --rig "$rig" --only project-goals --no-deps
node scripts/install.mjs apply --json --client antigravity
node scripts/install.mjs check --json --client antigravity
node scripts/install.mjs reconcile --json --client antigravity
```

Pass either `--json-api OP` or `OP --json`. Stdout carries one UTF-8 JSON object. Default replies keep *jstack.install/1*. Pass `--schema jstack.install/2` for the same operations with absolute `runtime.cli` and `runtime.guard` paths. Match `schema` and `operation`, then read `code`. Allow new fields in this version. Never parse human-readable lines to infer ownership. Treat replies as local data because they can include home paths, the validated rig and rendered instructions.

| Operation | Effect |
| --- | --- |
| `meta` | Validate the rig, resolve dependencies, inspect all overlay slots and report client locations. Read-only. |
| `plan` | Inspect selected clients and proposed renders, including conflicts and caps. Read-only. An absent install is drift. |
| `check` | Check the requested installed state. Read-only. Native clients check the bundle, plugin registration and duplicate links. |
| `render` | With a rig, write selected slot trees under the render root. Does not register plugins or install skill links. |
| `apply` | Render and install. `--uninstall` removes owned entries, retaining local edits. `--install-hook` writes managed post-merge and post-checkout hooks. |
| `reconcile` | Equivalent to `apply --reconcile`. Refresh previously owned installs using their existing mode. Leave uninstalled skills and unregistered plugins alone. |

Exit 0 means the requested operation succeeded. Exit 1 means drift, refusal or a partial install. Exit 2 means bad input, invalid rig or an execution failure. On early failure only `schema`, `code` and `errors` are guaranteed. A client that repairs drift should re-run `check` after applying.

## Inputs

- `--home DIR` fixes the client and configuration roots for that home. Without it the process uses the current home, XDG directories and `CODEX_HOME`. All explicit paths resolve against the caller's working directory.
- `--client all|codex|opencode|claude|antigravity` defaults to all detected clients. An explicit client also works in a new home. `--only name,name` selects skills and adds transitive dependencies unless `--no-deps` is present. Native clients install the entire plugin and skip a selective `--only` operation.
- `--mode symlink|copy` selects the Codex and OpenCode installation mode. `--rig FILE` requires a valid *jstack.rig/1* file. If omitted, an absent default rig means stock content.
- `--render-dir DIR` and `--bundle-dir DIR` override the paths returned as `render_root` and `bundle`. The latter names the plugin pointer itself. `--claude-bin FILE` selects the Claude executable. `--hooks-dir DIR` overrides the Git hook directory.
- `--inspect PATH` adds `inspection` for one entry before the operation. Use with `meta` for a read-only ownership query.

## Response fields

| Field | Value |
| --- | --- |
| `schema`, `operation`, `code` | Versioned string, operation name, integer process status. |
| `version`, `source` | Plugin version and absolute checkout root used to validate markers. |
| `rig_schema`, `rig_path`, `rig`, `rig_digest` | Schema name, absolute path, validated object or null, SHA-256 of compact recursively key-sorted ASCII JSON, or an empty string with no rig. |
| `plugin_clients`, `plugin_dirs` | `["claude","antigravity"]` and real-path-deduplicated Antigravity plugin directories, global first and then T3 profiles. |
| `detected`, `clients`, `skill_dirs` | Map from client name to boolean, selected client names, and map to absolute per-client skills directories. |
| `skills`, `slots`, `overlay_cap` | Selected names including dependencies, **all** slot records and the 1,024-byte growth cap. |
| `render_root`, `bundle`, `marker` | Absolute render root, plugin pointer and marker basename `.jstack-install.json`. |
| `inspection` | Optional object with `path`, skill `owned`, `bundle_owned`, trusted `marker` or `{}`, `tree_digest` for a physical directory or null, and whether Claude is `registered`. |
| `checks` | Array of `{name,state}` pairs from client inspections. `name` identifies a path or plugin. `state` equals `ok` for current entries. Treat every other value as drift. |
| `lines`, `errors` | Arrays of diagnostic strings. A mutation can make partial progress before an error. |

A slot record has string fields `name`, `out`, `text` and `source_digest`, booleans `has_slot`, `owned`, `conflict` and `over_cap`, signed UTF-8 byte difference `growth`, and `drift`. Absence from `slots` means no slot. `drift` is null when current, otherwise `not rendered`, `skill source changed`, `rig changed` or `rendered folder edited`. `owned` and `drift` reflect successful renders. Check `conflict` and `over_cap` before using `text`. Over-cap installs report a refusal and fall back to stock. Foreign directories are never adopted.

## Silent Cartographer

Read `meta` with the policy's home, rig and render root. Intersect `plugin_clients` with the policy's clients. Use `detected[client]` and `plugin_dirs` to inspect profiles. Filter `slots` by policy skill name, excluding local overrides. Validate `growth`, `conflict`, `owned` and `drift` before applying. Use `render` for the selected skill trees, then `check` or `apply` once per detected native client without `--only`. Keep the returned `bundle` path stable when registering clients.

## Publication and recovery

Writers hold a per-home lock followed by a bundle lock. The installer copies a new generation, seals its marker and renames a temporary symlink over the stable pointer. Interrupted staging leaves the previous release reachable. Retained generations may contain local overlays and should stay private. A legacy nonempty bundle directory requires a filesystem and GNU `mv` supporting `--exchange --no-copy` for the initial switch. If unavailable the installer leaves that directory in place and reports an error. Ordinary switches use Node's rename operation.

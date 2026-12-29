# Learning more about Effect

Read `node_modules/effect/AGENTS.md` completely before writing Effect code.
Use the installed `node_modules/effect/ai-docs` and `node_modules/effect/src` for API details.

## Runtime

`npx skills add` installs judgment skills only. Use `./install.sh` or the full
Claude/Codex plugin for `bin/jstack.mjs` and `bin/jstack-guard.mjs`. Check
`node bin/jstack.mjs doctor` before executable workflows.

## Code Review Rules

- Change the .mts source and rebuild. Both bundles and the stable launchers run offline with Node 24.22+ from any directory.
- Preserve marker ownership, deny responses, exact lease charges, and proof freshness on concurrent writes.
- Pair durable protocol changes with bounded models and tests of observable behavior.

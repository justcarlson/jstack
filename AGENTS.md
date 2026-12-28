# Learning more about Effect

Read `node_modules/effect/AGENTS.md` completely before writing Effect code.
Use the installed `node_modules/effect/ai-docs` and `node_modules/effect/src` for API details.

## Code Review Rules

- Change the .mts entry and rebuild its executable. Each installed skill runs with just Node from any directory.
- Preserve marker ownership, deny responses, exact lease charges, and proof freshness on concurrent writes.
- Pair durable protocol changes with bounded models and tests of observable behavior.

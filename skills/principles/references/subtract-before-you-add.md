# Subtract before you add

Apply when: a change adds a layer, flag, helper, rule, workflow or file.

- **Laziness protocol:** ask whether the new file, flag, rule or workflow needs
  to exist at all before writing it; prefer the minimum structural change.
- First list what the change makes dead: callers, wrappers, duplicate prose,
  flags with one live value, validators repeating a boundary check.
- Delete those in the same change, before the new code goes in.
- A net-positive diff needs a reason naming the behavior it adds.

Check: `jstack gate distill compare --fail-on-shell-game` and `size-budget.json`
ratchets show LOC, branches and prose did not grow without new behavior.

Counter-signal: a public API with outside users. Deprecate on a dated path.

# Subtract before you add

Apply when: a change adds a layer, flag, helper, option or file.

- First list what the change makes dead: callers, wrappers, flags with one live
  value, validators that repeat a boundary check.
- Delete those in the same change, before the new code goes in.
- When the old shape and the new shape can both exist, remove the old one now.
- A net-positive diff needs a reason that names the behavior it adds.

Check: `distill-metrics.py compare --fail-on-shell-game` shows LOC and branches
did not grow without new behavior.

Counter-signal: a public API with outside users. Deprecate on a dated path.

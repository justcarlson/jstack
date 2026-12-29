# Migrate callers, then delete

Apply when: a new API, helper or path replaces an old one.

- Move every caller to the new shape in the same change or the next one.
- Then delete the old shape. Do not leave both to drift.
- Search for callers with a syntax-aware tool, not only a text search.
- A shim needs an owner and a removal date, or it stays forever.

Check: `jstack gate distill compare` shows files and LOC drop when the old path
goes; judgment for the caller search.

Counter-signal: callers outside this repo. Publish a deprecation with a date,
and keep the old path until that date.

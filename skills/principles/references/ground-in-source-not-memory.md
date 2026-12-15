# Ground in source, not memory

Apply when: you are about to use an API, flag or library behavior from recall, especially for a fast-moving library.

- Model memory is stale for libraries that change monthly. Treat it as a guess.
- Grep the real source first: a read-only local clone from the rig `references`, or the installed package.
- Copy the signature, option name or error text from what you read, not from what you remember.
- Cite the file and line in the PR or note when the choice depends on it.

Check: the symbol you call appears in a grep of the reference source or the installed code, at the version in use.

Counter-signal: the API is stable and already used in this repo. Follow the existing call site and skip the lookup.

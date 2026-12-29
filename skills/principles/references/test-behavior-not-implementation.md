# Test behavior, not implementation

Apply when: you write, review or keep a permanent test.

- Call the public surface: the CLI, the API or the function contract.
- Assert what a user or a caller would see, not which helper ran.
- A refactor that keeps behavior must keep the test green.
- Keep one-time proof in the packet, not in the test suite.

Check: `project-goals/references/test-bar.md` and
`jstack gate proof verify --check-test-bar <base>`.

Counter-signal: a timing, ordering or locking contract. There the steps are
the behavior.

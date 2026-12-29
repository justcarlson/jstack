# Model the protocol before coding

Apply when: correctness spans a crash, retry, timeout, concurrent writer,
external acknowledgment or interleaving of durable steps.

Check: state the harm, invariant, progress obligation and assumptions about
atomicity, fairness and the environment. Map each action to its code boundary.
Bound actors, data, retries and failures. Explore safety and liveness, including
the window between effect and acknowledgment. Remove one protection at a time.
Demand a reachable trace of the named harm and replay it against the real code.
Keep the model, bounds, state floors and executable twin together. Check the
base manifest with `jstack gate spec`. A timeout proves nothing beyond the
explored states. See `templates/spec-gate.yml` for CI.

Counter-signal: a pure transformation with a single atomic write and no
interleaving hazard is usually better covered by types or a property test.

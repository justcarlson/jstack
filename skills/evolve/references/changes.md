# Evidence for changes

## Distill

Run `jstack gate guardrails all` and `jstack gate distill baseline` before
changes. Save the base SHA, caller map, public inputs, outputs, errors, effects,
permissions and performance. Include uncommon supported surfaces. Prove the
same cases afterward. Separate tests from production metrics.

Audit layers for distinct owners and consumers. Delete unused indirection,
collapse pass-throughs, put policy at its boundary and use discriminated
unions for mutually exclusive states. Consult current lint documentation.
Prefer a maintained rule with explicit safe exceptions. Inspect actual findings
before enabling it. Keep related paths readable together.

Run `jstack gate distill compare --fail-on-shell-game` on identical paths.
Check lines, files, branch counts, size distribution, folder shape and
slop_signals. Reject moving branches into helpers, generated files, exclusions
or tests. Never raise a ceiling to pass. Repeat guardrails, proof and review.
Explain retained complexity and stop if behavior or critical coverage regresses.

## CI

Use `jstack eval ci-timings OWNER/REPO --runs 100 --event pull_request --steps`
and repeat for push on the base. Split queue, checkout, setup, cache and
execution. Compare p50/p90, retries on the same head, flaky failures and
critical dependent chains. Cite run, job, step and seconds. Rank expected
critical seconds saved times monthly runs, with compute cost separately.

Check cancellation of superseded runs, trigger duplication, checkout depth,
cache hit rate, repeated installs, startup overhead, job balance, redundant
artifacts and slow tests. Preserve proof and failure visibility. Public fork
code uses hosted runners. Never expose private runners or credentials to it.
Keep one always-running required aggregate, filter inside jobs and propagate
failures. Local-only verification needs a private solo repository, deterministic
clean checks and no automatic bot changes.

With edit authority isolate each selected change and compare matched runs,
including cold caches and failures. Reject any unmeasured speed claim. Preserve
protection and report remaining bottlenecks.

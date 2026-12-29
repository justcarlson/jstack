# Paired decisions

Before measuring, lock direction, minimum worthwhile gain and independent
maximum acceptable loss. Use `jstack gate sprt` or `jstack wave climb eval-sprt`.
For deterministic comparisons require worthwhile gain, or fewer lines and
noninferiority within the loss margin.

For noisy cases pair baseline and candidate on matched inputs and seeds,
warm up and interleave. Use stochastic mode, Gaussian SPRT, predeclared
alpha, beta and pair limits, and seeded paired bootstrap. Require positive
lower 95% bound for gain. A simplicity keep requires fewer lines and lower
bound at least negative maximum acceptable loss. Never use the gain threshold
as loss tolerance. Continue undecided pairs up to cap. Inconclusive cannot
promote. Enforce p95, RSS and bundle limits independently.

Require all repeats (three for flaky evaluators). A failed hypothesis enters
the graveyard and advances stall. A crash, timeout or disk fault is infra_error.
Repair and retry without charging a stall or declaring the hypothesis dead.

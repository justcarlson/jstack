# Escape ledger

Each row covers one occurrence. Review or remove it before the UTC date in the last column.

| File | Kind and rule | Owner | Reason | Sunset |
| --- | --- | --- | --- | --- |
| src/cli.mts | oxlint-disable-next-line executor/no-try-catch-or-throw | maintainers | Abort a synchronous transaction before another write | 2027-12-01 |
| src/cli.mts | oxlint-disable-next-line executor/no-json-parse | maintainers | Decode opaque JSON once at the process boundary | 2027-12-01 |
| src/cli.mts | oxlint-disable-next-line executor/no-try-catch-or-throw | maintainers | Close synchronous descriptors even on OS errors | 2027-12-01 |
| src/cartridges/metered-venice.mts | oxlint-disable-next-line executor/no-raw-fetch | maintainers | Bound snapshot streams and reject redirects before sending authorization | 2027-12-01 |
| evals/run_review_evals.mts | oxlint-disable-next-line executor/no-try-catch-or-throw | maintainers | Restore cwd and clean up failing fixture repositories | 2027-12-01 |

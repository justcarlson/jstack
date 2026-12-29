---- MODULE Climb ----
EXTENDS Naturals
CONSTANT Atomic
VARIABLES rung, ledger, staged, holdout, spent, crashes
vars == <<rung, ledger, staged, holdout, spent, crashes>>

Init ==
    /\ rung = 0 /\ ledger = 0 /\ staged = 0
    /\ holdout = 0 /\ spent = 0 /\ crashes = 0

Decide ==
    /\ staged = 0 /\ rung < 2 /\ spent < 2 /\ holdout = 0
    /\ staged' = rung + 1
    /\ ledger' = IF Atomic THEN ledger ELSE rung + 1
    /\ UNCHANGED <<rung, holdout, spent, crashes>>

Commit ==
    /\ staged > 0
    /\ rung' = staged /\ ledger' = staged
    /\ spent' = spent + 1 /\ holdout' = 1 /\ staged' = 0
    /\ UNCHANGED <<crashes>>

Audit ==
    /\ holdout = 1
    /\ holdout' = 0
    /\ UNCHANGED <<rung, ledger, staged, spent, crashes>>

Crash ==
    /\ crashes = 0 /\ staged > 0
    /\ crashes' = 1 /\ staged' = 0
    /\ UNCHANGED <<rung, ledger, holdout, spent>>

\* One inconclusive evaluation may be retried without publishing a rung.
Inconclusive ==
    /\ staged > 0 /\ crashes = 0
    /\ staged' = 0 /\ crashes' = 2
    /\ UNCHANGED <<rung, ledger, holdout, spent>>

Next == Inconclusive \/ Decide \/ Commit \/ Audit \/ Crash
Spec == Init /\ [][Next]_vars
LiveSpec == Spec /\ WF_vars(Next)
Settled == <> (rung = 2 /\ holdout = 0)

\* An interrupted publication cannot advance the visible ledger without charging its rung.
RecoverableRung == ledger = rung /\ spent = rung /\ spent <= 2
====

---- MODULE Wave ----
EXTENDS Naturals
CONSTANT Atomic
VARIABLES leases, reserve, spent, pace, tripped, tree, tries, crashes
vars == <<leases, reserve, spent, pace, tripped, tree, tries, crashes>>

Init ==
    /\ leases = 0
    /\ reserve = 0
    /\ spent = 0
    /\ pace = 0
    /\ tripped = 0
    /\ tree = 0
    /\ tries = 0
    /\ crashes = 0

Admit ==
    /\ tries < 3 /\ pace = 0 /\ tripped = 0 /\ (leases < 2 /\ IF Atomic THEN spent + reserve < 2 ELSE TRUE)
    /\ leases' = leases + 1
    /\ reserve' = reserve + 1
    /\ pace' = 1
    /\ tries' = tries + 1
    /\ UNCHANGED <<spent, tripped, tree, crashes>>

Tick ==
    /\ pace = 1
    /\ pace' = 0
    /\ UNCHANGED <<leases, reserve, spent, tripped, tree, tries, crashes>>

Close ==
    /\ leases > 0
    /\ leases' = leases - 1
    /\ spent' = spent + 1
    /\ reserve' = reserve - 1
    /\ UNCHANGED <<pace, tripped, tree, tries, crashes>>

Trip ==
    /\ leases > 0 /\ tripped = 0
    /\ tripped' = 1
    /\ UNCHANGED <<leases, reserve, spent, pace, tree, tries, crashes>>

Gate ==
    /\ leases = 1 /\ tree = 0
    /\ tree' = 1
    /\ UNCHANGED <<leases, reserve, spent, pace, tripped, tries, crashes>>

Expire ==
    /\ crashes = 1 /\ leases > 0
    /\ leases' = leases - 1
    /\ spent' = spent + 1
    /\ reserve' = reserve - 1
    /\ UNCHANGED <<pace, tripped, tree, tries, crashes>>

Crash ==
    /\ leases > 0 /\ crashes = 0
    /\ crashes' = 1
    /\ UNCHANGED <<leases, reserve, spent, pace, tripped, tree, tries>>

Next == Admit \/ Tick \/ Close \/ Trip \/ Gate \/ Expire \/ Crash
Spec == Init /\ [][Next]_vars
LiveSpec == Spec /\ WF_vars(Next)
Settled == <> (leases = 0 /\ (tries = 2 \/ tripped = 1))

\* No request may reuse a committed unit, even during the next pace window.
BoundedAdmission == leases <= 2 /\ spent + reserve <= 2 /\ leases = reserve
====

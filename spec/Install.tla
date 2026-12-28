---- MODULE Install ----
EXTENDS Naturals
CONSTANT Atomic
VARIABLES owner, stage, pointer, crashes
vars == <<owner, stage, pointer, crashes>>

Init ==
    /\ owner = 0
    /\ stage = 0
    /\ pointer = 1
    /\ crashes = 0

Acquire ==
    /\ owner = 0 /\ pointer # 2
    /\ owner' = 1
    /\ UNCHANGED <<stage, pointer, crashes>>

Stage ==
    /\ owner = 1 /\ stage = 0
    /\ stage' = 1
    /\ UNCHANGED <<owner, pointer, crashes>>

Seal ==
    /\ stage = 1 /\ owner = 1
    /\ stage' = 2
    /\ UNCHANGED <<owner, pointer, crashes>>

Publish ==
    /\ stage = 2 /\ owner = 1
    /\ pointer' = IF Atomic THEN 2 ELSE 0
    /\ owner' = 0
    /\ UNCHANGED <<stage, crashes>>

Crash ==
    /\ owner = 1 /\ crashes = 0
    /\ owner' = 0
    /\ stage' = 0
    /\ crashes' = 1
    /\ UNCHANGED <<pointer>>

Next == Acquire \/ Stage \/ Seal \/ Publish \/ Crash
Spec == Init /\ [][Next]_vars
LiveSpec == Spec /\ WF_vars(Next)
Settled == <> (pointer = 2)

\* A previously installed bundle stays reachable across a switch.
AlwaysInstalled == pointer \in {1,2}
====

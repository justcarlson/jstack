---- MODULE Epic ----
EXTENDS Naturals
CONSTANT Atomic
VARIABLES wave, task, head, proof, review, crashes
vars == <<wave, task, head, proof, review, crashes>>

Init ==
    /\ wave = 1
    /\ task = 0
    /\ head = 1
    /\ proof = 0
    /\ review = 0
    /\ crashes = 0

Assign ==
    /\ task = 0
    /\ task' = 1
    /\ UNCHANGED <<wave, head, proof, review, crashes>>

Prove ==
    /\ task = 1 /\ proof # head
    /\ proof' = head
    /\ UNCHANGED <<wave, task, head, review, crashes>>

Review ==
    /\ task = 1 /\ review = 0
    /\ review' = 1
    /\ UNCHANGED <<wave, task, head, proof, crashes>>

Push ==
    /\ task = 1 /\ head = 1
    /\ head' = 2
    /\ review' = 0
    /\ UNCHANGED <<wave, task, proof, crashes>>

Merge ==
    /\ task = 1 /\ review = 1 /\ (IF Atomic THEN proof = head ELSE proof > 0)
    /\ task' = 2
    /\ UNCHANGED <<wave, head, proof, review, crashes>>

Advance ==
    /\ task = 2 /\ wave = 1
    /\ wave' = 2
    /\ UNCHANGED <<task, head, proof, review, crashes>>

Crash ==
    /\ task = 1 /\ crashes = 0
    /\ crashes' = 1
    /\ UNCHANGED <<wave, task, head, proof, review>>

Next == Assign \/ Prove \/ Review \/ Push \/ Merge \/ Advance \/ Crash
Spec == Init /\ [][Next]_vars
LiveSpec == Spec /\ WF_vars(Next)
Settled == <> (wave = 2)

\* A checkpoint cannot merge with stale proof.
ReadyBeforeMerge == task = 2 => (proof = head /\ review = 1)
====

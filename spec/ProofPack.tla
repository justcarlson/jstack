---- MODULE ProofPack ----
EXTENDS Naturals
CONSTANT Atomic
VARIABLES workspace, head, baseline, run, replay, mutation, evidence, verified, block, crashes
vars == <<workspace, head, baseline, run, replay, mutation, evidence, verified, block, crashes>>

Init ==
    /\ workspace = 0 /\ head = 1 /\ baseline = 0
    /\ run = 0 /\ replay = 0 /\ mutation = 0
    /\ evidence = 0 /\ verified = 0 /\ block = 0 /\ crashes = 0

Idle == run = 0 /\ replay # 1 /\ mutation # 1

Baseline ==
    /\ baseline = 0
    /\ baseline' = 1
    /\ UNCHANGED <<workspace, head, run, replay, mutation, evidence, verified, block, crashes>>

Start ==
    /\ baseline = 1 /\ run = 0 /\ evidence # head /\ mutation # 1
    /\ run' = head
    /\ UNCHANGED <<workspace, head, baseline, replay, mutation, evidence, verified, block, crashes>>

Finish ==
    /\ run # 0
    /\ evidence' = run /\ run' = 0
    /\ UNCHANGED <<workspace, head, baseline, replay, mutation, verified, block, crashes>>

Replay ==
    /\ replay < 2 /\ mutation # 1
    /\ replay' = replay + 1
    /\ UNCHANGED <<workspace, head, baseline, run, mutation, evidence, verified, block, crashes>>

Scratch == TRUE
Plant ==
    /\ Idle /\ mutation = 0
    /\ mutation' = 1
    /\ workspace' = IF Scratch THEN workspace ELSE 1
    /\ UNCHANGED <<head, baseline, run, replay, evidence, verified, block, crashes>>

Restore ==
    /\ mutation = 1
    /\ mutation' = 2 /\ workspace' = 0
    /\ UNCHANGED <<head, baseline, run, replay, evidence, verified, block, crashes>>

Move ==
    /\ head = 1
    /\ head' = 2 /\ verified' = 0
    /\ UNCHANGED <<workspace, baseline, run, replay, mutation, evidence, block, crashes>>

Block ==
    /\ block = 0 /\ verified = 0
    /\ block' = 1
    /\ UNCHANGED <<workspace, head, baseline, run, replay, mutation, evidence, verified, crashes>>

Attach ==
    /\ block = 1
    /\ block' = 2
    /\ UNCHANGED <<workspace, head, baseline, run, replay, mutation, evidence, verified, crashes>>

Verify ==
    /\ Idle /\ replay = 2 /\ mutation = 2 /\ block # 1 /\ verified = 0
    /\ IF Atomic THEN evidence = head ELSE evidence > 0
    /\ verified' = head
    /\ UNCHANGED <<workspace, head, baseline, run, replay, mutation, evidence, block, crashes>>

Crash ==
    /\ (run # 0 \/ replay = 1 \/ mutation = 1) /\ crashes = 0
    /\ run' = 0 /\ replay' = IF replay = 1 THEN 0 ELSE replay
    /\ crashes' = IF mutation = 1 THEN 2 ELSE 1
    /\ mutation' = IF mutation = 1 THEN 0 ELSE mutation
    /\ UNCHANGED <<workspace, head, baseline, evidence, verified, block>>

Next == Baseline \/ Start \/ Finish \/ Replay \/ Plant \/ Restore \/ Move \/ Block \/ Attach \/ Verify \/ Crash
Spec == Init /\ [][Next]_vars
LiveSpec == Spec /\ WF_vars(Next)
Settled == <> (verified = 2)

\* A verified stamp needs fresh evidence, a restored tree and no active reader or block.
FreshEvidence == verified = 0 \/ (verified = evidence /\ verified = head /\ Idle /\ block # 1 /\ mutation = 2)
\* A killed scratch run leaves no planted workspace input and may start again.
CleanWorkspaceOnCrash == crashes = 2 => workspace = 0
====

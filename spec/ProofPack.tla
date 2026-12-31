---- MODULE ProofPack ----
EXTENDS Naturals
CONSTANT Atomic
VARIABLES workspace, head, baseline, run, replay, mutation, evidence, work, verified, block, crashes
vars == <<workspace, head, baseline, run, replay, mutation, evidence, work, verified, block, crashes>>

Init ==
    /\ workspace = 0 /\ head = 1 /\ baseline = 0
    /\ run = 0 /\ replay = 0 /\ mutation = 0
    /\ evidence = 0 /\ work = 0 /\ verified = 0 /\ block = 0 /\ crashes = 0

Idle == run = 0 /\ replay # 1 /\ mutation # 1

Baseline ==
    /\ baseline = 0
    /\ baseline' = 1
    /\ UNCHANGED <<workspace, head, run, replay, mutation, evidence, work, verified, block, crashes>>

Start ==
    /\ baseline = 1 /\ run = 0 /\ (evidence # head \/ work = 0) /\ mutation # 1
    /\ run' = head
    /\ UNCHANGED <<workspace, head, baseline, replay, mutation, evidence, work, verified, block, crashes>>

\* An L1+ packet can record zero work once per head before a successful retry.
\* 1 denotes executed tests and 2 denotes an explicitly justified empty run.
Finish(w) ==
    /\ run # 0 /\ (w # 0 \/ evidence # run)
    /\ work' = w
    /\ evidence' = run /\ run' = 0
    /\ UNCHANGED <<workspace, head, baseline, replay, mutation, verified, block, crashes>>

Replay ==
    /\ replay < 2 /\ mutation # 1
    /\ replay' = replay + 1
    /\ UNCHANGED <<workspace, head, baseline, run, mutation, evidence, work, verified, block, crashes>>

Scratch == TRUE
Plant ==
    /\ Idle /\ mutation = 0
    /\ mutation' = 1
    /\ workspace' = IF Scratch THEN workspace ELSE 1
    /\ UNCHANGED <<head, baseline, run, replay, evidence, work, verified, block, crashes>>

Restore ==
    /\ mutation = 1
    /\ mutation' = 2 /\ workspace' = 0
    /\ UNCHANGED <<head, baseline, run, replay, evidence, work, verified, block, crashes>>

Move ==
    /\ head = 1
    /\ head' = 2 /\ verified' = 0
    /\ UNCHANGED <<workspace, baseline, run, replay, mutation, evidence, work, block, crashes>>

Block ==
    /\ block = 0 /\ verified = 0
    /\ block' = 1
    /\ UNCHANGED <<workspace, head, baseline, run, replay, mutation, evidence, work, verified, crashes>>

Attach ==
    /\ block = 1
    /\ block' = 2
    /\ UNCHANGED <<workspace, head, baseline, run, replay, mutation, evidence, work, verified, crashes>>

Verify ==
    /\ Idle /\ replay = 2 /\ mutation = 2 /\ block # 1 /\ verified = 0
    /\ IF Atomic THEN evidence = head /\ work > 0 ELSE evidence > 0
    /\ verified' = head
    /\ UNCHANGED <<workspace, head, baseline, run, replay, mutation, evidence, work, block, crashes>>

Crash ==
    /\ (run # 0 \/ replay = 1 \/ mutation = 1) /\ crashes = 0
    /\ run' = 0 /\ replay' = IF replay = 1 THEN 0 ELSE replay
    /\ crashes' = IF mutation = 1 THEN 2 ELSE 1
    /\ mutation' = IF mutation = 1 THEN 0 ELSE mutation
    /\ UNCHANGED <<workspace, head, baseline, evidence, work, verified, block>>

Next == Baseline \/ Start \/ Finish(0) \/ Finish(1) \/ Finish(2) \/ Replay \/ Plant \/ Restore \/ Move \/ Block \/ Attach \/ Verify \/ Crash
Spec == Init /\ [][Next]_vars
LiveSpec == Spec /\ WF_vars(Next)
Settled == <> (verified = 2)

\* A verified stamp needs fresh evidence, work, a restored tree and no active reader or block.
FreshEvidence == verified = 0 \/ (verified = evidence /\ work > 0 /\ verified = head /\ Idle /\ block # 1 /\ mutation = 2)
\* A killed scratch run leaves no planted workspace input and may start again.
CleanWorkspaceOnCrash == crashes = 2 => workspace = 0
====

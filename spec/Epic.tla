---- MODULE Epic ----
EXTENDS Naturals
CONSTANT Atomic
VARIABLES head, proof, gate, intent, sent, effects, stop, lost, task
vars == <<head, proof, gate, intent, sent, effects, stop, lost, task>>
Init ==
    /\ head = 1 /\ proof = 0 /\ gate = 0 /\ intent = 0
    /\ sent = 0 /\ effects = 0 /\ stop = 0 /\ lost = 0 /\ task = 0

Prove ==
    /\ task = 0 /\ proof # head
    /\ proof' = head
    /\ UNCHANGED <<head, gate, intent, sent, effects, stop, lost, task>>

Review ==
    /\ task = 0 /\ gate = 0
    /\ gate' = 1
    /\ UNCHANGED <<head, proof, intent, sent, effects, stop, lost, task>>

Persist ==
    /\ task = 0 /\ gate = 1 /\ proof = head /\ stop = 0 /\ intent = 0
    /\ intent' = head
    /\ UNCHANGED <<head, proof, gate, sent, effects, stop, lost, task>>

Send ==
    /\ task = 0 /\ intent > 0 /\ sent = 0
    /\ IF Atomic THEN intent = head /\ gate = 1 /\ stop = 0 ELSE TRUE
    /\ sent' = IF intent = head /\ gate = 1 /\ stop = 0 THEN head ELSE 3
    /\ effects' = effects + 1
    /\ UNCHANGED <<head, proof, gate, intent, stop, lost, task>>

LostAck ==
    /\ task = 0 /\ sent > 0 /\ lost = 0
    /\ lost' = 1
    /\ UNCHANGED <<head, proof, gate, intent, sent, effects, stop, task>>

Push ==
    /\ task = 0 /\ head = 1
    /\ head' = 2 /\ gate' = 0
    /\ UNCHANGED <<proof, intent, sent, effects, stop, lost, task>>

FullStop ==
    /\ task = 0 /\ stop = 0
    /\ stop' = 1
    /\ UNCHANGED <<head, proof, gate, intent, sent, effects, lost, task>>

Reconcile ==
    /\ task = 0 /\ (sent > 0 \/ stop = 1 \/ (intent > 0 /\ intent # head))
    /\ task' = IF sent > 0 THEN 1 ELSE IF stop = 1 THEN 2 ELSE 0
    /\ intent' = IF sent = 0 THEN 0 ELSE intent
    /\ UNCHANGED <<head, proof, gate, sent, effects, stop, lost>>

Next == Prove \/ Review \/ Persist \/ Send \/ LostAck \/ Push \/ FullStop \/ Reconcile
Spec == Init /\ [][Next]_vars
LiveSpec == Spec /\ WF_vars(Next)
Settled == <> (task # 0)

\* Check authority at submission. A later revocation cannot undo a committed effect.
ReadyBeforeMerge == sent # 3 /\ (task = 1 => sent = intent /\ effects = 1)
NoStaleGrantSubmit == sent = 0 \/ sent = intent
NoDuplicateExternalEffect == effects <= 1
====

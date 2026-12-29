---- MODULE PrWait ----
EXTENDS Naturals
CONSTANT Atomic
VARIABLES checks, bot, pending, saved, sent, crashes
vars == <<checks, bot, pending, saved, sent, crashes>>

Init ==
    /\ checks = 0
    /\ bot = 0
    /\ pending = 0
    /\ saved = 0
    /\ sent = 0
    /\ crashes = 0

Green ==
    /\ checks = 0
    /\ checks' = 1
    /\ UNCHANGED <<bot, pending, saved, sent, crashes>>

Reviewed ==
    /\ bot = 0
    /\ bot' = 1
    /\ UNCHANGED <<checks, pending, saved, sent, crashes>>

Poll ==
    /\ checks = 1 /\ bot = 1 /\ pending = 0 /\ saved = 0
    /\ pending' = 1
    /\ saved' = IF Atomic THEN 0 ELSE 1
    /\ UNCHANGED <<checks, bot, sent, crashes>>

Emit ==
    /\ pending = 1
    /\ sent' = 1
    /\ pending' = 2
    /\ UNCHANGED <<checks, bot, saved, crashes>>

Save ==
    /\ pending = 2
    /\ saved' = 1
    /\ pending' = 0
    /\ UNCHANGED <<checks, bot, sent, crashes>>

Crash ==
    /\ crashes = 0 /\ pending # 0
    /\ pending' = 3
    /\ crashes' = 1
    /\ UNCHANGED <<checks, bot, saved, sent>>

Recover ==
    /\ pending = 3
    /\ pending' = 1
    /\ UNCHANGED <<checks, bot, saved, sent, crashes>>

Next == Recover \/ Green \/ Reviewed \/ Poll \/ Emit \/ Save \/ Crash
Spec == Init /\ [][Next]_vars
LiveSpec == Spec /\ WF_vars(Next)
Settled == <> (saved = 1 /\ pending = 0)

\* A saved ready notification has reached stdout after CI and review.
NoSilentAck == saved = 1 => (sent = 1 /\ bot = 1 /\ checks = 1)
====

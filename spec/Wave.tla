---- MODULE Wave ----
EXTENDS Naturals
CONSTANT Atomic
VARIABLES checked, leases, tickets, solo, spent, pace, tripped, nonce, pending, accepted, crashes, fenced
vars == <<checked, leases, tickets, solo, spent, pace, tripped, nonce, pending, accepted, crashes, fenced>>
Init ==
    /\ checked = 0 /\ leases = 0 /\ tickets = 0 /\ solo = 0 /\ spent = 0 /\ pace = 0
    /\ tripped = 0 /\ nonce = 0 /\ pending = 0 /\ accepted = 0 /\ crashes = 0 /\ fenced = 0

Admit(s) ==
    /\ nonce < 3 /\ pace = 0 /\ tripped = 0 /\ solo = 0 /\ (s = 0 \/ leases = 0)
    /\ leases < 2 /\ IF Atomic THEN spent + leases + fenced < 2 ELSE TRUE
    /\ leases' = leases + 1 /\ tickets' = tickets + 1 /\ solo' = s
    /\ pace' = 1 /\ nonce' = nonce + 1
    /\ UNCHANGED <<checked, spent, tripped, pending, accepted, crashes, fenced>>

Tick ==
    /\ pace = 1 /\ pace' = 0
    /\ UNCHANGED <<checked, leases, tickets, solo, spent, tripped, nonce, pending, accepted, crashes, fenced>>

Close ==
    /\ leases > 0 /\ leases' = leases - 1 /\ tickets' = tickets - 1 /\ solo' = 0
    /\ spent' = spent + 1
    /\ UNCHANGED <<checked, pace, tripped, nonce, pending, accepted, crashes, fenced>>

Trip ==
    /\ leases > 0 /\ tripped = 0 /\ tripped' = 1
    /\ UNCHANGED <<checked, leases, tickets, solo, spent, pace, nonce, pending, accepted, crashes, fenced>>

Start ==
    /\ leases = 1 /\ pending = 0 /\ pending' = nonce
    /\ UNCHANGED <<checked, leases, tickets, solo, spent, pace, tripped, nonce, accepted, crashes, fenced>>

Gate ==
    /\ pending > 0 /\ accepted = 0
    /\ checked' = IF leases = 1 THEN nonce ELSE 0
    /\ accepted' = IF pending = nonce /\ leases = 1 THEN 1 ELSE 2
    /\ UNCHANGED <<leases, tickets, solo, spent, pace, tripped, nonce, pending, crashes, fenced>>

Expire ==
    /\ leases = 1 /\ fenced = 0
    /\ leases' = 0 /\ tickets' = 0 /\ solo' = 0 /\ fenced' = 1
    /\ UNCHANGED <<checked, spent, pace, tripped, nonce, pending, accepted, crashes>>

Reconcile ==
    /\ fenced = 1 /\ fenced' = 0 /\ spent' = spent + 1
    /\ UNCHANGED <<checked, leases, tickets, solo, pace, tripped, nonce, pending, accepted, crashes>>

Crash ==
    /\ leases > 0 /\ crashes = 0 /\ crashes' = 1
    /\ UNCHANGED <<checked, leases, tickets, solo, spent, pace, tripped, nonce, pending, accepted, fenced>>

Next == Admit(0) \/ Admit(1) \/ Tick \/ Close \/ Trip \/ Start \/ Gate \/ Expire \/ Reconcile \/ Crash
Spec == Init /\ [][Next]_vars
LiveSpec == Spec /\ WF_vars(Next)
Settled == <> (leases = 0 /\ fenced = 0 /\ (nonce = 2 \/ tripped = 1))

\* Each admission commits its retrievable ticket with its charge.
BoundedAdmission == leases <= 2 /\ spent + leases + fenced <= 2 /\ leases = tickets
IdempotentRetrieve == tickets + spent + fenced = nonce
CoreSoloMutualExclusion == solo = 1 => leases = 1
\* Once reconciled the decision cannot change, even on later expiry.
LiveNonceAcceptance == accepted = 1 => checked = pending
====

---- MODULE HookTrust ----
CONSTANT Atomic
VARIABLES hooks, state, operation, phase, crashed
vars == <<hooks, state, operation, phase, crashed>>

\* One event with four fixed group indices. The middle slots are the
\* primary and its duplicate. Values stand for definition hashes, with
\* "none" for an empty slot or absent key and "disabled" for enabled=false.
Init ==
    /\ hooks = <<"user", "none", "none", "none">>
    /\ state = hooks
    /\ operation = "install" /\ phase = "plan"
    /\ crashed = FALSE

\* Clear the entire state of each retiring slot while hooks still proves
\* ownership. Clearing only matching hashes strands disabled or modified keys.
Clear(key) == IF Atomic THEN "none" ELSE IF key = "current" THEN "none" ELSE key
Retire ==
    /\ phase = "plan"
    /\ state' = <<state[1], IF operation = "remove" THEN Clear(state[2]) ELSE state[2],
                  IF hooks[3] = "current" THEN Clear(state[3]) ELSE state[3], state[4]>>
    /\ phase' = "retired"
    /\ UNCHANGED <<hooks, operation, crashed>>

Publish ==
    /\ phase = "retired"
    /\ hooks' = <<hooks[1], IF operation = "remove" THEN "none" ELSE "current", "none", hooks[4]>>
    /\ phase' = "published"
    /\ UNCHANGED <<state, operation, crashed>>

\* A fresh list identifies the current command before granting its hash.
Trust ==
    /\ phase = "published" /\ operation # "remove"
    /\ hooks[2] = "current" /\ state[2] # "disabled"
    /\ state' = <<state[1], hooks[2], state[3], state[4]>>
    /\ phase' = "verified"
    /\ UNCHANGED <<hooks, operation, crashed>>

\* A changed primary, an extra jstack group and a later user group arrive.
Drift(key) ==
    /\ phase = "verified" /\ operation = "install"
    /\ hooks' = <<hooks[1], "old", "current", "later">>
    /\ state' = <<state[1], state[2], key, "later">>
    /\ operation' = "reconcile" /\ phase' = "plan"
    /\ UNCHANGED crashed

Remove(key) ==
    /\ phase = "verified" /\ operation = "reconcile"
    /\ state' = <<state[1], key, state[3], state[4]>>
    /\ operation' = "remove" /\ phase' = "plan"
    /\ UNCHANGED <<hooks, crashed>>

\* A retry reads both durable stores again, including a crash in the gap
\* after batchWrite and before the atomic hooks.json rename.
Crash ==
    /\ ~crashed /\ phase \in {"retired", "published"}
    /\ phase' = "plan" /\ crashed' = TRUE
    /\ UNCHANGED <<hooks, state, operation>>

Reuse ==
    /\ phase = "published" /\ operation = "remove"
    /\ hooks' = <<hooks[1], "new", "new", hooks[4]>>
    /\ phase' = "done"
    /\ UNCHANGED <<state, operation, crashed>>

Next == Retire \/ Publish \/ Trust \/ Crash \/ Reuse
        \/ (\E key \in {"none", "current", "old", "disabled"} : Drift(key) \/ Remove(key))
Spec == Init /\ [][Next]_vars
LiveSpec == Spec /\ WF_vars(Next)
Settled == <> (phase = "done")

SlotIsolation ==
    /\ hooks[1] = "user" /\ state[1] = "user"
    /\ (operation # "install" => hooks[4] = "later" /\ state[4] = "later")
    /\ (hooks[2] \in {"none", "new"} => state[2] = "none")
    /\ (hooks[3] \in {"none", "new"} => state[3] = "none")
    /\ (phase = "verified" => hooks[2] = "current" /\ state[2] = hooks[2] /\ hooks[3] = "none")
====

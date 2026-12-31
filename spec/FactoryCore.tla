---- MODULE FactoryCore ----
EXTENDS Naturals, FiniteSets
CONSTANT Atomic

\* One finite intake in repository order. Four ordinary candidates exercise
\* overflow, then a core_solo item and a Tier2 request for human approval.
Items == 1..6
MaxBatch == 3
CoreSolo == {5}
Tier(i) == IF i = 6 THEN 2 ELSE IF i = 3 THEN 1 ELSE 0
Bad == 2
Families == 1..4
Phases == {"Signal", "Formalized", "Claimed", "Building", "BlindedReview",
           "Queued", "Verifying", "Landed", "Cutover", "Verified", "Ejected", "Stopped"}
Published == {"Landed", "Cutover", "Verified"}
Preimage == 0

VARIABLES work, intake, claims, pending, ActiveBatches, epoch, canary, deployed
vars == <<work, intake, claims, pending, ActiveBatches, epoch, canary, deployed>>

Init ==
    /\ work = [i \in Items |-> [phase |-> "Signal", builderFamilies |-> {},
                reviewerFamilies |-> {}, headSha |-> 1, verifiedSha |-> 0,
                executedTests |-> 0, lease |-> 0, ticket |-> 0, depth |-> 0]]
    /\ intake = 1 /\ claims = {}
    /\ pending = {} /\ ActiveBatches = {} /\ epoch = 1
    /\ canary = "pending" /\ deployed = Preimage

\* Serialize intake to focus interleavings on the repository lease.
Formalize(i) ==
    /\ work[i].phase = "Signal"
    /\ work' = [work EXCEPT ![i].phase = "Formalized"]
    /\ UNCHANGED <<intake, claims>>

Claim(i, owner) ==
    /\ work[i].phase = "Formalized" \/ claims # {}
    /\ owner \notin claims
    /\ owner = "human" \/ "human" \notin claims
    /\ claims' = (claims \ {"agent"}) \cup {owner}
    /\ work' = [work EXCEPT ![i].phase = IF @ = "Formalized" THEN "Claimed" ELSE @]
    /\ UNCHANGED intake

Build(i) ==
    /\ work[i].phase = "Claimed"
    /\ work' = [work EXCEPT ![i].phase = "Building",
                           ![i].builderFamilies = {1 + ((i - 1) % 4)}]
    /\ UNCHANGED <<intake, claims>>

Review(i, reviewers) ==
    /\ work[i].phase = "Building"
    /\ work[i].builderFamilies \intersect reviewers = {}
    /\ work' = [work EXCEPT ![i].phase = "BlindedReview", ![i].reviewerFamilies = reviewers]
    /\ UNCHANGED <<intake, claims>>

Enqueue(i) ==
    /\ work[i].phase = "BlindedReview"
    /\ work' = [work EXCEPT ![i].phase = "Queued"]
    /\ intake' = intake + 1 /\ claims' = {}

Prepare(i) ==
    /\ (Formalize(i) \/ Claim(i, "human") \/ Claim(i, "agent") \/ Build(i)
        \/ Review(i, Families) \/ Review(i, Families \ work[i].builderFamilies) \/ Enqueue(i))
    /\ UNCHANGED <<pending, ActiveBatches, epoch, canary, deployed>>

\* Try every prefix of the fresh queue. Drain pending halves first so a
\* retry cannot recombine an already failing batch.
Queued == {i \in Items : work[i].phase = "Queued"}
Admit(b) ==
    /\ IF Atomic THEN ActiveBatches = {} ELSE TRUE
    /\ Cardinality(b) <= MaxBatch
    /\ b \intersect CoreSolo = {} \/ Cardinality(b) = 1
    /\ \A i \in b : Tier(i) < 2
    /\ ActiveBatches' = ActiveBatches \cup {b}
    /\ pending' = pending \ {b}
    /\ work' = [i \in Items |-> IF i \in b THEN
                   [work[i] EXCEPT !.phase = "Verifying", !.lease = epoch] ELSE work[i]]
    /\ UNCHANGED epoch

Stop(i) ==
    /\ Tier(i) = 2 /\ Queued = {i}
    /\ work' = [work EXCEPT ![i].phase = "Stopped"]
    /\ UNCHANGED <<pending, ActiveBatches, epoch>>

\* Expiry preserves the prior test ticket. Reacquisition stamps a new lease,
\* so matching SHAs alone cannot authorize a late result from the old writer.
Current(i) == work[i].ticket = epoch /\ work[i].verifiedSha = work[i].headSha /\ work[i].executedTests > 0
Test(b, count) ==
    /\ \E i \in b : ~Current(i)
    /\ count > 0 \/ (\A i \in b : work[i].verifiedSha = 0)
    /\ work' = [i \in Items |-> IF i \in b THEN [work[i] EXCEPT
                   !.ticket = epoch, !.verifiedSha = work[i].headSha, !.executedTests = count]
               ELSE work[i]]
    /\ UNCHANGED <<pending, ActiveBatches, epoch>>

Push(b) ==
    /\ 1 \in b /\ work[1].headSha = 1 /\ Current(1)
    /\ work' = [work EXCEPT ![1].headSha = 2]
    /\ UNCHANGED <<pending, ActiveBatches, epoch>>

Release(b, phase) ==
    /\ ActiveBatches' = ActiveBatches \ {b}
    /\ work' = [i \in Items |-> IF i \in b THEN [work[i] EXCEPT !.phase = phase] ELSE work[i]]

Expire(b) ==
    /\ epoch = 1 /\ epoch' = 2
    /\ Release(b, "Queued") /\ pending' = pending \cup {b}

\* Test the two halves independently. Only a red singleton is discarded.
Left(b) == {i \in b : Cardinality({j \in b : j <= i}) <= Cardinality(b) \div 2}
Bisect(b) ==
    /\ Bad \in b /\ Cardinality(b) > 1
    /\ pending' = pending \cup {Left(b), b \ Left(b)}
    /\ ActiveBatches' = ActiveBatches \ {b}
    /\ work' = [i \in Items |-> IF i \in b THEN [work[i] EXCEPT
                   !.phase = "Queued", !.depth = @ + 1, !.ticket = 0, !.verifiedSha = 0, !.executedTests = 0]
               ELSE work[i]]

Finish(b) ==
    /\ \A i \in b : Current(i)
    /\ (Bisect(b)
        \/ (b = {Bad} /\ Release(b, "Ejected") /\ UNCHANGED pending)
        \/ (Bad \notin b /\ Release(b, "Landed") /\ UNCHANGED pending))
    /\ UNCHANGED epoch

Lander ==
    /\ ((pending = {} /\ \E last \in Queued : Admit({i \in Queued : i <= last}))
        \/ (\E b \in pending : Admit(b))
        \/ (\E b \in ActiveBatches : Test(b, 0) \/ Test(b, 1) \/ Push(b) \/ Expire(b) \/ Finish(b))
        \/ (\E i \in Queued : Stop(i)))
    /\ UNCHANGED <<intake, claims, canary, deployed>>

Cutover(i) ==
    /\ work[i].phase = "Landed"
    /\ work' = [work EXCEPT ![i].phase = "Cutover"]
    /\ deployed' = IF Tier(i) = 1 THEN work[i].headSha ELSE deployed
    /\ UNCHANGED canary

PostCanary(i, healthy) ==
    /\ work[i].phase = "Cutover" /\ (healthy \/ Tier(i) = 1)
    /\ work' = [work EXCEPT ![i].phase = IF healthy THEN "Verified" ELSE "Ejected"]
    /\ canary' = IF Tier(i) = 1 THEN (IF healthy THEN "healthy" ELSE "failed") ELSE canary
    /\ deployed' = IF healthy THEN deployed ELSE Preimage

\* Roll out in intake order once all verification batches have drained.
Rollout ==
    /\ Queued = {} /\ ActiveBatches = {}
    /\ \E i \in Items :
        /\ \A j \in 1..(i - 1) : work[j].phase \in {"Verified", "Ejected", "Stopped"}
        /\ Cutover(i) \/ PostCanary(i, TRUE) \/ PostCanary(i, FALSE)
    /\ UNCHANGED <<intake, claims, pending, ActiveBatches, epoch>>

Next == IF intake \in Items THEN Prepare(intake) ELSE Lander \/ Rollout
Spec == Init /\ [][Next]_vars
LiveSpec == Spec /\ WF_vars(Next)

WorkItem(w) ==
    /\ w.phase \in Phases /\ w.builderFamilies \subseteq Families /\ w.reviewerFamilies \subseteq Families
    /\ w.headSha \in 1..2 /\ w.verifiedSha \in 0..2 /\ w.executedTests \in 0..1
    /\ w.ticket \in 0..2 /\ w.lease \in 0..2
TypeOK ==
    /\ DOMAIN work = Items /\ \A i \in Items : WorkItem(work[i])
    /\ claims \subseteq {"human", "agent"} /\ epoch \in 1..2
    /\ canary \in {"pending", "healthy", "failed"}
SingleWriter == Cardinality(ActiveBatches) <= 1
BatchIsolation ==
    /\ UNION ActiveBatches = {i \in Items : work[i].phase = "Verifying"}
    /\ \A b \in ActiveBatches :
        /\ Cardinality(b) \in 1..MaxBatch
        /\ (b \intersect CoreSolo # {} => Cardinality(b) = 1)
        /\ \A i \in b : work[i].lease = epoch
NoSelfReview == \A i \in Items :
    work[i].phase \notin {"Signal", "Formalized", "Claimed", "Building"} =>
        /\ work[i].builderFamilies # {} /\ work[i].reviewerFamilies # {}
        /\ work[i].builderFamilies \intersect work[i].reviewerFamilies = {}
ExactEvidence == \A i \in Items : work[i].phase \in Published =>
    /\ work[i].verifiedSha = work[i].headSha /\ work[i].executedTests > 0
    /\ work[i].ticket = work[i].lease /\ work[i].lease > 0
ExclusiveClaim ==
    /\ Cardinality(claims) <= 1
    /\ ("agent" \in claims => ENABLED Claim(intake, "human"))
BlastRadius == \A i \in Items :
    /\ (Tier(i) = 2 => work[i].phase \notin Published)
    /\ (Tier(i) = 1 =>
        /\ (work[i].phase = "Cutover" => deployed = work[i].headSha)
        /\ (work[i].phase = "Verified" => canary = "healthy" /\ deployed = work[i].headSha)
        /\ (canary = "failed" => work[i].phase = "Ejected" /\ deployed = Preimage))
\* ceil(log2(n)) for n = 1, 2, 3. At each depth a branch can contain at
\* most ceil(MaxBatch / 2^depth) items, including across lease expiry.
BisectDepth ==
    /\ \A i \in Items : work[i].depth \in 0..2
    /\ \A b \in pending \cup ActiveBatches : \A i \in b :
        (Cardinality(b) - 1) * (2 ^ work[i].depth) < MaxBatch

\* Stronger than queue drainage: each clean peer succeeds, except for a
\* Tier1 rollback, and the failing item is isolated even on a mixed run.
Settled == <> (\A i \in Items :
    IF Tier(i) = 2 THEN work[i].phase = "Stopped"
    ELSE IF i = Bad THEN work[i].phase = "Ejected"
    ELSE work[i].phase = "Verified" \/ (Tier(i) = 1 /\ canary = "failed" /\ work[i].phase = "Ejected"))
====

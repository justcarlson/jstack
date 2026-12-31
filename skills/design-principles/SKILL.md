---
name: design-principles
description: Resolve design tradeoffs about types, state ownership and a service boundary. Simplify public contracts while preserving invariants.
---

# Design from invariants

Write down the observable promise, who owns it and what would break it.
Preserve the whole request. If two requirements conflict, show the failing
case and resolve the tradeoff explicitly. Never silently weaken the target.

## Subtract first

Trace a real call through every writer and reader. Try deleting the cause,
a duplicate path or an unnecessary choice. Prefer a maintained standard or
typed SDK when it owns the contract. Migrate callers together and delete the
old path. Keep a compatibility boundary only for a named external consumer.

## Make invalid states impossible

Decode unknown inputs once at the boundary. Use types for units and identity,
a tagged state for each legal phase and exhaustive transitions with one owner.
For a retry after a lost acknowledgement, specify which durable fact proves
the write already happened. Check concurrent writers, expiry and recovery.
Model dangerous interleavings before changing the protocol.

Compare alternatives on the same workload and failure cases. Choose the
smallest design that keeps every invariant. Test the public outcome at the
earliest layer capable of catching a real violation.

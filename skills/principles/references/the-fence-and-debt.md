# The fence and debt

Apply when: an invalid choice recurs or a rule needs an exception.

Check: remove the choice by design. Then prefer compiler and schema checks,
lint or hooks at the actual boundary, then observable behavior tests. Keep
minimal prose for judgment and uncovered clients. For each necessary escape,
track file, rule, owner, concrete reason and UTC sunset in `debt.md`. Run
`jstack gate debt` and remove the exception before the deadline.

Counter-signal: another warning nobody acts on, a blanket suppression, or a
hook that cannot see the deciding input. Move enforcement to its owner.

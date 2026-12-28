---
'@tanstack/oracles': patch
---

Count only a copy's tests, not the loading of its modules, toward its mutant's 10 s limit. With many contexts, copies were cut as `out of time` before their first test ran. A stored copy now spends the same time as it did when it ran.

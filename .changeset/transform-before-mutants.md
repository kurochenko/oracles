---
'@tanstack/oracles': patch
---

Transform an oracle file's modules in each context before the context judges a mutant with them. With many contexts, mutants were reported as `timeout` (`out of time`) before their first test ran.

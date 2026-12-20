---
"@remnic/core": patch
---

Stability: stable

Read verbatim artifacts in bounded batches and validate only their candidate source files instead of loading every memory. Skip ambiguous or inactive sources. With core deadlines enabled, allow at most five seconds for artifacts so the rest of recall can still complete.

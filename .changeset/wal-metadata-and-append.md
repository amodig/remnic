---
"@remnic/core": patch
---

Read SQLite session backlog counts without scanning saved session bodies. Retry contended session saves without blocking the event loop or rewriting the base when only new turns were added.

Stability: stable

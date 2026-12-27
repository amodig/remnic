---
"@remnic/core": patch
---

Stability: stable

During managed stop preparation, finish the active backlog extraction chunk and any split turn it started. Leave queued work and remaining turns in durable claims for resume or restart.

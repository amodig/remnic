---
"@remnic/core": patch
"@remnic/server": patch
---

Stability: stable

Keep background consolidation and backlog extraction from running together. Re-read only the edited records when local metadata changes during a corpus scan, and report heap usage and scan counts in the daemon log.

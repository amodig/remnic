---
"@remnic/core": patch
---

Avoid repeating collection-wide QMD updates for every 50 queued file notifications. Failed passes and writes arriving during a pass still retry. Path-targeted backends retain their batch limit.

Stability: stable

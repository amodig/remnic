---
"@remnic/core": patch
---

Stability: stable

After a minute without a fresh QMD or drain-claim result, `/health` waits for a shared probe instead of reporting an outdated backlog. Frequent polls still refresh in the background after 30 seconds.

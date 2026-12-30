---
"@remnic/core": patch
"@remnic/cli": patch
---

Reduce SQLite work between QMD embedding slices, skip incomplete vector payload reads and let clean bounded cleanup run without reserving the writer. Upgrade the patched QMD 2.9.0 build alongside Remnic; no reindex is needed. Both QMD status commands report `slice-io`.

Stability: stable

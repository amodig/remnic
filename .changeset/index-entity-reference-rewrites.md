---
"@remnic/core": patch
---

Use a partial SQLite index for projected entity references so canonical ID migration does not scan every memory once per mapping. Existing projections gain the index on their next schema initialization.

Stability: stable

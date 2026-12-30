---
"@remnic/core": patch
---

Reserve background QMD embedding slices for ordinary backlog and projection migrations even when fresh writes keep arriving. Fresh-only requests yield between slices without embedding older work. Upgrade the patched QMD build alongside Remnic; no reindex is needed.

Stability: stable

---
"@remnic/core": patch
"@remnic/cli": patch
---

Speed up scoped QMD keyword search and result metadata lookup on large indexes without changing the result limit or requiring a reindex. Run `remnic qmd upgrade` to update an earlier npm-managed 2.9.0 build. `remnic qmd status` reports `lexical-join=true` when both fixes are installed.

Stability: stable

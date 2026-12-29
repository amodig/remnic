---
"@remnic/core": patch
"@remnic/cli": patch
---

Keep QMD updates from repeatedly timing out on stale vectors. The paired QMD 2.9.0 patch uses indexed hash lookups, removes stale vectors in resumable batches and collects unused content once per update. Check `bounded-cleanup=true` in `remnic qmd status`.

Stability: stable

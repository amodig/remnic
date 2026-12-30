---
"@remnic/plugin-pi": patch
---

Stability: stable

Pi and OMP now bound the checkpoint carried between compactions, trimming older context first so repeated compactions fit the daemon's default request limit. Checkpoint errors no longer suggest changing the unrelated observe size setting.

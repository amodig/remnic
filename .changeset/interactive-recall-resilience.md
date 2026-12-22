---
"@remnic/core": patch
"@remnic/cli": patch
---

Stability: stable

Keep interactive full-text recall current after single-memory writes, preserve selective inferred tags during broad searches, and report incomplete local searches instead of caching false misses. Skip archived questions when embedding with patched QMD 2.9.0, and let pending embeddings progress when a priority update times out.

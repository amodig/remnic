---
"@remnic/core": patch
---

Stability: stable

Reduce memory used by cached fallback embeddings when every component fits exactly in a 32-bit float. Keep full precision for all other vectors and preserve the existing JSON index format.

Reuse validated embedding shards across writes and prevent overlapping searches from forcing a full index reload after publication.

---
"@remnic/core": patch
---

Stage asynchronous temporal and tag index updates on a worker thread. Recall can use the previous committed pair during staging, without waiting for the full index rewrite. A failed second rename restores the previous temporal index.

Stability: stable

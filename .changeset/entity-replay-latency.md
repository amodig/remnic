---
"@remnic/core": patch
"@remnic/server": patch
---

Stability: stable

Warm the default entity mention index in the background after daemon startup. Check memory file identities in the scan worker and reuse unchanged supporting snippets during incremental refreshes. Ambiguous duplicate snippets still require source reads to preserve their origins.

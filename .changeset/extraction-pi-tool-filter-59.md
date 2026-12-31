---
"@remnic/core": minor
"@remnic/cli": patch
---

Set `extractionPiToolFilterEnabled` (default `false`) to exclude structured Pi tool results and tool-only calls from automatic fact extraction. Mixed messages keep their prose. The filter requires a durable transcript and matching structured content. Use `remnic extraction replay-skipped --date YYYY-MM-DD --dry-run` to check recovery of the original turns before replaying them.

Stability: alpha

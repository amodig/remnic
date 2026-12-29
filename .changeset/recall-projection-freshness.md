---
"@remnic/core": patch
---

Stability: stable

Keep verification from invalidating local recall, replay writes that arrive during projection rebuilds, and let scheduled maintenance repair missed corpus versions before the normal rebuild interval. Interactive recall still rejects stale projections.

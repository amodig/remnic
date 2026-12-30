---
"@remnic/core": patch
---

Stop counting clean session copies as live buffered work once drain reconciliation verifies that the durable claim owns them.

Stability: stable

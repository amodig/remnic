---
"@remnic/core": patch
---

Scope opt-in recall holdout assignments to the authenticated caller and resolved namespace. A session's first reported outcome now counts only once, even after another recall or a restart. Unscoped assignments from older versions cannot be claimed by a new caller.

Stability: stable

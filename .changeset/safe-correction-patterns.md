---
"@remnic/core": major
---

Use a forward scan for Markdown links during aggressive deduplication. Opt-in wearable regex corrections now run on RE2JS, not JavaScript's backtracking engine. Literal corrections are unchanged. Rewrite lookarounds and backreferences in saved rules before upgrading. `CompiledCorrectionRule.pattern` is now `RegExp | RE2JS`; use `applyCorrections` to run compiled rules.

Stability: alpha

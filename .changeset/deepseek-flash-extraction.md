---
"@remnic/core": patch
---

Use JSON object mode for `deepseek-flash` extraction on the official DeepSeek HTTPS API. Separate extraction rules from conversation text, allow up to 16,384 output tokens within context and output limits, and reject malformed, truncated, or reasoning-only replies rather than accepting partial memories.

Stability: stable

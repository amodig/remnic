---
"@remnic/core": patch
---

The primary operator can read `GET /engram/v1/admin/llm-usage` for aggregate chat-completion usage by UTC day, route, operation, provider and requested model. Counters cover the local OpenAI-compatible client (including remote endpoints), not embeddings or separate gateway clients. They retain up to seven active days in memory and reset on restart. Unknown endpoints and models use opaque process-local labels.

Calls count executed requests, not queue admissions. Attempts include retries; a successful chat is not necessarily a successful extraction. Missing usage stays unknown. The USD range estimates only priced DeepSeek attempts with reported cache data, not a provider invoice.

Stability: stable

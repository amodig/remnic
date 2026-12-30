---
"@remnic/plugin-pi": patch
---

Stability: stable

Pi and OMP no longer show a warning when a raw message exceeds 32 KiB. The rendered text is still included, and delivery problems still warn. Set `NODE_DEBUG=remnic` to log omissions.

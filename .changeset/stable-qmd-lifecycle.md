---
"@remnic/core": patch
"@remnic/cli": patch
---

Stability: stable

Keep lifecycle scores, status and QMD filters out of memory embedding inputs in the patched QMD 2.9.0 build. Filters still refresh from the original file. Existing full-file vectors may need one replacement when their files are next read.

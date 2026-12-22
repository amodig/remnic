---
"@remnic/cli": patch
"@remnic/core": patch
---

QMD patched-build upgrade command gains `--dry-run` and failure rollback (Joshua #15514).

`engram qmd upgrade` / `remnic qmd upgrade` (`patch` is a kept alias) now
accept `--dry-run`, which probes the install and prints the full plan —
pinned commit, patch set, `npm pack`, `npm install -g`, marker
verification — without mutating anything. A failed patch application
reverts the already-applied patches in the scratch checkout (`git apply
-R`). If post-install verification fails, rollback uses a snapshot of the
previous patched package or the previous registry version for a stock
install. The `rollback` receipt reports whether the prior version and patch
markers were restored. Doctor's
`qmd_patched_build` remediation points at the upgrade command.

Stability: stable

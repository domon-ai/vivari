---
"@vivari/core": patch
---

Withdraw same-origin preview routes when a Vivari instance is destroyed, so
known stale URLs return 503 instead of waiting for a dead relay or reaching a
different kernel. Keep a replacement instance's routes separate from the old boot.

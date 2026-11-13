---
"@vivari/core": patch
---

Expose import.meta.main in Node processes as well as Bun, using the loader's
existing entry-module identity. Node CLIs guarded by this property now start
instead of silently exiting without running their entry function.

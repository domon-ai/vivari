---
"@vivari/core": patch
---

Provide restricted guest-backed internal module resolution for packages using
node-addon-require-builtin. Native ESM jobs and unsupported internal IDs remain
explicitly unavailable; native addons and full Node HMR are not enabled.

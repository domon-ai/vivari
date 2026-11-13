---
"@vivari/core": patch
---

Preserve Node-visible Host headers when browser-native Request constructors
would otherwise strip them. Real browser network restrictions remain unchanged.

Preserve guest server Set-Cookie response metadata, including clone and JSON
helpers, when browser-native Response constructors would otherwise strip it.

Keep automatically generated body Content-Type headers, including multipart
boundaries, when the guest Node Request compatibility wrapper preserves Host.

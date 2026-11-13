---
"@vivari/core": patch
---

Restore persisted file and directory permissions on browser reopen, including
owner-only credential files, instead of reverting them to default creation modes.

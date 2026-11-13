---
"@vivari/core": patch
---

Honor caller-owned numeric descriptors in Node UTF-8 read/write fast paths,
including current offsets and ownership. Atomic JSON writers using FileHandle
must write to the already-open temp file instead of reopening the fd as a path.

Read zero-stat-size UTF-8 descriptors through EOF, including pipes, without
reopening or closing caller-owned descriptors or losing partially read bytes.

---
"@vivari/core": minor
---

Add read-only content-addressed HTTP filesystem mounts. Metadata stays local;
content reads verify SHA-256, share browser persistent cache, and park only the
calling virtual process. Immutable version roots coexist with writable projects
and cannot be changed through guest aliases, descriptors or SDK batch writes.
Optional bounded packs share acquisitions across small files, validate both
object and slice integrity, and use an 8 MiB RAM LRU plus persistent cache.

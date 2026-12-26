---
"@korajs/store": patch
---

A device applies a large download in time that grows with its size, not with its square. Each record written looked through every earlier record of the download that had no operation number of its own, because that lookup had no index.

---
'@korajs/store': patch
---

When S3 refuses a read with `403`, the error now names the object and says which permission may be missing. Without `s3:ListBucket`, S3 answers `403` instead of `404` for an object that does not exist.

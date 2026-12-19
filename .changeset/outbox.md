---
"@korajs/store": minor
"korajs": minor
---

Add an outbox for delivering records to systems outside Kora (a tax authority, a payment provider, a mailer) at least once, with the answer kept. Declare an outbox collection with `outboxFields`, write an entry in the same mutation as the record it is about, and run one `createOutboxSender` where the data's authority lives (a server, or a device with no server). Entries go `queued → sending → accepted | rejected`, failed attempts retry with backoff, a claim is recorded as a lease, an entry that may already have been sent is checked with `status` before it is sent again, and `oldestUnsentAt()` gives the age to alarm on.

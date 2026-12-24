# Outbox: delivering records to other systems

Some records must reach a system outside Kora: an invoice to a tax authority, a payment to a provider, a message to a mailer. Kora's own sync never loses a write. The outbox gives the same promise for these deliveries: each entry is delivered **at least once**, and the other system's answer is kept.

## Declare an outbox collection

```ts
import { defineSchema, outboxFields, outboxIndexes, t } from 'korajs'

export default defineSchema({
  version: 1,
  collections: {
    invoices: { fields: { number: t.string(), total: t.number() } },
    invoice_outbox: {
      fields: { ...outboxFields, payloadJson: t.string() },
      indexes: [...outboxIndexes],
    },
  },
})
```

`outboxFields` gives each entry:
- `key`, a stable idempotency key;
- `subjectId`, the record it is about;
- `state`;
- attempts and backoff;
- a lease;
- the answer (`responseJson`) or the reason it failed (`lastError`).

## Write the entry with its record

Write both in one mutation. They're then saved together or not at all, offline too:

<!-- docs-check: skip uses the app and collections defined above -->
```ts
await app.mutation('issue-invoice', async (tx) => {
  const invoice = await tx.invoices.insert({ number: 'INV-1', total: 2400 })
  await tx.invoice_outbox.insert({
    key: `invoice:${invoice.id}`,
    subjectId: invoice.id,
    payloadJson: JSON.stringify({ total: 2400 }),
  })
})
```

The entry is an ordinary synced record. It survives restarts, being offline and moving the data to another server.

## Run one sender

<!-- docs-check: skip partial example; app and authority are application code -->
```ts
import { createOutboxSender, outboxCollectionFrom } from 'korajs'

const sender = createOutboxSender({
  entries: outboxCollectionFrom(app.invoice_outbox),
  holder: 'hub-1',
  send: async (entry, signal) => {
    // Payload fields come back as `unknown`; pass `signal` so a timed-out call is cancelled.
    const response = await authority.submit(entry.key, JSON.parse(String(entry.payloadJson)), { signal })
    if (response.ok) return { outcome: 'accepted', response: response.body }
    if (response.permanent) return { outcome: 'rejected', reason: response.reason }
    return { outcome: 'retry', error: response.reason }
  },
  // Optional: ask what became of an entry that may already have been sent.
  status: async (entry, signal) => authority.lookup(entry.key, { signal }),
})
sender.start(10_000)
```

Each entry moves through these states:

```
queued → sending → accepted (answer kept) | rejected (reason kept)
   ↑________|  a failed or thrown attempt goes back to queued and is retried with backoff
```

**Run exactly one sender per outbox,** on the authority that owns the data:
- the sync server;
- or, for an app with no server, the device itself.

Delivery is **at least once**. Every claim is recorded on the entry as a lease, which guards against:
- a restarted sender taking over an entry the old process may still be sending (each instance gets its own holder name);
- a slow call being settled over another sender's work. `send` and `status` get an `AbortSignal`, aborted after `callTimeoutMs` (half the lease by default), and the next attempt waits at least that long, so a request still in flight lands before `status` is asked.

The lease is not a lock. Two senders running at once can both send, because it is a read then a write and replicas merge it last-writer-wins. So:
- pass `key` to the other system, so it can refuse a duplicate;
- give `status`, so an entry that may already have arrived is asked about before it is sent again. That covers an entry left `sending` by a crash, and an entry whose earlier attempt failed or timed out.

**Only the sender writes the delivery fields:** `state`, `attempts`, `nextAttemptAt`, the lease, `responseJson`, `lastError`, `sentAt` and `settledAt`. The app writes `key`, `subjectId` and its payload once, when it makes the entry. Settling is final everywhere: `settledAt` merges by maximum, and an entry with it set is never sent again, whatever `state` reads after a merge.

If two senders ever settle the same entry, `state` and `lastError` may come from different senders. Trust `settledAt` (set means final) and `responseJson` (set means accepted).

**Order.** Entries are tried oldest first by `createdAt`, the writer's clock. An entry in backoff doesn't hold back the rest unless you pass `strictOrder: true`.

## Alarm on age

`await sender.oldestUnsentAt()` returns when the oldest entry not yet settled was made. Use it for deadlines, such as an authority that wants invoices within 24 hours.

## What Kora doesn't do

Kora knows nothing about any external system. `send` and `status` are yours, and so are the payload, the credentials and the meaning of "rejected".

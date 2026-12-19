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

```ts
import { createOutboxSender, outboxCollectionFrom } from 'korajs'

const sender = createOutboxSender({
  entries: outboxCollectionFrom(app.invoice_outbox),
  holder: 'hub-1',
  send: async (entry) => {
    const response = await authority.submit(entry.key, JSON.parse(String(entry.payloadJson)))
    if (response.ok) return { outcome: 'accepted', response: response.body }
    if (response.permanent) return { outcome: 'rejected', reason: response.reason }
    return { outcome: 'retry', error: response.reason }
  },
  // Optional: ask what became of an entry that may already have been sent.
  status: async (entry) => authority.lookup(entry.key),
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

Every claim is recorded on the entry as a lease, as a guard:
- an entry another sender holds is left alone until its lease runs out;
- an entry left in `sending` (the process stopped mid-send) is passed to `status` before it is sent again.

Every attempt carries the same `key`. Pass it to the other system, so it can refuse a duplicate.

## Alarm on age

`await sender.oldestUnsentAt()` returns when the oldest entry not yet settled was made. Use it for deadlines, such as an authority that wants invoices within 24 hours.

## What Kora doesn't do

Kora knows nothing about any external system. `send` and `status` are yours, and so are the payload, the credentials and the meaning of "rejected".

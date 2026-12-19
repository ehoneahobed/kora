import { defineSchema, t } from '@korajs/core'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { BetterSqlite3Adapter } from '../adapters/better-sqlite3-adapter'
import { Store } from '../store/store'
import { createOutboxSender, outboxCollectionFrom, outboxFields, outboxIndexes } from './outbox'

const schema = defineSchema({
	version: 1,
	collections: {
		invoices: { fields: { number: t.string(), total: t.number() } },
		invoice_outbox: {
			fields: { ...outboxFields, payloadJson: t.string() },
			indexes: [...outboxIndexes],
		},
	},
})

describe('an outbox on a real store', () => {
	let store: Store

	beforeEach(async () => {
		store = new Store({
			schema,
			adapter: new BetterSqlite3Adapter(':memory:'),
			nodeId: 'outbox-node',
		})
		await store.open()
	})

	afterEach(async () => {
		await store.close()
	})

	test('an entry written with its record is delivered once and its answer kept', async () => {
		const tx = store.createTransaction()
		const invoice = await tx.collection('invoices').insert({ number: 'INV-1', total: 2400 })
		await tx.collection('invoice_outbox').insert({
			key: `invoice:${invoice.id}`,
			subjectId: invoice.id,
			payloadJson: '{"total":2400}',
		})
		await tx.commit()

		const delivered: string[] = []
		const sender = createOutboxSender({
			entries: outboxCollectionFrom(store.collection('invoice_outbox')),
			holder: 'hub-1',
			send: async (entry) => {
				delivered.push(entry.key)
				return { outcome: 'accepted', response: { authority: 'GRA-77' } }
			},
		})
		expect(await sender.oldestUnsentAt()).not.toBeNull()
		await sender.runOnce()
		await sender.runOnce()

		expect(delivered).toEqual([`invoice:${invoice.id}`])
		const [row] = (await store
			.collection('invoice_outbox')
			.where({ subjectId: invoice.id })
			.exec()) as Array<Record<string, unknown>>
		expect(row?.state).toBe('accepted')
		expect(row?.responseJson).toBe('{"authority":"GRA-77"}')
		expect(await sender.oldestUnsentAt()).toBeNull()
	})

	test('an entry rolled back with its record never exists', async () => {
		const tx = store.createTransaction()
		await tx.collection('invoices').insert({ number: 'INV-2', total: 1 })
		await tx.collection('invoice_outbox').insert({ key: 'k', subjectId: 's', payloadJson: '{}' })
		await tx.rollback()
		const sender = createOutboxSender({
			entries: outboxCollectionFrom(store.collection('invoice_outbox')),
			holder: 'hub-1',
			send: async () => ({ outcome: 'accepted' }),
		})
		expect((await sender.runOnce()).attempted).toBe(0)
	})
})

import { defineSchema, t } from '@korajs/core'
import { Store } from '@korajs/store'
import { BetterSqlite3Adapter } from '@korajs/store/better-sqlite3'
import { expect, test } from 'vitest'
import { StoreQueueStorage } from './store-queue-storage'
import { StoreRejectedOperationStorage } from './store-rejected-storage'

test('more ids at once than one statement can name', async () => {
	const adapter = new BetterSqlite3Adapter(':memory:')
	const schema = defineSchema({ version: 1, collections: { items: { fields: { n: t.number() } } } })
	const store = new Store({ schema, adapter })
	await store.open()
	try {
		const queue = new StoreQueueStorage(adapter)
		await store.collection('items').insert({ n: 1 })
		const [op] = await store.getAllOperations()
		if (!op) throw new Error('one operation expected')
		await queue.enqueue(op)
		const many = Array.from({ length: 40_000 }, (_, i) => `id-${i}`)
		await queue.dequeue([...many, op.id])
		expect(await queue.count()).toBe(0)
		await new StoreRejectedOperationStorage(adapter).remove(many)
	} finally {
		await store.close()
	}
})

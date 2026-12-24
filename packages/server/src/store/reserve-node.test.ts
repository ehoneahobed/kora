import { type Operation, defineSchema, t } from '@korajs/core'
import { describe, expect, test } from 'vitest'
import { MemoryServerStore } from './memory-server-store'
import type { ServerStore } from './server-store'
import { createSqliteServerStore } from './sqlite-server-store'

/**
 * A node whose operations another device sends back after a history epoch change must stay
 * claimable by its author (Postgres: postgres-node-claims.test.ts).
 */
const schema = defineSchema({
	version: 1,
	collections: { notes: { fields: { title: t.string() } } },
})

function op(nodeId: string, sequenceNumber = 1): Operation {
	return {
		id: `op-${nodeId}-${sequenceNumber}`,
		nodeId,
		type: 'insert',
		collection: 'notes',
		recordId: `rec-${nodeId}-${sequenceNumber}`,
		data: { title: 'x' },
		previousData: null,
		timestamp: { wallTime: 1, logical: 0, nodeId },
		sequenceNumber,
		causalDeps: [],
		schemaVersion: 1,
	}
}

const stores: Array<[string, () => ServerStore]> = [
	['memory', () => new MemoryServerStore()],
	['sqlite', () => createSqliteServerStore({ filename: ':memory:' })],
]

describe.each(stores)('reserveNodeForAuthor (%s)', (_name, create) => {
	test('keeps a new node claimable once it has history, and changes no other', async () => {
		const store = create()
		await store.setSchema(schema)
		await store.reserveNodeForAuthor?.('late')
		await store.applyRemoteOperation(op('late'))
		expect(await store.claimNode?.('late', 'alice')).toBe(true)
		await store.reserveNodeForAuthor?.('late')
		expect(await store.claimNode?.('late', 'mallory')).toBe(false)

		// History from before node claims stays closed (RT-5).
		await store.applyRemoteOperation(op('legacy'))
		await store.reserveNodeForAuthor?.('legacy')
		expect(await store.claimNode?.('legacy', 'mallory')).toBe(false)
		await store.close()
	})

	test('remembers how far the author had sent its operations until it sent the rest', async () => {
		const store = create()
		await store.setSchema(schema)
		await store.applyRemoteOperation(op('late', 1))
		await store.applyRemoteOperation(op('late', 2))
		expect(await store.getAuthorThrough?.('late')).toBeNull()
		// Nothing is remembered of a node nobody sent anything back for.
		await store.advanceAuthorThrough?.('late', 1)
		expect(await store.getAuthorThrough?.('late')).toBeNull()

		expect(await store.reserveNodeForAuthor?.('late')).toBe(2)
		await store.applyRemoteOperation(op('late', 7))
		expect(await store.reserveNodeForAuthor?.('late')).toBe(2)
		expect(await store.getAuthorThrough?.('late')).toBe(2)
		await store.advanceAuthorThrough?.('late', 5)
		await store.advanceAuthorThrough?.('late', 4)
		expect(await store.getAuthorThrough?.('late')).toBe(5)
		await store.advanceAuthorThrough?.('late', 7)
		expect(await store.getAuthorThrough?.('late')).toBeNull()
		await store.close()
	})
})

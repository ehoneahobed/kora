import { defineSchema, t } from '@korajs/core'
import { describe, expect, test, vi } from 'vitest'
import type { DeliveredOperation, MaterializedRecord } from '../store/server-store'
import { RescopeParents, type RescopeParentsOptions, parentsFirst } from './rescope-parents'

const names = (from: string, field: string, to: string) =>
	({ from, field, to, type: 'many-to-one', onDelete: 'no-action' }) as const

const schema = defineSchema({
	version: 1,
	relations: {
		a: names('comments', 'documentId', 'documents'),
		b: names('comments', 'replyTo', 'comments'),
		c: names('documents', 'folderId', 'folders'),
		d: names('folders', 'mainDocumentId', 'documents'),
	},
	collections: {
		comments: { fields: { documentId: t.string(), replyTo: t.string().optional() } },
		documents: { fields: { folderId: t.string().optional() } },
		folders: { fields: { mainDocumentId: t.string().optional() } },
	},
})

type Rows = Record<string, Record<string, unknown>>
const row = (id: string, data: Record<string, unknown> = {}): MaterializedRecord =>
	({ id, ...data }) as MaterializedRecord
const change = (deliverySequence: number, collection: string, recordId: string) =>
	({ deliverySequence, operation: { collection, recordId } }) as DeliveredOperation

function setup(
	records: Record<string, Rows>,
	options: Partial<RescopeParentsOptions> = {},
	log: DeliveredOperation[] = [],
) {
	const readRecords = vi.fn(async (collection: string, ids: string[]) =>
		ids.flatMap((id) => {
			const found = records[collection]?.[id]
			return found ? [row(id, found)] : []
		}),
	)
	const parents = new RescopeParents({
		schema,
		order: ['documents', 'comments'],
		base: 0,
		through: 10,
		heldAtBase: () => false,
		readable: () => true,
		readRecords,
		headSequence: async () => log[log.length - 1]?.deliverySequence ?? 10,
		changesAfter: async (after, limit) =>
			log.filter((entry) => entry.deliverySequence > after).slice(0, limit),
		...options,
	})
	const parentsOf = async (record: MaterializedRecord) =>
		(await parents.lookAhead('comments', [record])).parentsOf(record)
	return { parents, parentsOf, readRecords }
}

describe('parentsFirst', () => {
	test('puts what a record names before it, also through a collection that is not asked for', () => {
		expect(parentsFirst(schema, ['comments', 'documents'])).toEqual(['documents', 'comments'])
		expect(parentsFirst(schema, ['comments', 'folders'])).toEqual(['folders', 'comments'])
	})

	test('ends for collections that name each other', () => {
		expect(parentsFirst(schema, ['folders', 'documents'])).toHaveLength(2)
	})
})

describe('RescopeParents', () => {
	test('a parent the walk passed is there, unless it changed since', async () => {
		const records = { documents: { d1: {}, d2: {} } }
		const { parentsOf } = setup(records, {}, [change(11, 'documents', 'd2')])
		expect(await parentsOf(row('c1', { documentId: 'd1' }))).toEqual({ missing: [], broken: null })
		expect(await parentsOf(row('c2', { documentId: 'd2' }))).toEqual({
			missing: [{ collection: 'documents', recordId: 'd2' }],
			broken: null,
		})
	})

	test('a parent held from before is there, unless it changed after the watermark', async () => {
		const { parentsOf } = setup(
			{ documents: { d1: {}, d2: {} } },
			{ base: 5, heldAtBase: () => true },
			[change(5, 'documents', 'd1'), change(7, 'documents', 'd2')],
		)
		expect((await parentsOf(row('c1', { documentId: 'd1' }))).missing).toEqual([])
		expect((await parentsOf(row('c2', { documentId: 'd2' }))).missing).toHaveLength(1)
	})

	test('with too many changes to look through, no parent is taken for granted', async () => {
		const log = Array.from({ length: 10_200 }, (_, i) => change(11 + i, 'comments', `x${i}`))
		const { parentsOf } = setup({ documents: { d1: {} } }, {}, log)
		expect((await parentsOf(row('c1', { documentId: 'd1' }))).missing).toHaveLength(1)
	})

	test('parents of parents come first, and a circle ends', async () => {
		const { parentsOf } = setup(
			{
				documents: { d1: { folderId: 'f1' } },
				folders: { f1: { mainDocumentId: 'd1' } },
			},
			{ order: ['comments'] },
		)
		expect((await parentsOf(row('c1', { documentId: 'd1' }))).missing).toEqual([
			{ collection: 'folders', recordId: 'f1' },
			{ collection: 'documents', recordId: 'd1' },
		])
	})

	test('a chain of any length, topmost first, and once', async () => {
		const comments: Rows = {}
		for (let i = 0; i < 5_000; i++) comments[`c${i}`] = i > 0 ? { replyTo: `c${i - 1}` } : {}
		const { parents, parentsOf } = setup({ comments })
		const { missing } = await parentsOf(row('last', { replyTo: 'c4999' }))
		expect(missing).toHaveLength(5_000)
		expect(missing[0]?.recordId).toBe('c0')
		for (const name of missing.slice(0, 3_000)) parents.sent(name.collection, name.recordId)
		expect((await parentsOf(row('last', { replyTo: 'c4999' }))).missing).toHaveLength(2_000)
		parents.forget()
		expect((await parentsOf(row('last', { replyTo: 'c4999' }))).missing).toHaveLength(5_000)
	})

	test('says when a parent cannot be sent, and so for all that hangs on it', async () => {
		const records = { comments: { c1: { documentId: 'gone' } } }
		const fresh = setup(records)
		expect((await fresh.parentsOf(row('c2', { replyTo: 'c1' }))).broken).toBe('gone')
		const back = setup(records, { base: 5 })
		expect((await back.parentsOf(row('c2', { replyTo: 'c1' }))).broken).toBe('unsure')
		back.parents.sent('comments', 'c1', 'gone')
		expect((await back.parentsOf(row('c2', { replyTo: 'c1' }))).broken).toBe('gone')
		const secret = setup({ documents: { d1: {} } }, { readable: () => false })
		expect((await secret.parentsOf(row('c3', { documentId: 'd1' }))).broken).toBe('gone')
	})

	test('reads the parents of many records together', async () => {
		const documents: Rows = {}
		const rows: MaterializedRecord[] = []
		for (let i = 0; i < 200; i++) {
			documents[`d${i}`] = {}
			rows.push(row(`c${i}`, { documentId: `d${i}` }))
		}
		const { parents, readRecords } = setup({ documents })
		const { parentsOf } = await parents.lookAhead('comments', rows)
		for (const record of rows) expect((await parentsOf(record)).broken).toBeNull()
		expect(readRecords).toHaveBeenCalledTimes(4)
	})
})

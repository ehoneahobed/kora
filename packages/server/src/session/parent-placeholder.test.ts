import { HybridLogicalClock, type Operation, defineSchema, t } from '@korajs/core'
import { describe, expect, test } from 'vitest'
import {
	NamedRecords,
	buildParentPlaceholder,
	isParentPlaceholder,
	parentsFirst,
} from './parent-placeholder'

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

const operation = (
	type: Operation['type'],
	recordId: string,
	data: Record<string, unknown> | null,
): Operation => ({
	id: `op-${recordId}`,
	nodeId: 'author',
	type,
	collection: 'comments',
	recordId,
	data,
	previousData: null,
	timestamp: { wallTime: 1_000, logical: 0, nodeId: 'author' },
	sequenceNumber: 1,
	causalDeps: [],
	schemaVersion: 1,
})

describe('a placeholder', () => {
	const placeholder = buildParentPlaceholder({ collection: 'documents', recordId: 'd1' }, 3)

	test('tells nothing but the name of the record', () => {
		expect(placeholder.data).toEqual({})
		expect(placeholder.previousData).toBeNull()
		expect(placeholder.fieldVersions).toEqual({})
		expect(placeholder).toMatchObject({ collection: 'documents', recordId: 'd1', schemaVersion: 3 })
	})

	test('is the same whenever it is built, and another one for another record', () => {
		const again = buildParentPlaceholder({ collection: 'documents', recordId: 'd1' }, 3)
		expect(again).toEqual(placeholder)
		const other = buildParentPlaceholder({ collection: 'comments', recordId: 'd1' }, 3)
		expect(other.id).not.toBe(placeholder.id)
	})

	test('is older than every write, so that no write of the record loses to it', () => {
		const real = HybridLogicalClock.serialize({ wallTime: 1, logical: 0, nodeId: '' })
		const state = JSON.parse(JSON.stringify(placeholder.foldState)) as Record<string, unknown>
		expect(JSON.stringify(state)).toContain('999999999999999')
		expect(HybridLogicalClock.serialize({ wallTime: 0, logical: 0, nodeId: 'kora' }) < real).toBe(
			true,
		)
		expect(placeholder.timestamp.wallTime).toBe(0)
	})

	test('is told apart from the entry of a record', () => {
		expect(isParentPlaceholder(placeholder)).toBe(true)
		expect(isParentPlaceholder({ ...placeholder, id: 'scope-entry-1' })).toBe(false)
		expect(isParentPlaceholder({ ...placeholder, nodeId: 'author' })).toBe(false)
	})
})

describe('which records a device lacks', () => {
	test('each one a record names, once', () => {
		const known = new NamedRecords(schema)
		const op = operation('insert', 'c2', { documentId: 'd1', replyTo: 'c1' })
		expect(known.unknownParents(op)).toEqual([
			{ collection: 'documents', recordId: 'd1' },
			{ collection: 'comments', recordId: 'c1' },
		])
		known.add({ collection: 'documents', recordId: 'd1' })
		expect(known.unknownParents(op)).toEqual([{ collection: 'comments', recordId: 'c1' }])
		known.forget()
		expect(known.unknownParents(op)).toHaveLength(2)
	})

	test('an update that names one counts, a delete does not', () => {
		const known = new NamedRecords(schema)
		expect(known.unknownParents(operation('update', 'c2', { replyTo: 'c1' }))).toHaveLength(1)
		expect(known.unknownParents(operation('update', 'c2', { replyTo: null }))).toEqual([])
		expect(known.unknownParents(operation('delete', 'c2', null))).toEqual([])
	})

	test('a record that names itself needs nothing ahead of it', () => {
		const known = new NamedRecords(schema)
		expect(known.unknownParents(operation('insert', 'c2', { replyTo: 'c2' }))).toEqual([])
	})

	test('a schema without relations, or none, names nothing', () => {
		const op = operation('insert', 'c2', { documentId: 'd1' })
		expect(new NamedRecords(null).unknownParents(op)).toEqual([])
	})

	test('the bytes of a placeholder are counted once', () => {
		const known = new NamedRecords(schema)
		const counted = new Set<string>()
		const op = operation('insert', 'c2', { documentId: 'd1' })
		const bytes = known.placeholderBytes(op, counted)
		const real = JSON.stringify(
			buildParentPlaceholder({ collection: 'documents', recordId: 'd1' }, 1),
		)
		expect(bytes).toBeGreaterThanOrEqual(real.length * 0.8)
		expect(known.placeholderBytes(op, counted)).toBe(0)
	})
})

describe('the order of collections', () => {
	test('has those a record names before its own', () => {
		expect(parentsFirst(schema, ['comments', 'documents'])).toEqual(['documents', 'comments'])
	})

	test('looks through collections that are not sent', () => {
		expect(parentsFirst(schema, ['comments', 'folders'])).toEqual(['folders', 'comments'])
	})

	test('ends when collections name each other', () => {
		expect(parentsFirst(schema, ['folders', 'documents'])).toHaveLength(2)
	})
})

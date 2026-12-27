import {
	type AtomicOp,
	type Operation,
	applyAtomicOp,
	createFoldState,
	defineSchema,
	materialize,
	mergeOp,
	t,
} from '@korajs/core'
import { generateUUIDv7 } from '@korajs/core'
import fc from 'fast-check'
import { describe, expect, test } from 'vitest'
import * as Y from 'yjs'
import { countsTwice } from './counts-twice'
import { mergeYjsUpdates } from './record-folder'

const schema = defineSchema({
	version: 1,
	collections: {
		things: {
			fields: {
				plain: t.number().default(0),
				counter: t.number().merge('counter').default(0),
				highest: t.number().merge('max').default(0),
				tags: t.array(t.string()).default([]),
				log: t.array(t.string()).merge('append-only').default([]),
				list: t.array(t.string()).merge('lww').default([]),
				info: t.json().optional(),
				text: t.richtext().optional(),
				longest: t.string().default(''),
				summed: t.number().default(0),
			},
			resolve: {
				longest: (a, b) => (String(a).length >= String(b).length ? a : b),
				summed: (a, b) => Number(a) + Number(b),
			},
		},
	},
})
const record = generateUUIDv7()

function write(
	type: Operation['type'],
	data: Record<string, unknown> | null,
	previousData: Record<string, unknown> | null = null,
	atomicOps?: Record<string, AtomicOp>,
	at = 1,
	id = `op-${at}`,
): Operation {
	return {
		id,
		nodeId: 'a',
		type,
		collection: 'things',
		recordId: record,
		data,
		previousData,
		...(atomicOps ? { atomicOps } : {}),
		timestamp: { wallTime: 1_000 + at, logical: 0, nodeId: 'a' },
		sequenceNumber: at,
		causalDeps: [],
		schemaVersion: 1,
	}
}
const twice = (op: Operation): boolean => countsTwice(op, schema, [])

describe('what counts twice when it comes again under another id', () => {
	test.each([
		['an increment', { plain: 5 }, { type: 'increment', value: 1 }, 'plain', true],
		['an increment of a counter', { counter: 5 }, { type: 'increment', value: 1 }, 'counter', true],
		['a highest value', { plain: 5 }, { type: 'max', value: 5 }, 'plain', false],
		['a lowest value', { plain: 5 }, { type: 'min', value: 5 }, 'plain', false],
		['an element of a set', { tags: ['x'] }, { type: 'append', value: 'x' }, 'tags', false],
		['a line of a log', { log: ['x'] }, { type: 'append', value: 'x' }, 'log', false],
		[
			'an element of a list that is replaced whole',
			{ list: ['x'] },
			{ type: 'append', value: 'x' },
			'list',
			true,
		],
	] as const)('%s', (_name, data, atomic, field, expected) => {
		expect(twice(write('update', data, null, { [field]: atomic }))).toBe(expected)
	})

	test('a plain write only where it counts from what was there', () => {
		expect(twice(write('update', { plain: 5 }, { plain: 4 }))).toBe(false)
		expect(twice(write('update', { counter: 5 }, { counter: 4 }))).toBe(true)
		expect(twice(write('update', { summed: 5 }, { summed: 4 }))).toBe(true)
	})

	test('a new record only where a resolver of the app makes something else of it', () => {
		expect(twice(write('insert', { plain: 5, counter: 7, tags: ['x', 'x'] }))).toBe(false)
		expect(twice(write('insert', { longest: 'abc' }))).toBe(false)
		expect(twice(write('insert', { summed: 5 }))).toBe(true)
		expect(twice(write('delete', null))).toBe(false)
	})

	test('a sealed one, which nobody here can read', () => {
		const sealed = {
			v: 2 as const,
			alg: 'aes-256-gcm' as const,
			keyId: 'k',
			keyVersion: 1,
			data: null,
			previousData: null,
		}
		expect(twice({ ...write('update', null), encrypted: sealed })).toBe(true)
	})
})

test('a device that holds a write and gets its copy shows the same, unless it counts twice', () => {
	const text = (words: string): Uint8Array => {
		const doc = new Y.Doc()
		doc.getText('t').insert(0, words)
		return Y.encodeStateAsUpdate(doc)
	}
	const word = fc.constantFrom('a', 'b', 'c')
	const number = fc.integer({ min: -3, max: 9 })
	const words = fc.array(word, { maxLength: 4 })
	const change = fc.oneof(
		fc.record({ plain: number }),
		fc.record({ counter: number }),
		fc.record({ highest: number }),
		fc.record({ tags: words }),
		fc.record({ log: words }),
		fc.record({ list: words }),
		fc.record({ info: fc.dictionary(word, number, { maxKeys: 2 }) }),
		fc.record({ text: word.map(text) }),
		fc.record({ longest: word }),
		fc.record({ plain: number, tags: words }),
	)
	const atomic = fc.oneof(
		fc.tuple(
			fc.constantFrom('plain', 'counter', 'highest'),
			fc.constantFrom('increment', 'max', 'min'),
			number,
		),
		fc.tuple(fc.constantFrom('tags', 'log', 'list'), fc.constantFrom('append', 'remove'), word),
	)
	const step = fc.oneof(
		change.map((data) => ({ kind: 'set' as const, data })),
		atomic.map(([field, type, value]) => ({ kind: 'atomic' as const, field, type, value })),
		fc.constant({ kind: 'delete' as const }),
	)
	let copies = 0
	fc.assert(
		fc.property(fc.array(step, { minLength: 1, maxLength: 8 }), fc.nat(), (steps, which) => {
			const log: Operation[] = [
				write('insert', {
					plain: 1,
					counter: 2,
					tags: ['a'],
					log: ['a'],
					list: ['a'],
					longest: 'ab',
				}),
			]
			let state = mergeOp(createFoldState('things', record), log[0] as Operation, schema).state
			steps.forEach((each, index) => {
				const now = materialize(state, { richtext: mergeYjsUpdates }) ?? {}
				const at = index + 2
				let op: Operation
				if (each.kind === 'delete') op = write('delete', null, null, undefined, at)
				else if (each.kind === 'set') {
					const before = Object.fromEntries(Object.keys(each.data).map((f) => [f, now[f] ?? null]))
					op = write('update', each.data, before, undefined, at)
				} else {
					const before = now[each.field]
					const value = applyAtomicOp(before, each)
					op = write(
						'update',
						{ [each.field]: value },
						{ [each.field]: before ?? null },
						{
							[each.field]: { type: each.type, value: each.value },
						},
						at,
					)
				}
				log.push(op)
				state = mergeOp(state, op, schema).state
			})
			const original = log[which % log.length] as Operation
			if (twice(original)) return
			copies++
			const copy = {
				...original,
				id: `${original.id}-copy`,
				nodeId: 'b',
				timestamp: { ...original.timestamp, nodeId: 'b' },
			}
			const both = mergeOp(state, copy, schema).state
			const shown = (of: typeof state): unknown => materialize(of, { richtext: mergeYjsUpdates })
			expect(shown(both)).toEqual(shown(state))
		}),
		{ numRuns: 2_000 },
	)
	expect(copies).toBeGreaterThan(500)
})

import type { Operation } from '@korajs/core'
import { describe, expect, test } from 'vitest'
import { MAX_HISTORY_OFFER_IDS } from '../protocol/messages'
import { type HistoryRecoveryPort, recoverLostHistory } from './history-recovery'

function op(nodeId: string, sequenceNumber: number, wallTime = sequenceNumber): Operation {
	return {
		id: `${nodeId}-${sequenceNumber}`,
		nodeId,
		type: 'insert',
		collection: 'sales',
		recordId: `rec-${nodeId}-${sequenceNumber}`,
		data: { title: 't' },
		previousData: null,
		timestamp: { wallTime, logical: 0, nodeId },
		sequenceNumber,
		causalDeps: [],
		schemaVersion: 1,
	}
}

/** A server that holds `stored`, and a device that holds `log`. */
function scene(log: Operation[], overrides: Partial<HistoryRecoveryPort> = {}) {
	const stored = new Set<string>()
	const sent: string[][] = []
	const offers: number[] = []
	const vector = new Map<string, number>()
	for (const entry of log) {
		vector.set(entry.nodeId, Math.max(vector.get(entry.nodeId) ?? 0, entry.sequenceNumber))
	}
	const port: HistoryRecoveryPort = {
		vector,
		ownThrough: new Map(),
		sessionNodeId: 'me',
		authoritativeNodeIds: new Set(),
		acceptsOthers: true,
		encrypted: false,
		batchSize: 100,
		readAfter: async (nodeId, after, through, limit) =>
			log
				.filter(
					(entry) =>
						entry.nodeId === nodeId &&
						entry.sequenceNumber > after &&
						entry.sequenceNumber <= through,
				)
				.slice(0, limit),
		findRefused: async () => new Set(),
		mayUpload: async () => true,
		askMissing: async (operations) => {
			offers.push(operations.length)
			return operations.map((entry) => entry.id).filter((id) => !stored.has(id))
		},
		send: async (operations) => {
			sent.push(operations.map((entry) => entry.id))
			for (const entry of operations) stored.add(entry.id)
			return new Set()
		},
		...overrides,
	}
	return { port, sent, stored, offers }
}

describe('recoverLostHistory', () => {
	test('sends what the server lacks, oldest first across authors, and nothing else', async () => {
		const { port, sent, stored } = scene([
			op('b', 1, 10),
			op('b', 2, 40),
			op('a', 1, 20),
			op('a', 2, 30),
		])
		stored.add('b-1')
		const outcome = await recoverLostHistory(port)
		expect(sent).toEqual([['a-1', 'a-2', 'b-2']])
		expect(outcome).toEqual({
			resupplied: 3,
			refused: 0,
			postponed: 0,
			unrecovered: [],
			ownMissingFrom: new Map(),
		})
	})

	test('leaves writes of this database that no history ever stored to the ordinary upload', async () => {
		const { port, sent } = scene([op('me', 1), op('me', 2), op('me', 3)], {
			ownThrough: new Map([['me', 2]]),
		})
		await recoverLostHistory(port)
		expect(sent).toEqual([['me-1', 'me-2']])
	})

	test('asks and sends in bounded pieces, many devices to one question', async () => {
		const log = Array.from({ length: 1100 }, (_, i) => op('long', i + 1))
		for (let i = 0; i < 300; i++) log.push(op(`small-${i}`, 1, 5000 + i))
		const { port, sent, offers } = scene(log)
		const outcome = await recoverLostHistory(port)
		expect(outcome.resupplied).toBe(1400)
		expect(Math.max(...offers)).toBeLessThanOrEqual(MAX_HISTORY_OFFER_IDS)
		expect(offers).toHaveLength(6)
		expect(Math.max(...sent.map((batch) => batch.length))).toBe(100)
	})

	test('steps over any gap in the sequence numbers', async () => {
		const log = [op('odd', 1), op('odd', 2 ** 40), op('odd', Number.MAX_SAFE_INTEGER)]
		let reads = 0
		const { port, sent } = scene(log)
		const outcome = await recoverLostHistory({
			...port,
			readAfter: (...page) => {
				reads += 1
				return port.readAfter(...page)
			},
		})
		expect(sent).toEqual([log.map((entry) => entry.id)])
		expect(outcome.resupplied).toBe(3)
		expect(reads).toBe(1)
	})

	test('lets the app run between the pages of a long log', async () => {
		const { port } = scene(Array.from({ length: 1100 }, (_, i) => op('long', i + 1)))
		let ticks = 0
		const timer = setInterval(() => {
			ticks += 1
		}, 0)
		await recoverLostHistory(port)
		clearInterval(timer)
		expect(ticks).toBeGreaterThanOrEqual(2)
	})

	test("sends only its own node's writes to a server that takes no others back", async () => {
		const { port, sent } = scene([op('me', 1), op('my-other', 1), op('peer', 1)], {
			acceptsOthers: false,
			ownThrough: new Map([
				['me', 1],
				['my-other', 1],
			]),
		})
		const outcome = await recoverLostHistory(port)
		expect(sent).toEqual([['me-1']])
		expect(outcome.unrecovered.map((entry) => [entry.nodeId, entry.reason])).toEqual([
			['my-other', 'author-only'],
			['peer', 'author-only'],
		])
		expect(outcome.ownMissingFrom).toEqual(new Map([['my-other', 1]]))
	})

	test('stops when the server keeps putting operations off, and says where this device must resume', async () => {
		let sends = 0
		const { port } = scene([op('me', 1), op('me', 2), op('other', 1)], {
			askMissing: async (operations) => operations.map((entry) => entry.id),
			send: async () => {
				sends += 1
				return new Set()
			},
		})
		const outcome = await recoverLostHistory(port)
		expect(outcome).toMatchObject({
			resupplied: 0,
			postponed: 3,
			ownMissingFrom: new Map([['me', 1]]),
		})
		expect(sends).toBe(1)
	})

	test('goes on while each round settles something', async () => {
		const accepted = new Set<string>()
		const { port } = scene([op('a', 1), op('a', 2), op('a', 3)], {
			askMissing: async (operations) =>
				operations.map((entry) => entry.id).filter((id) => !accepted.has(id)),
			// One per batch, as when a validator throws on the second.
			send: async (operations) => {
				if (operations[0]) accepted.add(operations[0].id)
				return new Set()
			},
		})
		expect(await recoverLostHistory(port)).toMatchObject({ resupplied: 3, postponed: 0 })
	})

	test('a refusal is final, and is not asked about again', async () => {
		const { port, sent } = scene([op('me', 1), op('me', 2)], {
			send: async (operations) => {
				sent.push(operations.map((entry) => entry.id))
				return new Set(['me-2'])
			},
			askMissing: async (operations) =>
				sent.length === 0
					? operations.map((entry) => entry.id)
					: operations.filter((entry) => entry.id !== 'me-1').map((entry) => entry.id),
		})
		const outcome = await recoverLostHistory(port)
		expect(outcome).toMatchObject({
			resupplied: 1,
			refused: 1,
			postponed: 0,
			ownMissingFrom: new Map([['me', 2]]),
		})
		expect(sent).toHaveLength(1)
	})

	test('reports what it cannot send, and never offers what was made for this device alone', async () => {
		const asked: string[] = []
		const base = scene([
			op('kora:server:main', 1),
			op('kora:scope-entry', 1),
			op('readable', 1),
			op('refused-before', 1),
			op('me', 1),
		])
		const outcome = await recoverLostHistory({
			...base.port,
			findRefused: async (ids) => new Set(ids.filter((id) => id === 'refused-before-1')),
			mayUpload: async (entry) => entry.nodeId !== 'readable',
			askMissing: async (operations) => {
				asked.push(...operations.map((entry) => entry.id))
				return base.port.askMissing(operations)
			},
		})
		expect(asked).not.toContain('kora:scope-entry-1')
		expect(asked).not.toContain('refused-before-1')
		expect(base.sent).toEqual([['me-1']])
		expect(outcome.unrecovered.map((entry) => [entry.nodeId, entry.reason])).toEqual([
			['kora:server:main', 'server-authored'],
			['readable', 'out-of-scope'],
		])
	})

	test("does not send another device's operation of an end-to-end encrypted app", async () => {
		const { port, sent } = scene([op('me', 1), op('other', 1)], { encrypted: true })
		const outcome = await recoverLostHistory(port)
		expect(sent).toEqual([['me-1']])
		expect(outcome.unrecovered).toMatchObject([{ nodeId: 'other', reason: 'encrypted' }])
	})

	test('names where each node of this database must resume when its writes were not taken back', async () => {
		const { port } = scene([op('me', 1), op('my-other', 1), op('my-other', 2), op('peer', 1)], {
			ownThrough: new Map([
				['me', 1],
				['my-other', 2],
			]),
			mayUpload: async (entry) => entry.nodeId === 'me',
		})
		const outcome = await recoverLostHistory(port)
		expect(outcome.ownMissingFrom).toEqual(new Map([['my-other', 1]]))
		expect(outcome.unrecovered).toHaveLength(3)
	})
})

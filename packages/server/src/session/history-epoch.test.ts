/**
 * What a session answers about the history epoch, message by message. The recovery as a whole,
 * against real devices, is in packages/test/tests/history-epoch.test.ts.
 */
import { type Operation, createOperation, defineSchema, t } from '@korajs/core'
import { HybridLogicalClock } from '@korajs/core'
import { MAX_HISTORY_EPOCH_LENGTH, type SyncMessage } from '@korajs/sync'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { KoraSyncServer } from '../server/kora-sync-server'
import { MemoryServerStore } from '../store/memory-server-store'
import type { ServerStore } from '../store/server-store'
import { createServerTransportPair } from '../transport/memory-server-transport'
import type { KoraSyncServerConfig } from '../types'

const schema = defineSchema({
	version: 1,
	collections: { notes: { fields: { body: t.string() } } },
})

let server: KoraSyncServer | null = null
afterEach(async () => {
	await server?.stop()
	server = null
})

async function operations(nodeId: string, count: number): Promise<Operation[]> {
	const clock = new HybridLogicalClock(nodeId)
	const out: Operation[] = []
	for (let i = 1; i <= count; i++) {
		out.push(
			await createOperation(
				{
					nodeId,
					type: 'insert',
					collection: 'notes',
					recordId: `${nodeId}-${i}`,
					data: { body: `n${i}` },
					previousData: null,
					sequenceNumber: i,
					causalDeps: [],
					schemaVersion: 1,
				},
				clock,
			),
		)
	}
	return out
}

/** A server that stores two operations of `peer`, with a raw client connected to it. */
async function connect(
	config: Partial<KoraSyncServerConfig>,
	handshake: Record<string, unknown> = { supportsHistoryEpoch: true },
) {
	const store = new MemoryServerStore()
	await store.setSchema(schema)
	const stored = await operations('peer', 2)
	for (const op of stored) await store.applyRemoteOperation(op)
	server = new KoraSyncServer({
		store,
		relayRetransmitIntervalMs: 0,
		deliveryPollIntervalMs: 0,
		...config,
	})
	const { client, server: transport } = createServerTransportPair()
	const messages: SyncMessage[] = []
	client.onMessage((message) => messages.push(message))
	server.handleConnection(transport)
	const waitFor = async <T extends SyncMessage['type']>(type: T) => {
		await vi.waitFor(() => expect(messages.some((message) => message.type === type)).toBe(true))
		return messages.find((message): message is Extract<SyncMessage, { type: T }> => {
			return message.type === type
		}) as Extract<SyncMessage, { type: T }>
	}
	client.send({
		type: 'handshake',
		messageId: 'hs',
		nodeId: 'device',
		versionVector: { peer: 2 },
		schemaVersion: 1,
		protocolVersion: 2,
		sequenceReservation: true,
		lastDeliverySequence: 2,
		...handshake,
	} as SyncMessage)
	const response = await waitFor('handshake-response')
	const follow = () =>
		client.send({
			type: 'acknowledgment',
			messageId: 'follow',
			acknowledgedMessageId: response.messageId,
			lastSequenceNumber: 0,
			historyEpoch: 'e2',
		})
	return { client, messages, response, stored, waitFor, follow }
}

describe('history epoch in a session', () => {
	test('a client of another epoch gets everything from the start, one in step only what is new', async () => {
		const behind = await connect(
			{ historyEpoch: 'e2' },
			{ supportsHistoryEpoch: true, historyEpoch: 'e1' },
		)
		expect(behind.response.historyEpoch).toBe('e2')
		const batch = await behind.waitFor('operation-batch')
		expect(batch.baseDeliverySequence).toBe(0)
		expect(batch.operations.map((op) => op.id)).toEqual(behind.stored.map((op) => op.id))
		await server?.stop()

		const inStep = await connect(
			{ historyEpoch: 'e2' },
			{ supportsHistoryEpoch: true, historyEpoch: 'e2' },
		)
		const first = await inStep.waitFor('operation-batch')
		expect(first.operations).toEqual([])
	})

	test('a client that reports versions instead of a position gets everything too', async () => {
		const { waitFor, stored } = await connect(
			{ historyEpoch: 'e2' },
			{ supportsHistoryEpoch: true, historyEpoch: 'e1', lastDeliverySequence: undefined },
		)
		expect((await waitFor('operation-batch')).operations).toHaveLength(stored.length)
	})

	test('an older client is told nothing and is not held back', async () => {
		const { response, client, waitFor } = await connect({ historyEpoch: 'e2' }, {})
		expect(response).not.toHaveProperty('historyEpoch')
		const [op] = await operations('device', 1)
		client.send({
			type: 'operation-batch',
			messageId: 'up',
			operations: [op],
			isFinal: true,
			batchIndex: 0,
		} as unknown as SyncMessage)
		expect((await waitFor('acknowledgment')).lastSequenceNumber).toBe(1)
	})

	test('a server that declares no epoch says so by silence', async () => {
		const { response } = await connect({})
		expect(response).not.toHaveProperty('historyEpoch')
	})

	test('answers an offer with what it neither stores nor decided on', async () => {
		const { client, follow, stored, waitFor } = await connect({ historyEpoch: 'e2' })
		follow()
		const lost = await operations('gone', 2)
		client.send({
			type: 'history-offer',
			messageId: 'offer',
			offered: { peer: stored.map((op) => op.id), gone: lost.map((op) => op.id) },
		})
		expect(await waitFor('history-answer')).toMatchObject({
			offerId: 'offer',
			missing: lost.map((op) => op.id),
		})
	})

	test('an offer over the budget is put off, not answered', async () => {
		const { client, follow, messages, waitFor } = await connect({
			historyEpoch: 'e2',
			maxOpsPerMinute: 1,
		})
		follow()
		const offer = { type: 'history-offer' as const, offered: { gone: ['x'] } }
		client.send({ ...offer, messageId: 'first' })
		expect((await waitFor('history-answer')).missing).toEqual(['x'])
		client.send({ ...offer, messageId: 'second' })
		await vi.waitFor(() => {
			const second = messages.find((m) => m.type === 'history-answer' && m.offerId === 'second')
			expect(second).toMatchObject({ missing: [], retryAfterMs: expect.any(Number) })
		})
	})

	test('neither uploads nor offers are looked at before the client confirmed the epoch', async () => {
		const { client, waitFor } = await connect({ historyEpoch: 'e2' })
		client.send({ type: 'history-offer', messageId: 'offer', offered: { gone: ['x'] } })
		expect(await waitFor('error')).toMatchObject({ code: 'REBASE_REQUIRED', retriable: true })
	})

	test('confirming another epoch changes nothing', async () => {
		const { client, response, waitFor } = await connect({ historyEpoch: 'e2' })
		client.send({
			type: 'acknowledgment',
			messageId: 'follow',
			acknowledgedMessageId: response.messageId,
			lastSequenceNumber: 0,
			historyEpoch: 'e1',
		})
		client.send({ type: 'history-offer', messageId: 'offer', offered: { gone: ['x'] } })
		expect(await waitFor('error')).toMatchObject({ code: 'REBASE_REQUIRED' })
	})

	test('tells a client that follows epochs whether operations of other devices are taken back', async () => {
		const until = (ms: number) => ({ until: new Date(Date.now() + ms) })
		const cases: Array<[Partial<KoraSyncServerConfig>, Record<string, unknown>, unknown]> = [
			[
				{ historyEpoch: 'e2', acceptResuppliedHistory: until(60_000) },
				{ supportsHistoryEpoch: true },
				true,
			],
			[
				{ historyEpoch: 'e2', acceptResuppliedHistory: until(-1) },
				{ supportsHistoryEpoch: true },
				undefined,
			],
			[{ historyEpoch: 'e2' }, { supportsHistoryEpoch: true }, undefined],
			[{ historyEpoch: 'e2', acceptResuppliedHistory: until(60_000) }, {}, undefined],
			[{ acceptResuppliedHistory: until(60_000) }, { supportsHistoryEpoch: true }, undefined],
		]
		for (const [config, handshake, told] of cases) {
			const { response } = await connect(config, handshake)
			expect(response.acceptsResuppliedHistory).toBe(told)
			await server?.stop()
		}
	})

	test('a device is told how far it had sent its own operations, or the numbers taken if its log is behind', async () => {
		const ops = await operations('device', 5)
		const stored = new MemoryServerStore()
		await stored.setSchema(schema)
		await stored.applyRemoteOperation(ops[0] as Operation)
		await stored.reserveNodeForAuthor('device')
		await stored.applyRemoteOperation(ops[4] as Operation)
		const reported = async (own: number) => {
			const { response } = await connect(
				{ historyEpoch: 'e2', store: stored },
				{ versionVector: { device: own } },
			)
			await server?.stop()
			return (response.versionVector as Record<string, number>).device
		}
		expect(await reported(5)).toBe(1)
		expect(await reported(3)).toBe(5)
	})

	test.each([
		['a server node', 'kora:server:main'],
		['this server', 'the-server'],
	])('never takes back a write in the name of %s', async (_name, nodeId) => {
		const store = new MemoryServerStore('the-server')
		await store.setSchema(schema)
		const { client, follow, messages, waitFor } = await connect({
			store,
			historyEpoch: 'e2',
			acceptResuppliedHistory: { until: new Date(Date.now() + 60_000) },
		})
		follow()
		const [forged] = await operations(nodeId, 1)
		client.send({
			type: 'history-offer',
			messageId: 'offer',
			offered: { [nodeId]: [forged?.id ?? ''] },
		})
		await waitFor('history-answer')
		client.send({
			type: 'operation-batch',
			messageId: 'back',
			operations: [forged],
			isFinal: false,
			batchIndex: 0,
			resupply: true,
		} as unknown as SyncMessage)
		await vi.waitFor(() =>
			expect(messages.find((m) => m.type === 'operation-rejected')).toMatchObject({
				code: 'INVALID_NODE_ID',
				retriable: false,
			}),
		)
		expect(await store.getOperationRange(nodeId, 1, 1)).toEqual([])
	})

	test('puts off what is sent back after the time ran out', async () => {
		const deadline = Date.now() + 60_000
		const { client, follow, messages, waitFor } = await connect({
			historyEpoch: 'e2',
			acceptResuppliedHistory: { until: new Date(deadline) },
		})
		follow()
		const [lost] = await operations('gone', 1)
		client.send({ type: 'history-offer', messageId: 'offer', offered: { gone: [lost?.id ?? ''] } })
		await waitFor('history-answer')
		const clock = vi.spyOn(Date, 'now').mockReturnValue(deadline)
		try {
			client.send({
				type: 'operation-batch',
				messageId: 'back',
				operations: [lost],
				isFinal: false,
				batchIndex: 0,
				resupply: true,
			} as unknown as SyncMessage)
			await vi.waitFor(() =>
				expect(messages.find((m) => m.type === 'operation-rejected')).toMatchObject({
					code: 'HISTORY_NOT_ACCEPTED',
					retriable: true,
				}),
			)
		} finally {
			clock.mockRestore()
		}
	})

	test('refuses to take operations back without an end, or into a store that cannot', () => {
		const create = (accept: unknown, store: ServerStore = new MemoryServerStore()) =>
			new KoraSyncServer({
				store,
				historyEpoch: 'e2',
				acceptResuppliedHistory: accept as { until: Date },
			})
		for (const accept of [true, {}, { until: new Date('nonsense') }, { until: '2030-01-01' }]) {
			expect(() => create(accept)).toThrow(/until: Date/)
		}
		const custom: ServerStore = new MemoryServerStore()
		custom.getAuthorThrough = undefined
		expect(() => create({ until: new Date() }, custom)).toThrow(/getAuthorThrough/)
	})

	test('refuses an unusable epoch when the server is created', () => {
		for (const historyEpoch of ['', 'x'.repeat(MAX_HISTORY_EPOCH_LENGTH + 1)]) {
			expect(() => new KoraSyncServer({ store: new MemoryServerStore(), historyEpoch })).toThrow(
				/historyEpoch/,
			)
		}
	})
})

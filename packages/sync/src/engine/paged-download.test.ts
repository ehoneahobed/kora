import type { Operation, VersionVector } from '@korajs/core'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { HandshakeMessage, OperationBatchMessage, SyncMessage } from '../protocol/messages'
import { RESTART_RULES_KEY } from '../protocol/rescope-key'
import { JsonMessageSerializer } from '../protocol/serializer'
import { type MemoryTransport, createMemoryTransportPair } from '../transport/memory-transport'
import type { SyncStatePersistence } from '../types'
import { SyncEngine } from './sync-engine'
import type { SyncStore } from './sync-store'

/**
 * A full download that comes in pages: batches that start and end at the watermark, each with a
 * provisional rules key. The device stores them as they come and must not call itself complete
 * before the real key.
 */

const serializer = new JsonMessageSerializer()
const REAL_KEY = '49e5e128ced705bebbcbfa2d481b3b05'
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 15))

const entry = (id: string): Operation => ({
	id,
	nodeId: 'kora:scope-entry',
	type: 'insert',
	collection: 'todos',
	recordId: `rec-${id}`,
	data: { title: id },
	previousData: null,
	timestamp: { wallTime: 1000, logical: 0, nodeId: 'server' },
	sequenceNumber: 0,
	causalDeps: [],
	schemaVersion: 1,
})

const batch = (
	id: string,
	base: number,
	max: number,
	accessRulesKey: string | undefined,
	extra: Partial<OperationBatchMessage> = {},
): OperationBatchMessage => ({
	type: 'operation-batch',
	messageId: id,
	operations: [serializer.encodeOperation(entry(id))],
	operationSequences: [base + 0.5],
	isFinal: false,
	batchIndex: 0,
	baseDeliverySequence: base,
	maxDeliverySequence: max,
	accessRulesKey,
	...extra,
})

let engine: SyncEngine | undefined
afterEach(async () => {
	await engine?.stop()
	engine = undefined
})

async function start(savedKey: string | null = null) {
	const events: string[] = []
	const state = { key: savedKey }
	const versionVector: VersionVector = new Map()
	const store: SyncStore = {
		getVersionVector: () => versionVector,
		getNodeId: () => 'client-node',
		applyRemoteOperation: vi.fn(async (op: Operation) => {
			events.push(`apply ${op.id}`)
			return 'applied' as const
		}),
		getOperationRange: vi.fn(async () => []),
		applyCollectionNarrowing: vi.fn(async (collection: string) => {
			events.push(`narrow ${collection}`)
			return []
		}),
	}
	const syncState = {
		loadLastAckedServerVector: async () => new Map<string, number>(),
		saveLastAckedServerVector: async () => {},
		mergeServerVectors: (a: VersionVector, b: VersionVector) => new Map([...a, ...b]),
		countUnsyncedOperations: async () => 0,
		getUnsyncedOperations: async () => [],
		loadDeliveryWatermark: async () => 0,
		saveDeliveryWatermark: async () => {},
		loadAllDeliveryWatermarks: async () => ({}),
		deleteDeliveryWatermark: async () => {},
		loadAccessRulesKey: async () => state.key,
		saveAccessRulesKey: async (key: string) => {
			state.key = key
			events.push(`key ${key}`)
		},
	} as unknown as SyncStatePersistence
	const { client, server } = createMemoryTransportPair()
	const sent: SyncMessage[] = []
	server.onMessage((message) => {
		sent.push(message)
		if (message.type !== 'handshake') return
		server.send({
			type: 'handshake-response',
			messageId: 'response',
			nodeId: 'server-node',
			versionVector: {},
			schemaVersion: message.schemaVersion,
			accepted: true,
		})
	})
	engine = new SyncEngine({
		transport: client,
		store,
		syncState,
		config: { url: 'ws://test', schemaVersion: 1 },
	})
	await engine.start()
	await settle()
	return { engine, server: server as MemoryTransport, sent, events, state }
}

describe('a full download in pages', () => {
	test('is announced at the handshake, with the key of the last page stored', async () => {
		const { sent } = await start('kora:partial:page:abc')
		expect(sent[0] as HandshakeMessage).toMatchObject({
			pagedDownload: true,
			accessRulesKey: 'kora:partial:page:abc',
		})
	})

	test('withdraws the old key before the first page is stored', async () => {
		const { server, events, state } = await start(REAL_KEY)
		server.send(batch('p1', 0, 0, 'kora:partial:page:1', { accessNarrowing: { todos: null } }))
		await settle()
		server.send(batch('p2', 0, 0, 'kora:partial:page:2'))
		await settle()
		expect(events).toEqual([
			`key ${RESTART_RULES_KEY}`,
			'narrow todos',
			'apply p1',
			'key kora:partial:page:1',
			'apply p2',
			'key kora:partial:page:2',
		])
		expect(state.key).toBe('kora:partial:page:2')
	})

	test.each([
		['a finished one by another finished one', REAL_KEY, 'b'.repeat(32)],
		['the place in one download by another download', 'kora:partial:page:1', 'kora:partial:page:9'],
	])('withdraws the old key before a batch narrows the view: %s', async (_name, before, after) => {
		const { server, events, state } = await start(before)
		server.send(batch('n1', 0, 0, after, { accessNarrowing: { todos: null } }))
		await settle()
		expect(events).toEqual([`key ${RESTART_RULES_KEY}`, 'narrow todos', 'apply n1', `key ${after}`])
		expect(state.key).toBe(after)
	})

	test('withholds the key while a batch without one narrows the view', async () => {
		const { engine, server, events, state } = await start(REAL_KEY)
		server.send(batch('n1', 0, 1, undefined, { accessNarrowing: { todos: null }, isFinal: true }))
		await settle()
		expect(events).toEqual([
			`key ${RESTART_RULES_KEY}`,
			'narrow todos',
			'apply n1',
			`key ${REAL_KEY}`,
		])
		expect(state.key).toBe(REAL_KEY)
		expect(engine.getStatus()).toMatchObject({ status: 'synced', initialSync: { complete: true } })
	})

	test('acknowledges each page without moving the watermark', async () => {
		const { server, sent } = await start()
		server.send(batch('p1', 0, 0, 'kora:partial:page:1'))
		await settle()
		expect(sent).toContainEqual(
			expect.objectContaining({
				type: 'acknowledgment',
				acknowledgedMessageId: 'p1',
				deliverySequence: 0,
			}),
		)
	})

	test('is not synced, nor complete, until the real key', async () => {
		const { engine, server } = await start()
		server.send(batch('p1', 0, 0, 'kora:partial:page:1'))
		// Even a final batch does not make it complete while its key says otherwise.
		server.send(batch('t1', 0, 5, 'kora:partial:tail:1', { isFinal: true }))
		await settle()
		expect(engine.getStatus()).toMatchObject({
			status: 'syncing',
			initialSync: { complete: false },
			activeViewComplete: false,
		})
		server.send(batch('t2', 5, 6, REAL_KEY, { isFinal: true }))
		await settle()
		expect(engine.getStatus()).toMatchObject({ status: 'synced', initialSync: { complete: true } })
	})
})

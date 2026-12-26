import type { Operation, VersionVector } from '@korajs/core'
import type { KoraEvent, KoraEventEmitter, KoraEventListener, KoraEventType } from '@korajs/core'
import { APPLY_FAILURE_CODES } from '@korajs/core'
import { describe, expect, test, vi } from 'vitest'
import { encodeDeltaCursor } from '../delta/delta-cursor'
import type {
	AcknowledgmentMessage,
	HandshakeMessage,
	HandshakeResponseMessage,
	OperationBatchMessage,
} from '../protocol/messages'
import { JsonMessageSerializer } from '../protocol/serializer'
import { createSyncStatusController } from '../reactivity/sync-status-controller'
import { type MemoryTransport, createMemoryTransportPair } from '../transport/memory-transport'
import type {
	SyncTransport,
	TransportCloseHandler,
	TransportErrorHandler,
	TransportMessageHandler,
} from '../transport/transport'
import type { SyncStatePersistence } from '../types'
import { SyncEngine } from './sync-engine'
import type { SyncStore } from './sync-store'

function makeOp(id: string, seq: number, nodeId = 'node-1', deps: string[] = []): Operation {
	return {
		id,
		nodeId,
		type: 'insert',
		collection: 'todos',
		recordId: `rec-${id}`,
		data: { title: `Op ${id}` },
		previousData: null,
		timestamp: { wallTime: 1000 + seq, logical: 0, nodeId },
		sequenceNumber: seq,
		causalDeps: deps,
		schemaVersion: 1,
	}
}

/**
 * Let an upload's awaits run (sent flag, durability barrier, RT-35) before asserting on
 * the wire: no timer is involved, so one macrotask turn drains them.
 */
async function settleUpload(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0))
}

function createMockStore(overrides?: Partial<SyncStore>): SyncStore {
	const operations: Operation[] = []
	const versionVector: VersionVector = new Map()

	return {
		getVersionVector: () => versionVector,
		getNodeId: () => 'test-node',
		applyRemoteOperation: vi.fn(async () => 'applied' as const),
		getOperationRange: vi.fn(async () => []),
		...overrides,
	}
}

function createDeferredTransport() {
	let resolveConnect: (() => void) | null = null
	let connected = false
	const sent: unknown[] = []
	const transport: SyncTransport & {
		connectCount: number
		sent: unknown[]
		resolveConnect(): void
	} = {
		connectCount: 0,
		sent,
		connect: vi.fn(async () => {
			transport.connectCount++
			await new Promise<void>((resolve) => {
				resolveConnect = resolve
			})
			connected = true
		}),
		disconnect: vi.fn(async () => {
			connected = false
		}),
		send: vi.fn((message) => {
			sent.push(message)
		}),
		onMessage: vi.fn((_handler: TransportMessageHandler) => {}),
		onClose: vi.fn((_handler: TransportCloseHandler) => {}),
		onError: vi.fn((_handler: TransportErrorHandler) => {}),
		isConnected: vi.fn(() => connected),
		resolveConnect: () => {
			resolveConnect?.()
		},
	}
	return transport
}

function createMockEmitter(): KoraEventEmitter & { events: KoraEvent[] } {
	const events: KoraEvent[] = []
	const listeners = new Map<string, Set<(event: KoraEvent) => void>>()

	return {
		events,
		on<T extends KoraEventType>(type: T, listener: KoraEventListener<T>): () => void {
			if (!listeners.has(type)) listeners.set(type, new Set())
			const wrapped = listener as unknown as (event: KoraEvent) => void
			listeners.get(type)?.add(wrapped)
			return () => listeners.get(type)?.delete(wrapped)
		},
		off<T extends KoraEventType>(type: T, listener: KoraEventListener<T>): void {
			listeners.get(type)?.delete(listener as unknown as (event: KoraEvent) => void)
		},
		emit(event: KoraEvent): void {
			events.push(event)
			const set = listeners.get(event.type)
			if (set) {
				for (const listener of set) {
					listener(event)
				}
			}
		},
	}
}

/**
 * Helper: simulate the server side of the sync flow.
 * - Listens on the server transport
 * - Responds to handshake with acceptance
 * - Responds to operation batches with acknowledgments
 * - Optionally sends server delta
 */
function setupServerResponder(
	server: MemoryTransport,
	options?: {
		accept?: boolean
		rejectReason?: string
		serverVector?: Record<string, number>
		serverDelta?: Operation[]
		serverTime?: number
		acknowledgeOperations?: boolean
	},
): void {
	const accept = options?.accept ?? true
	const serializer = new JsonMessageSerializer()

	server.onMessage((msg) => {
		if (msg.type === 'handshake') {
			const handshake = msg as HandshakeMessage
			const response: HandshakeResponseMessage = {
				type: 'handshake-response',
				messageId: `resp-${handshake.messageId}`,
				nodeId: 'server-node',
				versionVector: options?.serverVector ?? {},
				schemaVersion: handshake.schemaVersion,
				accepted: accept,
				rejectReason: options?.rejectReason,
				...(options?.rejectReason?.startsWith('SCHEMA_MISMATCH')
					? { supportedSchemaMin: 1, supportedSchemaMax: 1 }
					: {}),
				...(options?.serverTime !== undefined ? { serverTime: options.serverTime } : {}),
			}
			server.send(response)

			if (accept && options?.serverDelta) {
				// Server sends its delta
				const ops = options.serverDelta.map((op) => serializer.encodeOperation(op))
				const batch: OperationBatchMessage = {
					type: 'operation-batch',
					messageId: `delta-${Date.now()}`,
					operations: ops,
					isFinal: true,
					batchIndex: 0,
				}
				server.send(batch)
			} else if (accept) {
				// Server has no delta — send empty final batch
				const batch: OperationBatchMessage = {
					type: 'operation-batch',
					messageId: `delta-${Date.now()}`,
					operations: [],
					isFinal: true,
					batchIndex: 0,
				}
				server.send(batch)
			}
		} else if (msg.type === 'operation-batch') {
			if (options?.acknowledgeOperations === false) return
			// Acknowledge operation batches the way the server does: "processed through"
			// the last operation's sequence number (0 means nothing was processed).
			const batch = msg as OperationBatchMessage
			const last = batch.operations[batch.operations.length - 1]
			const ack: AcknowledgmentMessage = {
				type: 'acknowledgment',
				messageId: `ack-${batch.messageId}`,
				acknowledgedMessageId: batch.messageId,
				lastSequenceNumber: last?.sequenceNumber ?? 0,
			}
			server.send(ack)
		}
	})
}

describe('SyncEngine lifecycle serialization', () => {
	test('coalesces overlapping start calls during connection setup', async () => {
		const transport = createDeferredTransport()
		const engine = new SyncEngine({
			transport,
			store: createMockStore(),
			config: { url: 'ws://test' },
		})

		const firstStart = engine.start()
		await vi.waitFor(() => expect(transport.connectCount).toBe(1))

		const secondStart = engine.start()
		transport.resolveConnect()

		await expect(Promise.all([firstStart, secondStart])).resolves.toEqual([undefined, undefined])
		expect(transport.connectCount).toBe(1)
		expect(transport.sent).toHaveLength(1)
	})

	test('cancels a start cleanly when stop runs before connect resolves', async () => {
		const transport = createDeferredTransport()
		const engine = new SyncEngine({
			transport,
			store: createMockStore(),
			config: { url: 'ws://test' },
		})

		const start = engine.start()
		await vi.waitFor(() => expect(transport.connectCount).toBe(1))

		const stop = engine.stop()
		transport.resolveConnect()

		await expect(Promise.all([start, stop])).resolves.toEqual([undefined, undefined])
		expect(transport.disconnect).toHaveBeenCalled()
		expect(transport.sent).toHaveLength(0)
		expect(engine.getStatus().status).toBe('offline')
	})
})

describe('SyncEngine clock integrity', () => {
	test('measures skew from serverTime and syncs normally within tolerance', async () => {
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server, { serverTime: Date.now() + 5_000 })
		const emitter = createMockEmitter()
		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
			emitter,
		})
		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 10))

		expect(engine.isClockBlocked()).toBe(false)
		const skew = engine.getClockSkewMs()
		expect(skew).not.toBeNull()
		expect(Math.abs((skew ?? 0) - 5_000)).toBeLessThan(2_000)
		expect(engine.getStatus().clockSkewMs).toBe(skew)
		await engine.stop()
	})

	test('a status subscriber driven by events sees a fast-clock block', async () => {
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server, { serverTime: Date.now() - 5 * 60_000 })
		const emitter = createMockEmitter()
		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
			emitter,
		})
		// What React's useSyncStatus does: re-read the status on sync events.
		const controller = createSyncStatusController({
			syncEngine: engine,
			subscribeSyncStatus: null,
			events: emitter,
		})
		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 10))

		expect(controller.getSnapshot().status).toBe('clock-error')
		controller.destroy()
		await engine.stop()
	})

	test('blocks sync with clock-error status when the device clock is fast', async () => {
		const { client, server } = createMemoryTransportPair()
		// Server reports time 5 minutes BEHIND local: local clock is fast.
		setupServerResponder(server, { serverTime: Date.now() - 5 * 60_000 })
		const emitter = createMockEmitter()
		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
			emitter,
		})
		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 10))

		expect(engine.isClockBlocked()).toBe(true)
		expect(engine.getStatus().status).toBe('clock-error')
		const skewEvents = emitter.events.filter((e) => e.type === 'sync:clock-skew')
		expect(skewEvents.length).toBeGreaterThan(0)
		expect(skewEvents[0]).toMatchObject({ severity: 'fast-blocked', source: 'handshake' })

		// Recovery: after the user fixes the clock, the block clears and sync can restart.
		engine.clearClockBlock()
		expect(engine.isClockBlocked()).toBe(false)
		expect(engine.getState()).toBe('disconnected')
		await engine.stop()
	})

	test('warns without blocking when the device clock is very slow', async () => {
		const { client, server } = createMemoryTransportPair()
		// Server reports time 30 minutes AHEAD of local: local clock is slow.
		setupServerResponder(server, { serverTime: Date.now() + 30 * 60_000 })
		const emitter = createMockEmitter()
		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
			emitter,
		})
		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 10))

		expect(engine.isClockBlocked()).toBe(false)
		const skewEvents = emitter.events.filter((e) => e.type === 'sync:clock-skew')
		expect(skewEvents[0]).toMatchObject({ severity: 'slow-warning' })
		await engine.stop()
	})

	test('uses bounded exponential backoff for transient operation rejections', async () => {
		const { client, server } = createMemoryTransportPair()
		const pushedAt: number[] = []

		server.onMessage((msg) => {
			if (msg.type === 'handshake') {
				server.send({
					type: 'handshake-response',
					messageId: `resp-${msg.messageId}`,
					nodeId: 'server-node',
					versionVector: {},
					schemaVersion: msg.schemaVersion,
					accepted: true,
				})
				server.send({
					type: 'operation-batch',
					messageId: 'delta-empty',
					operations: [],
					isFinal: true,
					batchIndex: 0,
				})
				return
			}
			if (msg.type !== 'operation-batch' || msg.operations.length === 0) return

			pushedAt.push(Date.now())
			const operation = msg.operations[0]
			if (!operation) throw new Error('expected an outbound operation')
			if (pushedAt.length <= 3) {
				server.send({
					type: 'operation-rejected',
					messageId: `retry-${String(pushedAt.length)}`,
					operationId: operation.id,
					collection: operation.collection,
					recordId: operation.recordId,
					code: 'RATE_LIMIT',
					message: 'Try later',
					retriable: true,
				})
			}
			server.send({
				type: 'acknowledgment',
				messageId: `ack-${msg.messageId}`,
				acknowledgedMessageId: msg.messageId,
				lastSequenceNumber: pushedAt.length <= 3 ? 0 : operation.sequenceNumber,
			})
		})

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: {
				url: 'ws://test',
				outboundRetryBaseDelayMs: 20,
				outboundRetryMaxDelayMs: 40,
			},
		})
		await engine.pushOperation(makeOp('transient-op', 1, 'test-node'))
		await engine.start()

		await vi.waitFor(() => expect(pushedAt).toHaveLength(4), { timeout: 1000 })
		expect((pushedAt[1] ?? 0) - (pushedAt[0] ?? 0)).toBeGreaterThanOrEqual(15)
		expect((pushedAt[2] ?? 0) - (pushedAt[1] ?? 0)).toBeGreaterThanOrEqual(35)
		expect((pushedAt[3] ?? 0) - (pushedAt[2] ?? 0)).toBeGreaterThanOrEqual(35)
		await vi.waitFor(() => expect(engine.exportDiagnostics().pendingOperations).toBe(0))
		await engine.stop()
	})
})

describe('SyncEngine timestamp rebase', () => {
	function futureOp(id: string, seq: number, wallTime: number): Operation {
		return { ...makeOp(id, seq), timestamp: { wallTime, logical: 0, nodeId: 'node-1' } }
	}

	test('rebases queued future ops before delta, replaces the queue, and pushes only new ids', async () => {
		const { client, server } = createMemoryTransportPair()
		const now = Date.now()
		// The corrected time follows the clock: it must not tick between the two.
		const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
		const future = now + 10 * 60_000
		const oldOp1 = futureOp('old-1', 1, future)
		const oldOp2 = futureOp('old-2', 2, future + 1)
		const newOp1: Operation = {
			...oldOp1,
			id: 'new-1',
			timestamp: { wallTime: now, logical: 0, nodeId: 'node-1' },
		}
		const newOp2: Operation = {
			...oldOp2,
			id: 'new-2',
			timestamp: { wallTime: now, logical: 1, nodeId: 'node-1' },
		}
		const rebaseSpy = vi.fn(async (_ids: string[], _correctedNowMs: number) => ({
			operations: [newOp1, newOp2],
			idMapping: { 'old-1': 'new-1', 'old-2': 'new-2' },
			rebasedCount: 2,
		}))
		const store = createMockStore({
			getNodeId: () => 'node-1',
			rebaseUnsyncedOperations: rebaseSpy,
		})
		setupServerResponder(server, { serverTime: now })
		const emitter = createMockEmitter()
		const engine = new SyncEngine({
			transport: client,
			store,
			config: { url: 'ws://test' },
			emitter,
		})

		await engine.pushOperation(oldOp1)
		await engine.pushOperation(oldOp2)

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 20))

		expect(engine.getState()).toBe('streaming')
		expect(rebaseSpy).toHaveBeenCalledTimes(1)
		expect(rebaseSpy.mock.calls[0]?.[0]).toEqual(['old-1', 'old-2'])
		expect(rebaseSpy.mock.calls[0]?.[1]).toBe(now)
		clock.mockRestore()

		const rebaseEvents = emitter.events.filter((e) => e.type === 'sync:clock-rebase')
		expect(rebaseEvents).toHaveLength(1)
		expect(rebaseEvents[0]).toMatchObject({ rebasedCount: 2, maxSkewMs: future + 1 - now })
		// The bindings follow the rewritten ids (D7).
		expect(emitter.events.filter((e) => e.type === 'sync:operations-rewritten')).toEqual([
			{
				type: 'sync:operations-rewritten',
				reason: 'clock-rebase',
				idMapping: { 'old-1': 'new-1', 'old-2': 'new-2' },
			},
		])

		// Only the re-stamped operation ids ever reached the wire.
		const sentOpIds = client
			.getSentMessages()
			.filter((m): m is OperationBatchMessage => m.type === 'operation-batch')
			.flatMap((m) => m.operations.map((op) => op.id))
		expect(sentOpIds).toContain('new-1')
		expect(sentOpIds).toContain('new-2')
		expect(sentOpIds).not.toContain('old-1')
		expect(sentOpIds).not.toContain('old-2')

		await engine.stop()
	})

	test('the store judges the times of the unsent, with what the server said', async () => {
		const { client, server } = createMemoryTransportPair()
		const now = Date.now()
		const rebaseSpy = vi.fn(async () => ({
			operations: [] as Operation[],
			idMapping: {},
			rebasedCount: 0,
		}))
		const store = createMockStore({
			getNodeId: () => 'node-1',
			rebaseUnsyncedOperations: rebaseSpy,
		})
		setupServerResponder(server, { serverTime: now })
		const engine = new SyncEngine({ transport: client, store, config: { url: 'ws://test' } })

		// The server would accept it. Whether it says the right time only the store knows.
		await engine.pushOperation(futureOp('near-1', 1, now + 10_000))

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 20))

		expect(rebaseSpy).toHaveBeenCalledTimes(1)
		expect(rebaseSpy).toHaveBeenCalledWith(['near-1'], expect.any(Number), {
			serverVector: expect.any(Map),
			sentOpIds: new Set(),
			acceptsThroughMs: now + 60_000,
		})
		expect(engine.getState()).toBe('streaming')
		await engine.stop()
	})

	test('a failing rebase ends the session: nothing is sent under a wrong time', async () => {
		const { client, server } = createMemoryTransportPair()
		const now = Date.now()
		const store = createMockStore({
			getNodeId: () => 'node-1',
			rebaseUnsyncedOperations: vi.fn(async () => {
				throw new Error('disk full')
			}),
		})
		setupServerResponder(server, { serverTime: now })
		const emitter = createMockEmitter()
		const engine = new SyncEngine({
			transport: client,
			store,
			config: { url: 'ws://test' },
			emitter,
		})

		await engine.pushOperation(futureOp('doomed-1', 1, now + 10 * 60_000))

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 20))

		// The retry policy starts the next session; until it works the change stays pending.
		expect(engine.getState()).toBe('disconnected')
		expect(engine.getStatus().pendingOperations).toBe(1)
		expect(client.getSentMessages().some((m) => m.type === 'operation-batch')).toBe(false)
		const failures = emitter.events.filter(
			(e) => e.type === 'store:persistence-error' && e.code === 'CLOCK_REBASE_FAILED',
		)
		expect(failures).toHaveLength(1)
		expect(emitter.events.filter((e) => e.type === 'sync:clock-rebase')).toHaveLength(0)
		await engine.stop()
	})

	test('auto-heals a clock block when a later handshake measures acceptable skew', async () => {
		const { client, server } = createMemoryTransportPair()
		const emitter = createMockEmitter()
		setupServerResponder(server, { serverTime: Date.now() })
		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
			emitter,
		})
		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 10))
		expect(engine.getState()).toBe('streaming')

		// Server rejects a push with INVALID_TIMESTAMP: the durable block engages.
		server.send({
			type: 'error',
			messageId: 'err-1',
			code: 'INVALID_TIMESTAMP',
			message: 'operation timestamp too far in the future',
			retriable: false,
		})
		await new Promise((resolve) => setTimeout(resolve, 10))
		expect(engine.isClockBlocked()).toBe(true)
		expect(engine.getStatus().status).toBe('clock-error')

		// The connection drops; the engine lands in disconnected, block still set.
		await server.disconnect()
		await new Promise((resolve) => setTimeout(resolve, 10))
		expect(engine.getState()).toBe('disconnected')
		expect(engine.isClockBlocked()).toBe(true)

		// Reconnect after the user fixed the clock: acceptable measured skew
		// clears the block automatically, no manual clearClockBlock() needed.
		setupServerResponder(server, { serverTime: Date.now() })
		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 10))
		expect(engine.isClockBlocked()).toBe(false)
		expect(engine.getState()).toBe('streaming')
		await engine.stop()
	})
})

describe('SyncEngine state transitions', () => {
	test('starts in disconnected state', () => {
		const { client } = createMemoryTransportPair()
		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
		})
		expect(engine.getState()).toBe('disconnected')
	})

	test('transitions through full happy path', async () => {
		const { client, server } = createMemoryTransportPair()
		const store = createMockStore()
		setupServerResponder(server)

		const engine = new SyncEngine({
			transport: client,
			store,
			config: { url: 'ws://test' },
		})

		await engine.start()

		// After start() returns, the handshake has been sent.
		// The server auto-responds, so we should reach streaming.
		// Give microtasks a chance to complete
		await new Promise((resolve) => setTimeout(resolve, 10))

		expect(engine.getState()).toBe('streaming')
	})

	test('tolerates duplicate final delta batches without invalid transition', async () => {
		const { client, server } = createMemoryTransportPair()
		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
		})

		server.onMessage((msg) => {
			if (msg.type !== 'handshake') {
				return
			}
			const handshake = msg as HandshakeMessage
			const response: HandshakeResponseMessage = {
				type: 'handshake-response',
				messageId: `resp-${handshake.messageId}`,
				nodeId: 'server-node',
				versionVector: {},
				schemaVersion: handshake.schemaVersion,
				accepted: true,
			}
			server.send(response)

			const finalBatch: OperationBatchMessage = {
				type: 'operation-batch',
				messageId: 'delta-final-1',
				operations: [],
				isFinal: true,
				batchIndex: 0,
				totalBatches: 1,
			}
			server.send(finalBatch)
			server.send({ ...finalBatch, messageId: 'delta-final-2' })
		})

		await expect(engine.start()).resolves.toBeUndefined()
		await new Promise((resolve) => setTimeout(resolve, 10))
		expect(engine.getState()).toBe('streaming')
	})

	test('transitions to error on rejected handshake', async () => {
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server, { accept: false, rejectReason: 'Schema mismatch' })

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 10))

		// After rejection, should end up disconnected (error → disconnected)
		expect(engine.getState()).toBe('disconnected')
	})

	test('blocks sync on SCHEMA_MISMATCH handshake rejection', async () => {
		const { client, server } = createMemoryTransportPair()
		const emitter = createMockEmitter()
		setupServerResponder(server, {
			accept: false,
			rejectReason: 'SCHEMA_MISMATCH: client schema version 99 not in supported range [1, 1]',
		})

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test', schemaVersion: 99 },
			emitter,
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 10))

		expect(engine.getState()).toBe('error')
		expect(engine.isSchemaBlocked()).toBe(true)
		expect(engine.getStatus().status).toBe('schema-mismatch')
		expect(emitter.events.some((e) => e.type === 'sync:schema-mismatch')).toBe(true)
		expect(emitter.events.some((e) => e.type === 'sync:disconnected')).toBe(false)

		engine.clearSchemaBlock()
		expect(engine.getState()).toBe('disconnected')
		expect(engine.isSchemaBlocked()).toBe(false)

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 10))
		expect(engine.isSchemaBlocked()).toBe(true)
		expect(engine.getState()).toBe('error')
	})

	test('a status subscriber driven by events sees a schema block', async () => {
		const { client, server } = createMemoryTransportPair()
		const emitter = createMockEmitter()
		setupServerResponder(server, {
			accept: false,
			rejectReason: 'SCHEMA_MISMATCH: client schema version 99 not in supported range [1, 1]',
		})
		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test', schemaVersion: 99 },
			emitter,
		})
		// What React's useSyncStatus does: re-read the status on sync events.
		const controller = createSyncStatusController({
			syncEngine: engine,
			subscribeSyncStatus: null,
			events: emitter,
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 10))

		expect(controller.getSnapshot().status).toBe('schema-mismatch')
		controller.destroy()
	})

	test('strictHandshake waits for delta batch ACKs before streaming', async () => {
		const { client, server } = createMemoryTransportPair()
		const store = createMockStore()
		const sentBatchIds: string[] = []

		server.onMessage((msg) => {
			if (msg.type === 'handshake') {
				const handshake = msg as HandshakeMessage
				server.send({
					type: 'handshake-response',
					messageId: `resp-${handshake.messageId}`,
					nodeId: 'server-node',
					versionVector: {},
					schemaVersion: 1,
					accepted: true,
				})
				server.send({
					type: 'operation-batch',
					messageId: 'server-delta',
					operations: [],
					isFinal: true,
					batchIndex: 0,
				})
			} else if (msg.type === 'operation-batch') {
				const batch = msg as OperationBatchMessage
				sentBatchIds.push(batch.messageId)
				server.send({
					type: 'acknowledgment',
					messageId: `ack-${batch.messageId}`,
					acknowledgedMessageId: batch.messageId,
					lastSequenceNumber: 0,
				})
			}
		})

		const engine = new SyncEngine({
			transport: client,
			store,
			config: { url: 'ws://test', strictHandshake: true },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 30))

		expect(engine.getState()).toBe('streaming')
		expect(sentBatchIds.length).toBeGreaterThan(0)
	})

	test('sendDelta removes reconciled ops from queue so flush does not resend', async () => {
		const localNodeId = 'test-node'
		const op1 = makeOp('op-1', 1, localNodeId)
		const op2 = makeOp('op-2', 2, localNodeId)
		const vector = new Map<string, number>([[localNodeId, 2]])

		const syncState = {
			loadLastAckedServerVector: async () => new Map<string, number>(),
			saveLastAckedServerVector: async () => {},
			mergeServerVectors: (a: VersionVector, b: VersionVector) => {
				const merged = new Map(a)
				for (const [nodeId, seq] of b) {
					merged.set(nodeId, Math.max(merged.get(nodeId) ?? 0, seq))
				}
				return merged
			},
			getUnsyncedOperations: async () => [op1, op2],
			countUnsyncedOperations: async () => 2,
			loadDeltaCursor: async () => null,
			saveDeltaCursor: async () => {},
		}

		const store = createMockStore({
			getNodeId: () => localNodeId,
			getVersionVector: () => vector,
			getOperationRange: async () => [op1, op2],
		})

		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server)

		const engine = new SyncEngine({
			transport: client,
			store,
			syncState,
			config: { url: 'ws://test' },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 20))

		expect(engine.getState()).toBe('streaming')
		expect(engine.getOutboundQueue().totalPending).toBe(0)
	})

	test('start is idempotent once already connected', async () => {
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server)

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 10))

		await expect(engine.start()).resolves.toBeUndefined()
		expect(engine.getState()).toBe('streaming')
	})

	test('stop brings engine to disconnected', async () => {
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server)

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 10))
		expect(engine.getState()).toBe('streaming')

		await engine.stop()
		expect(engine.getState()).toBe('disconnected')
	})

	test('stop is no-op when already disconnected', async () => {
		const { client } = createMemoryTransportPair()
		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
		})

		await engine.stop() // Should not throw
		expect(engine.getState()).toBe('disconnected')
	})

	test('transport close transitions to disconnected', async () => {
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server)

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 10))
		expect(engine.getState()).toBe('streaming')

		// Simulate server disconnect
		client.simulateDisconnect('server gone')
		expect(engine.getState()).toBe('disconnected')
	})
})

describe('SyncEngine handshake', () => {
	test('sends handshake with correct version vector and schema version', async () => {
		const { client, server } = createMemoryTransportPair()
		const vector: VersionVector = new Map([
			['node-a', 5],
			['node-b', 3],
		])
		const store = createMockStore({
			getVersionVector: () => vector,
			getNodeId: () => 'node-a',
		})

		const serverMsgs: HandshakeMessage[] = []
		server.onMessage((msg) => {
			if (msg.type === 'handshake') {
				serverMsgs.push(msg as HandshakeMessage)
				// Send response to complete the flow
				server.send({
					type: 'handshake-response',
					messageId: 'resp',
					nodeId: 'server',
					versionVector: {},
					schemaVersion: 2,
					accepted: true,
				})
				server.send({
					type: 'operation-batch',
					messageId: 'delta',
					operations: [],
					isFinal: true,
					batchIndex: 0,
				})
			} else if (msg.type === 'operation-batch') {
				server.send({
					type: 'acknowledgment',
					messageId: 'ack',
					acknowledgedMessageId: msg.messageId,
					lastSequenceNumber: 0,
				})
			}
		})

		const engine = new SyncEngine({
			transport: client,
			store,
			config: { url: 'ws://test', schemaVersion: 2 },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 10))

		expect(serverMsgs).toHaveLength(1)
		const firstMsg = serverMsgs[0]
		expect(firstMsg).toBeDefined()
		expect(firstMsg?.nodeId).toBe('node-a')
		expect(firstMsg?.versionVector).toEqual({ 'node-a': 5, 'node-b': 3 })
		expect(firstMsg?.schemaVersion).toBe(2)
		expect(firstMsg?.supportedWireFormats).toEqual(['json'])
	})

	test('negotiates selected wire format from handshake response', async () => {
		const { client, server } = createMemoryTransportPair()
		const serverMsgs: HandshakeMessage[] = []

		server.onMessage((msg) => {
			if (msg.type === 'handshake') {
				serverMsgs.push(msg as HandshakeMessage)
				server.send({
					type: 'handshake-response',
					messageId: 'resp',
					nodeId: 'server',
					versionVector: {},
					schemaVersion: 1,
					accepted: true,
					selectedWireFormat: 'protobuf',
				})
				server.send({
					type: 'operation-batch',
					messageId: 'delta',
					operations: [],
					isFinal: true,
					batchIndex: 0,
				})
			} else if (msg.type === 'operation-batch') {
				server.send({
					type: 'acknowledgment',
					messageId: 'ack',
					acknowledgedMessageId: msg.messageId,
					lastSequenceNumber: 0,
				})
			}
		})

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 10))

		// SYNC-9: protobuf is never advertised, the transports frame with their own serializer.
		expect(serverMsgs[0]?.supportedWireFormats).toEqual(['json'])
	})

	test('sends auth token when auth is provided', async () => {
		const { client, server } = createMemoryTransportPair()
		const serverMsgs: HandshakeMessage[] = []

		server.onMessage((msg) => {
			if (msg.type === 'handshake') {
				serverMsgs.push(msg as HandshakeMessage)
				server.send({
					type: 'handshake-response',
					messageId: 'resp',
					nodeId: 'server',
					versionVector: {},
					schemaVersion: 1,
					accepted: true,
				})
				server.send({
					type: 'operation-batch',
					messageId: 'delta',
					operations: [],
					isFinal: true,
					batchIndex: 0,
				})
			} else if (msg.type === 'operation-batch') {
				server.send({
					type: 'acknowledgment',
					messageId: `ack-${msg.messageId}`,
					acknowledgedMessageId: msg.messageId,
					lastSequenceNumber: 0,
				})
			}
		})

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: {
				url: 'ws://test',
				auth: async () => ({ token: 'my-secret-token' }),
			},
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 10))

		expect(serverMsgs[0]?.authToken).toBe('my-secret-token')
	})
})

describe('SyncEngine delta exchange', () => {
	test('sends local delta operations to server', async () => {
		const { client, server } = createMemoryTransportPair()
		const ops = [makeOp('op-1', 1), makeOp('op-2', 2)]
		const store = createMockStore({
			// These ops are this node's own writes; only own ops are uploaded.
			getNodeId: () => 'node-1',
			getVersionVector: () => new Map([['node-1', 2]]),
			getOperationRange: vi.fn(async () => ops),
		})

		const receivedBatches: OperationBatchMessage[] = []
		server.onMessage((msg) => {
			if (msg.type === 'handshake') {
				server.send({
					type: 'handshake-response',
					messageId: 'resp',
					nodeId: 'server',
					versionVector: {}, // Server has nothing → client sends all
					schemaVersion: 1,
					accepted: true,
				})
				server.send({
					type: 'operation-batch',
					messageId: 'delta',
					operations: [],
					isFinal: true,
					batchIndex: 0,
				})
			} else if (msg.type === 'operation-batch') {
				receivedBatches.push(msg as OperationBatchMessage)
				server.send({
					type: 'acknowledgment',
					messageId: `ack-${msg.messageId}`,
					acknowledgedMessageId: msg.messageId,
					lastSequenceNumber: 0,
				})
			}
		})

		const engine = new SyncEngine({
			transport: client,
			store,
			config: { url: 'ws://test' },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))

		// Should have sent the delta batch with 2 ops
		const opBatches = receivedBatches.filter((b) => b.operations.length > 0)
		expect(opBatches.length).toBeGreaterThanOrEqual(1)
		const totalOps = opBatches.reduce((sum, b) => sum + b.operations.length, 0)
		expect(totalOps).toBe(2)
	})

	test('receives server delta and applies to store', async () => {
		const { client, server } = createMemoryTransportPair()
		const applyFn = vi.fn(async (_op: Operation) => 'applied' as const)
		const store = createMockStore({
			applyRemoteOperation: applyFn,
		})

		const serverOps = [
			makeOp('server-op-1', 1, 'server-node'),
			makeOp('server-op-2', 2, 'server-node'),
		]
		setupServerResponder(server, { serverDelta: serverOps })

		const engine = new SyncEngine({
			transport: client,
			store,
			config: { url: 'ws://test' },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))

		expect(applyFn).toHaveBeenCalledTimes(2)
		expect((applyFn.mock.calls[0]?.[0] as Operation).id).toBe('server-op-1')
		expect((applyFn.mock.calls[1]?.[0] as Operation).id).toBe('server-op-2')
	})

	test('empty delta sends empty final batch', async () => {
		const { client, server } = createMemoryTransportPair()
		const store = createMockStore() // Empty version vector = no ops

		const receivedBatches: OperationBatchMessage[] = []
		server.onMessage((msg) => {
			if (msg.type === 'handshake') {
				server.send({
					type: 'handshake-response',
					messageId: 'resp',
					nodeId: 'server',
					versionVector: {},
					schemaVersion: 1,
					accepted: true,
				})
				server.send({
					type: 'operation-batch',
					messageId: 'delta',
					operations: [],
					isFinal: true,
					batchIndex: 0,
				})
			} else if (msg.type === 'operation-batch') {
				receivedBatches.push(msg as OperationBatchMessage)
				server.send({
					type: 'acknowledgment',
					messageId: `ack-${msg.messageId}`,
					acknowledgedMessageId: msg.messageId,
					lastSequenceNumber: 0,
				})
			}
		})

		const engine = new SyncEngine({
			transport: client,
			store,
			config: { url: 'ws://test' },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))

		// Should have sent at least one empty final batch
		const finalBatches = receivedBatches.filter((b) => b.isFinal)
		expect(finalBatches.length).toBeGreaterThanOrEqual(1)
		expect(engine.getState()).toBe('streaming')
	})

	test('large delta is paginated', async () => {
		const { client, server } = createMemoryTransportPair()
		const manyOps = Array.from({ length: 250 }, (_, i) => makeOp(`op-${i}`, i + 1))
		const store = createMockStore({
			// These ops are this node's own writes; only own ops are uploaded.
			getNodeId: () => 'node-1',
			getVersionVector: () => new Map([['node-1', 250]]),
			getOperationRange: vi.fn(async () => manyOps),
		})

		const receivedBatches: OperationBatchMessage[] = []
		server.onMessage((msg) => {
			if (msg.type === 'handshake') {
				server.send({
					type: 'handshake-response',
					messageId: 'resp',
					nodeId: 'server',
					versionVector: {},
					schemaVersion: 1,
					accepted: true,
				})
				server.send({
					type: 'operation-batch',
					messageId: 'delta',
					operations: [],
					isFinal: true,
					batchIndex: 0,
				})
			} else if (msg.type === 'operation-batch') {
				receivedBatches.push(msg as OperationBatchMessage)
				server.send({
					type: 'acknowledgment',
					messageId: `ack-${msg.messageId}`,
					acknowledgedMessageId: msg.messageId,
					lastSequenceNumber: 0,
				})
			}
		})

		const engine = new SyncEngine({
			transport: client,
			store,
			config: { url: 'ws://test', batchSize: 100 },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))

		// 250 ops / 100 batch size = 3 batches
		const opBatches = receivedBatches.filter((b) => b.operations.length > 0)
		expect(opBatches.length).toBe(3)
		const lastBatch = opBatches[opBatches.length - 1]
		expect(lastBatch?.isFinal).toBe(true)
	})
})

describe('SyncEngine streaming', () => {
	test('pushOperation sends via transport when streaming', async () => {
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server)

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore({ getNodeId: () => 'node-1' }),
			config: { url: 'ws://test' },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))
		expect(engine.getState()).toBe('streaming')

		// Clear previous messages
		client.clearSentMessages()

		await engine.pushOperation(makeOp('new-op', 10))
		await settleUpload()

		// Should have sent the op
		const sent = client.getSentMessages()
		const opBatch = sent.find((m) => m.type === 'operation-batch') as
			| OperationBatchMessage
			| undefined
		expect(opBatch).toBeDefined()
		expect(opBatch?.operations).toHaveLength(1)
		expect(opBatch?.operations[0]?.id).toBe('new-op')
	})

	test("a commit block's operations, pushed together, upload in one batch (RT-69)", async () => {
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server)

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore({ getNodeId: () => 'node-1' }),
			config: { url: 'ws://test' },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))
		expect(engine.getState()).toBe('streaming')
		client.clearSentMessages()

		// A delete and its cascades are published synchronously after one commit.
		const parent = makeOp('parent-delete', 10)
		const pushes = [
			engine.pushOperation(parent),
			engine.pushOperation(makeOp('cascade-1', 11, 'node-1', [parent.id])),
			engine.pushOperation(makeOp('cascade-2', 12, 'node-1', [parent.id])),
		]
		await Promise.all(pushes)
		await settleUpload()

		const batches = client
			.getSentMessages()
			.filter((m) => m.type === 'operation-batch') as OperationBatchMessage[]
		expect(batches.map((b) => b.operations.map((op) => op.id))).toEqual([
			['parent-delete', 'cascade-1', 'cascade-2'],
		])
	})

	test('incoming ops during streaming are applied to store', async () => {
		const { client, server } = createMemoryTransportPair()
		const applyFn = vi.fn(async (_op: Operation) => 'applied' as const)
		const store = createMockStore({ applyRemoteOperation: applyFn })
		setupServerResponder(server)

		const engine = new SyncEngine({
			transport: client,
			store,
			config: { url: 'ws://test' },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))
		expect(engine.getState()).toBe('streaming')

		const serializer = new JsonMessageSerializer()
		const incomingOp = makeOp('remote-new', 5, 'other-node')

		// Server sends a new operation
		server.send({
			type: 'operation-batch',
			messageId: 'stream-1',
			operations: [serializer.encodeOperation(incomingOp)],
			isFinal: true,
			batchIndex: 0,
		})

		await new Promise((resolve) => setTimeout(resolve, 10))

		// The incoming op should be applied
		const applyCalls = applyFn.mock.calls.filter(
			(call) => call[0] && (call[0] as Operation).id === 'remote-new',
		)
		expect(applyCalls).toHaveLength(1)
	})
})

describe('SyncEngine events', () => {
	test('emits sync:connected on successful handshake', async () => {
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server)
		const emitter = createMockEmitter()

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
			emitter,
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 10))

		const connected = emitter.events.find((e) => e.type === 'sync:connected')
		expect(connected).toBeDefined()
	})

	test('emits sync:disconnected on transport close', async () => {
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server)
		const emitter = createMockEmitter()

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
			emitter,
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))

		client.simulateDisconnect('lost connection')

		const disconnected = emitter.events.find((e) => e.type === 'sync:disconnected')
		expect(disconnected).toBeDefined()
	})

	test('returns a stalled outbound batch to the queue and disconnects for reconnect', async () => {
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server, { acknowledgeOperations: false })
		const emitter = createMockEmitter()
		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test', outboundAckTimeoutMs: 20 },
			emitter,
		})

		await engine.start()
		await vi.waitFor(() => expect(engine.getState()).toBe('streaming'))
		await engine.pushOperation(makeOp('stalled', 1, 'test-node'))
		expect(engine.exportDiagnostics().hasInFlightBatch).toBe(true)

		await vi.waitFor(() => {
			const diagnostics = engine.exportDiagnostics()
			expect(diagnostics.state).toBe('disconnected')
			expect(diagnostics.hasInFlightBatch).toBe(false)
			expect(diagnostics.pendingOperations).toBe(1)
		})
		expect(emitter.events.some((event) => event.type === 'sync:disconnected')).toBe(true)
	})

	test('emits sync:sent when operations are sent', async () => {
		const { client, server } = createMemoryTransportPair()
		const ops = [makeOp('op-1', 1)]
		const store = createMockStore({
			// These ops are this node's own writes; only own ops are uploaded.
			getNodeId: () => 'node-1',
			getVersionVector: () => new Map([['node-1', 1]]),
			getOperationRange: vi.fn(async () => ops),
		})
		setupServerResponder(server)
		const emitter = createMockEmitter()

		const engine = new SyncEngine({
			transport: client,
			store,
			config: { url: 'ws://test' },
			emitter,
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))

		const sent = emitter.events.filter((e) => e.type === 'sync:sent')
		expect(sent.length).toBeGreaterThanOrEqual(1)
	})

	test('emits sync:received when operations arrive', async () => {
		const { client, server } = createMemoryTransportPair()
		const serverOps = [makeOp('s-op', 1, 'server-node')]
		setupServerResponder(server, { serverDelta: serverOps })
		const emitter = createMockEmitter()

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
			emitter,
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))

		const received = emitter.events.filter((e) => e.type === 'sync:received')
		expect(received.length).toBeGreaterThanOrEqual(1)
	})
})

describe('SyncEngine status', () => {
	test('reports offline when disconnected', () => {
		const { client } = createMemoryTransportPair()
		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
		})

		const status = engine.getStatus()
		expect(status.status).toBe('offline')
		expect(status.pendingOperations).toBe(0)
		expect(status.lastSyncedAt).toBeNull()
	})

	test('reports reconnecting while a reconnect attempt is in progress', async () => {
		const transport = createDeferredTransport()
		const engine = new SyncEngine({
			transport,
			store: createMockStore(),
			config: { url: 'ws://test' },
		})

		engine.setReconnecting(true)
		const start = engine.start()
		await vi.waitFor(() => expect(engine.getState()).toBe('connecting'))

		const status = engine.getStatus()
		expect(status.status).toBe('reconnecting')
		expect(status.reconnecting).toBe(true)

		transport.resolveConnect()
		await start
	})

	test('reports synced when streaming with empty queue', async () => {
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server)

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))

		const status = engine.getStatus()
		expect(status.status).toBe('synced')
		expect(status.lastSyncedAt).not.toBeNull()
	})

	test('reports the server protocol and flags a protocol-1 server as deprecated', async () => {
		const { client, server } = createMemoryTransportPair()
		// This responder answers without protocolVersion: a protocol-1 (pre-beta.13) server.
		setupServerResponder(server)
		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
		})
		expect(engine.getStatus().serverProtocolVersion).toBeNull()
		expect(engine.getStatus().protocolDeprecated).toBe(false)

		await engine.start()
		await vi.waitFor(() => expect(engine.getStatus().status).toBe('synced'))

		expect(engine.getStatus().serverProtocolVersion).toBe(1)
		expect(engine.getStatus().protocolDeprecated).toBe(true)
	})

	test('reports error after error state', async () => {
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server, { accept: false })

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 10))

		// After rejection, ends up disconnected → offline
		expect(engine.getStatus().status).toBe('offline')
	})
})

describe('SyncEngine scope', () => {
	test('includes syncScope in handshake when scopeMap is configured', async () => {
		const { client, server } = createMemoryTransportPair()
		const store = createMockStore()
		const scopeMap = {
			sales: { orgId: 'org-123', storeId: 'store-456' },
			products: {},
		}

		let receivedHandshake: HandshakeMessage | null = null
		server.onMessage((msg) => {
			if (msg.type === 'handshake') {
				receivedHandshake = msg as HandshakeMessage
				// Respond to complete the flow
				server.send({
					type: 'handshake-response',
					messageId: 'resp-1',
					nodeId: 'server',
					versionVector: {},
					schemaVersion: 1,
					accepted: true,
				})
				server.send({
					type: 'operation-batch',
					messageId: 'delta-1',
					operations: [],
					isFinal: true,
					batchIndex: 0,
				})
			} else if (msg.type === 'operation-batch') {
				server.send({
					type: 'acknowledgment',
					messageId: 'ack-1',
					acknowledgedMessageId: msg.messageId,
					lastSequenceNumber: 0,
				})
			}
		})

		const engine = new SyncEngine({
			transport: client,
			store,
			config: { url: 'ws://test', scopeMap },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 10))

		expect(receivedHandshake).not.toBeNull()
		const handshake = receivedHandshake as unknown as HandshakeMessage
		expect(handshake.syncScope).toEqual(scopeMap)
	})

	test('does not include syncScope when scopeMap is not configured', async () => {
		const { client, server } = createMemoryTransportPair()
		const store = createMockStore()

		let receivedHandshake: HandshakeMessage | null = null
		server.onMessage((msg) => {
			if (msg.type === 'handshake') {
				receivedHandshake = msg as HandshakeMessage
				server.send({
					type: 'handshake-response',
					messageId: 'resp-1',
					nodeId: 'server',
					versionVector: {},
					schemaVersion: 1,
					accepted: true,
				})
				server.send({
					type: 'operation-batch',
					messageId: 'delta-1',
					operations: [],
					isFinal: true,
					batchIndex: 0,
				})
			} else if (msg.type === 'operation-batch') {
				server.send({
					type: 'acknowledgment',
					messageId: 'ack-1',
					acknowledgedMessageId: msg.messageId,
					lastSequenceNumber: 0,
				})
			}
		})

		const engine = new SyncEngine({
			transport: client,
			store,
			config: { url: 'ws://test' },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 10))

		expect(receivedHandshake).not.toBeNull()
		const handshake = receivedHandshake as unknown as HandshakeMessage
		expect(handshake.syncScope).toBeUndefined()
	})

	test('pushOperation skips out-of-scope operations', async () => {
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server)

		const scopeMap = { todos: { userId: 'user-1' } }
		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test', scopeMap },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))
		expect(engine.getState()).toBe('streaming')

		client.clearSentMessages()

		// Push an out-of-scope op (data has no userId field => no match for userId scope)
		await engine.pushOperation(makeOp('out-of-scope', 10, 'node-1'))

		// Should NOT have been sent
		const sent = client.getSentMessages()
		const opBatch = sent.find((m) => m.type === 'operation-batch') as
			| OperationBatchMessage
			| undefined
		expect(opBatch).toBeUndefined()
	})

	test('pushOperation sends in-scope operations', async () => {
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server)

		const scopeMap = { todos: { userId: 'user-1' } }
		const engine = new SyncEngine({
			transport: client,
			store: createMockStore({ getNodeId: () => 'node-1' }),
			config: { url: 'ws://test', scopeMap },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))
		expect(engine.getState()).toBe('streaming')

		client.clearSentMessages()

		// Push an in-scope op
		const inScopeOp: Operation = {
			...makeOp('in-scope', 10),
			data: { userId: 'user-1', title: 'Test' },
		}
		await engine.pushOperation(inScopeOp)
		await settleUpload()

		const sent = client.getSentMessages()
		const opBatch = sent.find((m) => m.type === 'operation-batch') as
			| OperationBatchMessage
			| undefined
		expect(opBatch).toBeDefined()
		expect(opBatch?.operations).toHaveLength(1)
	})

	// Inverted for SYNC-2: this test encoded the bug. The client judged delivered operations
	// against its own scope and silently dropped them (a reader with a read-only downlink
	// lost every announcement, and the watermark moved past them). The server enforces the
	// downlink scope; the client applies what it delivered.
	test('applies every delivered operation; the server, not the client, enforces scope (SYNC-2)', async () => {
		const { client, server } = createMemoryTransportPair()
		const applyFn = vi.fn(async (_op: Operation) => 'applied' as const)
		const store = createMockStore({ applyRemoteOperation: applyFn })

		const scopeMap = { todos: { userId: 'user-1' } }

		// Server responds to handshake with the scope
		server.onMessage((msg) => {
			if (msg.type === 'handshake') {
				server.send({
					type: 'handshake-response',
					messageId: 'resp',
					nodeId: 'server',
					versionVector: {},
					schemaVersion: 1,
					accepted: true,
					acceptedScope: scopeMap,
				})
				server.send({
					type: 'operation-batch',
					messageId: 'delta',
					operations: [],
					isFinal: true,
					batchIndex: 0,
				})
			} else if (msg.type === 'operation-batch') {
				server.send({
					type: 'acknowledgment',
					messageId: `ack-${msg.messageId}`,
					acknowledgedMessageId: msg.messageId,
					lastSequenceNumber: 0,
				})
			}
		})

		const engine = new SyncEngine({
			transport: client,
			store,
			config: { url: 'ws://test', scopeMap },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))
		expect(engine.getState()).toBe('streaming')

		const serializer = new JsonMessageSerializer()

		// Server sends ops: one in scope, one out of scope
		const inScopeOp: Operation = {
			...makeOp('in', 1, 'server-node'),
			data: { userId: 'user-1', title: 'Mine' },
		}
		const outOfScopeOp: Operation = {
			...makeOp('out', 2, 'server-node'),
			data: { userId: 'user-2', title: 'Not mine' },
		}

		server.send({
			type: 'operation-batch',
			messageId: 'stream-1',
			operations: [serializer.encodeOperation(inScopeOp), serializer.encodeOperation(outOfScopeOp)],
			isFinal: true,
			batchIndex: 0,
		})

		await new Promise((resolve) => setTimeout(resolve, 10))

		// Both are applied: nothing delivered is silently dropped.
		const appliedOps = applyFn.mock.calls.map((call) => (call[0] as Operation).id)
		expect(appliedOps).toContain('in')
		expect(appliedOps).toContain('out')
	})

	test('applies authorization retractions and acknowledges only after local removal', async () => {
		const { client, server } = createMemoryTransportPair()
		const applyScopeRetraction = vi.fn(async () => {})
		const store = createMockStore({ applyScopeRetraction })
		setupServerResponder(server)
		const engine = new SyncEngine({
			transport: client,
			store,
			config: { url: 'ws://test', scopeExit: 'retract' },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))
		client.clearSentMessages()
		server.send({
			type: 'operation-batch',
			messageId: 'retract-1',
			operations: [],
			retractions: [{ collection: 'todos', recordId: 'record-1' }],
			isFinal: true,
			batchIndex: 0,
			baseDeliverySequence: 0,
			maxDeliverySequence: 1,
		})

		await vi.waitFor(() =>
			expect(applyScopeRetraction).toHaveBeenCalledWith('todos', 'record-1', undefined, {
				isCurrent: expect.any(Function),
				pending: expect.any(Function),
			}),
		)
		expect(
			client
				.getSentMessages()
				.some(
					(message) =>
						message.type === 'acknowledgment' && message.acknowledgedMessageId === 'retract-1',
				),
		).toBe(true)
	})

	describe('retractions apply at their stream position within a batch', () => {
		const serializer = new JsonMessageSerializer()
		const update = (id: string, recordId: string, seq: number): Operation => ({
			...makeOp(id, seq),
			type: 'update',
			recordId,
			data: { title: id },
			previousData: { title: 'before' },
		})

		async function deliver(
			batch: Pick<OperationBatchMessage, 'operations' | 'retractions'>,
			options: { failRetraction?: boolean } = {},
		): Promise<{ steps: string[]; acked: boolean; client: MemoryTransport }> {
			const { client, server } = createMemoryTransportPair()
			const steps: string[] = []
			const store = createMockStore({
				applyRemoteOperation: vi.fn(async (op: Operation) => {
					steps.push(`apply:${op.recordId}`)
					return 'applied' as const
				}),
				applyScopeRetraction: vi.fn(async (_collection: string, recordId: string) => {
					if (options.failRetraction) throw new Error('busy')
					steps.push(`retract:${recordId}`)
				}),
			})
			setupServerResponder(server)
			const engine = new SyncEngine({
				transport: client,
				store,
				config: { url: 'ws://test', scopeExit: 'retract' },
			})
			await engine.start()
			await new Promise((resolve) => setTimeout(resolve, 50))
			client.clearSentMessages()
			server.send({
				type: 'operation-batch',
				messageId: 'ordered-1',
				...batch,
				isFinal: true,
				batchIndex: 0,
				baseDeliverySequence: 0,
				maxDeliverySequence: 5,
			})
			await vi.waitFor(() =>
				expect(steps.length).toBe(
					batch.operations.length + (options.failRetraction ? 0 : (batch.retractions?.length ?? 0)),
				),
			)
			await new Promise((resolve) => setTimeout(resolve, 10))
			const acked = client
				.getSentMessages()
				.some(
					(message) =>
						message.type === 'acknowledgment' && message.acknowledgedMessageId === 'ordered-1',
				)
			await engine.stop()
			return { steps, acked, client }
		}

		test('a record inserted and moved out of scope in one batch is retracted after its insert', async () => {
			const insert = { ...makeOp('ins', 1), recordId: 'moved' }
			const other = makeOp('other', 2)
			const { steps, acked } = await deliver({
				operations: [serializer.encodeOperation(insert), serializer.encodeOperation(other)],
				retractions: [{ collection: 'todos', recordId: 'moved', afterOperations: 1 }],
			})
			expect(steps).toEqual(['apply:moved', 'retract:moved', 'apply:rec-other'])
			expect(acked).toBe(true)
		})

		test('a record retracted and re-entering in one batch is retracted before its entry', async () => {
			const reentry = { ...makeOp('entry', 3), recordId: 'back' }
			const { steps } = await deliver({
				operations: [
					serializer.encodeOperation(update('u1', 'back', 1)),
					serializer.encodeOperation(reentry),
				],
				retractions: [{ collection: 'todos', recordId: 'back', afterOperations: 1 }],
			})
			expect(steps).toEqual(['apply:back', 'retract:back', 'apply:back'])
		})

		test('retractions after the last operation, out of order on the wire, apply in stream order', async () => {
			const { steps } = await deliver({
				operations: [
					serializer.encodeOperation({ ...makeOp('a', 1), recordId: 'a' }),
					serializer.encodeOperation({ ...makeOp('b', 2), recordId: 'b' }),
				],
				retractions: [
					{ collection: 'todos', recordId: 'b', afterOperations: 2 },
					{ collection: 'todos', recordId: 'a', afterOperations: 1 },
					// Out of range: clamped to the end of the batch, never skipped.
					{ collection: 'todos', recordId: 'z', afterOperations: 99 },
				],
			})
			expect(steps).toEqual(['apply:a', 'retract:a', 'apply:b', 'retract:b', 'retract:z'])
		})

		test('a retraction without a position (an older server) applies before the operations', async () => {
			const { steps } = await deliver({
				operations: [serializer.encodeOperation({ ...makeOp('a', 1), recordId: 'a' })],
				retractions: [{ collection: 'todos', recordId: 'gone' }],
			})
			expect(steps).toEqual(['retract:gone', 'apply:a'])
		})

		test('a failed positioned retraction is not acknowledged (the batch is re-sent)', async () => {
			const { acked } = await deliver(
				{
					operations: [serializer.encodeOperation({ ...makeOp('a', 1), recordId: 'a' })],
					retractions: [{ collection: 'todos', recordId: 'a', afterOperations: 1 }],
				},
				{ failRetraction: true },
			)
			expect(acked).toBe(false)
		})
	})

	test('delivery positions of operations and retractions reach the store', async () => {
		const serializer = new JsonMessageSerializer()
		const { client, server } = createMemoryTransportPair()
		const noted: Array<{ id: string; position: number | undefined; replay: boolean }> = []
		const retracted: Array<{ recordId: string; position: number | undefined }> = []
		const store = createMockStore({
			noteDeliveryPosition: vi.fn(
				(id: string, at: { position?: number; replay: boolean } | null) => {
					if (at) noted.push({ id, position: at.position, replay: at.replay })
				},
			),
			applyScopeRetraction: vi.fn(async (_c: string, recordId: string, position?: number) => {
				retracted.push({ recordId, position })
			}),
		})
		setupServerResponder(server)
		const engine = new SyncEngine({
			transport: client,
			store,
			config: { url: 'ws://test', scopeExit: 'retract' },
		})
		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))
		const insert = { ...makeOp('pos-a', 1), recordId: 'a' }
		server.send({
			type: 'operation-batch',
			messageId: 'positioned-1',
			operations: [serializer.encodeOperation(insert)],
			operationSequences: [3],
			retractions: [
				{ collection: 'todos', recordId: 'a', afterOperations: 1, deliverySequence: 4 },
			],
			isFinal: true,
			batchIndex: 0,
			baseDeliverySequence: 0,
			maxDeliverySequence: 4,
		})
		await vi.waitFor(() => expect(retracted).toHaveLength(1))
		expect(noted).toContainEqual({ id: insert.id, position: 3, replay: false })
		expect(retracted).toEqual([{ recordId: 'a', position: 4 }])
		await engine.stop()
	})

	test('the handshake declares ordered retractions', async () => {
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server)
		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
		})
		await engine.start()
		const handshake = client
			.getSentMessages()
			.find((message): message is HandshakeMessage => message.type === 'handshake')
		expect(handshake?.orderedRetractions).toBe(true)
		await engine.stop()
	})

	test('accepted scope from handshake response overrides client scope', async () => {
		const { client, server } = createMemoryTransportPair()
		const store = createMockStore()

		// Client requests broad scope, server narrows it
		const clientScope = { todos: { orgId: 'org-1' } }
		const serverScope = { todos: { orgId: 'org-1', userId: 'user-1' } }

		server.onMessage((msg) => {
			if (msg.type === 'handshake') {
				server.send({
					type: 'handshake-response',
					messageId: 'resp',
					nodeId: 'server',
					versionVector: {},
					schemaVersion: 1,
					accepted: true,
					acceptedScope: serverScope,
				})
				server.send({
					type: 'operation-batch',
					messageId: 'delta',
					operations: [],
					isFinal: true,
					batchIndex: 0,
				})
			} else if (msg.type === 'operation-batch') {
				server.send({
					type: 'acknowledgment',
					messageId: `ack-${msg.messageId}`,
					acknowledgedMessageId: msg.messageId,
					lastSequenceNumber: 0,
				})
			}
		})

		const engine = new SyncEngine({
			transport: client,
			store,
			config: { url: 'ws://test', scopeMap: clientScope },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))

		// Active scope should now be the server's narrower scope
		expect(engine.getActiveScope()).toEqual(serverScope)
	})

	test('delta only sends in-scope operations', async () => {
		const { client, server } = createMemoryTransportPair()

		const scopeMap = { todos: { userId: 'user-1' } }

		// Store has ops from different users
		const inScopeOp: Operation = {
			...makeOp('in', 1),
			data: { userId: 'user-1', title: 'Mine' },
		}
		const outOfScopeOp: Operation = {
			...makeOp('out', 2),
			data: { userId: 'user-2', title: 'Not mine' },
		}

		const store = createMockStore({
			// These ops are this node's own writes; only own ops are uploaded.
			getNodeId: () => 'node-1',
			getVersionVector: () => new Map([['node-1', 2]]),
			getOperationRange: vi.fn(async () => [inScopeOp, outOfScopeOp]),
		})

		const receivedBatches: OperationBatchMessage[] = []
		server.onMessage((msg) => {
			if (msg.type === 'handshake') {
				server.send({
					type: 'handshake-response',
					messageId: 'resp',
					nodeId: 'server',
					versionVector: {},
					schemaVersion: 1,
					accepted: true,
				})
				server.send({
					type: 'operation-batch',
					messageId: 'delta',
					operations: [],
					isFinal: true,
					batchIndex: 0,
				})
			} else if (msg.type === 'operation-batch') {
				receivedBatches.push(msg as OperationBatchMessage)
				server.send({
					type: 'acknowledgment',
					messageId: `ack-${msg.messageId}`,
					acknowledgedMessageId: msg.messageId,
					lastSequenceNumber: 0,
				})
			}
		})

		const engine = new SyncEngine({
			transport: client,
			store,
			config: { url: 'ws://test', scopeMap },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))

		// Only the in-scope op should have been sent
		const allSentOps = receivedBatches.flatMap((b) => b.operations)
		expect(allSentOps).toHaveLength(1)
		expect(allSentOps[0]?.id).toBe('in')
	})

	test('updateScope changes the active scope for future operations', () => {
		const { client } = createMemoryTransportPair()

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test', scopeMap: { todos: { userId: 'user-1' } } },
		})

		expect(engine.getActiveScope()).toEqual({ todos: { userId: 'user-1' } })

		// Update scope
		engine.updateScope({ todos: { userId: 'user-2' } })
		expect(engine.getActiveScope()).toEqual({ todos: { userId: 'user-2' } })

		// Can also clear scope
		engine.updateScope(undefined)
		expect(engine.getActiveScope()).toBeUndefined()
	})

	test('pushOperation uses updated scope after updateScope', async () => {
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server)

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore({ getNodeId: () => 'node-1' }),
			config: { url: 'ws://test', scopeMap: { todos: { userId: 'user-1' } } },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))
		expect(engine.getState()).toBe('streaming')

		// Op for user-2 should be skipped with current scope
		const user2Op: Operation = {
			...makeOp('user2-op', 10),
			data: { userId: 'user-2', title: 'Test' },
		}

		client.clearSentMessages()
		await engine.pushOperation(user2Op)
		await settleUpload()
		let sent = client.getSentMessages()
		expect(sent.filter((m) => m.type === 'operation-batch')).toHaveLength(0)

		// Update scope to user-2
		engine.updateScope({ todos: { userId: 'user-2' } })

		// Now user-2 op should be sent
		await engine.pushOperation(user2Op)
		await settleUpload()
		sent = client.getSentMessages()
		expect(sent.filter((m) => m.type === 'operation-batch')).toHaveLength(1)
	})

	test('no scope means all operations are in scope', async () => {
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server)

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore({ getNodeId: () => 'node-1' }),
			config: { url: 'ws://test' },
			// No scopeMap — all ops should pass through
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))
		expect(engine.getState()).toBe('streaming')

		client.clearSentMessages()
		await engine.pushOperation(makeOp('any-op', 10))
		await settleUpload()

		const sent = client.getSentMessages()
		const opBatch = sent.find((m) => m.type === 'operation-batch') as
			| OperationBatchMessage
			| undefined
		expect(opBatch).toBeDefined()
	})
})

describe('SyncEngine enhanced status', () => {
	test('getStatus includes new fields with defaults', () => {
		const { client } = createMemoryTransportPair()
		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
		})

		const status = engine.getStatus()
		expect(status.lastSuccessfulPush).toBeNull()
		expect(status.lastSuccessfulPull).toBeNull()
		expect(status.conflicts).toBe(0)
	})

	test('lastSuccessfulPull updates when operations are received', async () => {
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server)

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))
		expect(engine.getState()).toBe('streaming')

		// Before receiving any ops, lastSuccessfulPull should be null
		// (initial handshake may or may not have ops)
		const beforePull = engine.getStatus().lastSuccessfulPull

		// Server sends ops
		const serializer = new JsonMessageSerializer()
		server.send({
			type: 'operation-batch',
			messageId: 'pull-1',
			operations: [serializer.encodeOperation(makeOp('pull-op', 5, 'other'))],
			isFinal: true,
			batchIndex: 0,
		})

		await new Promise((resolve) => setTimeout(resolve, 10))

		const afterPull = engine.getStatus().lastSuccessfulPull
		expect(afterPull).not.toBeNull()
		expect(afterPull).toBeGreaterThanOrEqual(beforePull ?? 0)
	})

	test('lastSuccessfulPush updates when acknowledgment is received', async () => {
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server)

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore({ getNodeId: () => 'node-1' }),
			config: { url: 'ws://test' },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))
		expect(engine.getState()).toBe('streaming')

		// Push an op and wait for ack
		await engine.pushOperation(makeOp('push-op', 10))

		// Server acknowledges
		await new Promise((resolve) => setTimeout(resolve, 10))

		// The ack handler should update lastSuccessfulPush
		// (if server responder acknowledges operation batches)
		const status = engine.getStatus()
		// lastSuccessfulPush is set on ack - if no ack response comes it stays null
		// The setupServerResponder acknowledges operation batches, so this should be set
		expect(status.lastSuccessfulPush).not.toBeNull()
	})

	test('recordConflict increments conflict count', () => {
		const { client } = createMemoryTransportPair()
		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
		})

		expect(engine.getStatus().conflicts).toBe(0)
		engine.recordConflict()
		expect(engine.getStatus().conflicts).toBe(1)
		engine.recordConflict()
		engine.recordConflict()
		expect(engine.getStatus().conflicts).toBe(3)
	})

	test('exportDiagnostics returns comprehensive snapshot', async () => {
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server)

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test', schemaVersion: 2 },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))

		const diag = engine.exportDiagnostics()
		expect(diag.state).toBe('streaming')
		expect(diag.status.status).toBe('synced')
		expect(diag.nodeId).toBe('test-node')
		expect(diag.url).toBe('ws://test')
		expect(diag.schemaVersion).toBe(2)
		expect(diag.timestamp).toBeGreaterThan(0)
		expect(diag.hasInFlightBatch).toBe(false)
		expect(diag.reconnecting).toBe(false)
		expect(typeof diag.pendingOperations).toBe('number')
		expect(typeof diag.conflicts).toBe('number')
	})

	test('retryNow starts engine when disconnected', async () => {
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server)

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
		})

		expect(engine.getState()).toBe('disconnected')

		await engine.retryNow()
		await new Promise((resolve) => setTimeout(resolve, 50))

		expect(engine.getState()).toBe('streaming')
	})

	test('retryNow is a no-op when already connected', async () => {
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server)

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))
		expect(engine.getState()).toBe('streaming')

		// Should not throw
		await engine.retryNow()
		expect(engine.getState()).toBe('streaming')
	})

	test('reconnect refreshes an active transport session', async () => {
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server)

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
		})

		await engine.start()
		await vi.waitFor(() => expect(engine.getState()).toBe('streaming'))

		await engine.reconnect()
		await vi.waitFor(() => expect(engine.getState()).toBe('streaming'))
	})
})

/**
 * Accept the handshake with an empty server delta, ack every client batch, and
 * collect the ids of every operation the client uploads.
 */
function respondAndCollectUploads(server: MemoryTransport): string[] {
	const uploaded: string[] = []
	const serializer = new JsonMessageSerializer()
	server.onMessage((msg) => {
		if (msg.type === 'handshake') {
			server.send({
				type: 'handshake-response',
				messageId: 'resp',
				nodeId: 'server',
				versionVector: {},
				schemaVersion: 1,
				accepted: true,
			})
			server.send({
				type: 'operation-batch',
				messageId: 'delta',
				operations: [],
				isFinal: true,
				batchIndex: 0,
			})
		} else if (msg.type === 'operation-batch') {
			for (const encoded of (msg as OperationBatchMessage).operations) {
				uploaded.push(serializer.decodeOperation(encoded).id)
			}
			server.send({
				type: 'acknowledgment',
				messageId: `ack-${msg.messageId}`,
				acknowledgedMessageId: msg.messageId,
				lastSequenceNumber: 0,
			})
		}
	})
	return uploaded
}

describe('SyncEngine query subsets', () => {
	// SYNC-1: query subsets narrow the DOWNLINK only. An own edit that moves a record
	// out of a reactive query's view must still be uploaded. (This test previously
	// asserted the opposite, which was the bug.)
	test('pushOperation uploads own ops even when they leave registered query subsets', async () => {
		const { client } = createMemoryTransportPair()
		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
		})

		engine.registerQuerySubset({ collection: 'todos', where: { completed: false } })

		await engine.pushOperation({
			...makeOp('done', 1),
			type: 'update',
			data: { completed: true },
			previousData: { completed: false, title: 'Op done' },
		})

		expect(engine.getOutboundQueue().totalPending).toBe(1)

		await engine.pushOperation({
			...makeOp('active', 2),
			type: 'update',
			data: { completed: false },
			previousData: { completed: true, title: 'Op active' },
		})

		expect(engine.getOutboundQueue().totalPending).toBe(2)
	})

	test('delta upload ignores query subsets and still honours the uplink scope', async () => {
		const { client, server } = createMemoryTransportPair()
		const leaving: Operation = {
			...makeOp('leaving', 1, 'test-node'),
			type: 'update',
			data: { completed: true },
			previousData: { completed: false },
		}
		const foreignUser: Operation = {
			...makeOp('foreign', 2, 'test-node'),
			data: { userId: 'user-2', title: 'x' },
		}
		const store = createMockStore({
			getVersionVector: () => new Map([['test-node', 2]]),
			getOperationRange: vi.fn(async () => [leaving, foreignUser]),
			readRecordFields: vi.fn(async (_c: string, recordId: string) =>
				recordId === leaving.recordId ? { userId: 'user-1', completed: true } : null,
			),
		})
		const uploaded = respondAndCollectUploads(server)

		const engine = new SyncEngine({
			transport: client,
			store,
			config: { url: 'ws://test', scopeMap: { todos: { userId: 'user-1' } } },
		})
		engine.registerQuerySubset({ collection: 'todos', where: { completed: false } })
		await engine.start()
		await vi.waitFor(() => expect(engine.getState()).toBe('streaming'))

		expect(uploaded).toContain('leaving')
		expect(uploaded).not.toContain('foreign')
	})

	test('handshake includes active syncQueries', async () => {
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server)

		let capturedHandshake: HandshakeMessage | null = null
		server.onMessage((msg) => {
			if (msg.type === 'handshake') {
				capturedHandshake = msg as HandshakeMessage
			}
		})

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
		})

		engine.registerQuerySubset({ collection: 'todos', where: { completed: false } })
		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))

		expect(capturedHandshake).not.toBeNull()
		const handshake = capturedHandshake as unknown as HandshakeMessage
		expect(handshake.syncQueries).toEqual([{ collection: 'todos', where: { completed: false } }])
	})
})

describe('SyncEngine query-subset reconnect', () => {
	type Reconnecting = { reconnectForQuerySubsets: () => Promise<void> }

	test('a subset registered before the handshake is already in it: no reconnect follows', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
		try {
			const { client, server } = createMemoryTransportPair()
			setupServerResponder(server)
			const engine = new SyncEngine({
				transport: client,
				store: createMockStore(),
				config: { url: 'ws://test' },
			})
			const reconnect = vi.spyOn(engine as unknown as Reconnecting, 'reconnectForQuerySubsets')
			// Armed while disconnected, as when the app subscribes while the store is opening.
			engine.registerQuerySubset({ collection: 'todos', where: { completed: false } })
			await engine.start()
			await vi.waitFor(() => expect(engine.getState()).toBe('streaming'))
			await vi.advanceTimersByTimeAsync(2000)
			expect(reconnect).not.toHaveBeenCalled()
			await engine.stop()
		} finally {
			vi.useRealTimers()
		}
	})

	test('a subset registered and removed again before the debounce fires changes nothing: no reconnect', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
		try {
			const { client, server } = createMemoryTransportPair()
			setupServerResponder(server)
			const engine = new SyncEngine({
				transport: client,
				store: createMockStore(),
				config: { url: 'ws://test' },
			})
			const reconnect = vi.spyOn(engine as unknown as Reconnecting, 'reconnectForQuerySubsets')
			await engine.start()
			await vi.waitFor(() => expect(engine.getState()).toBe('streaming'))
			const release = engine.registerQuerySubset({ collection: 'todos', where: { done: false } })
			release()
			await vi.advanceTimersByTimeAsync(2000)
			expect(reconnect).not.toHaveBeenCalled()
			await engine.stop()
		} finally {
			vi.useRealTimers()
		}
	})

	test('a subset registered while a reconnect is under way is in the new handshake: no second reconnect', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
		try {
			const { client, server } = createMemoryTransportPair()
			setupServerResponder(server)
			const engine = new SyncEngine({
				transport: client,
				store: createMockStore(),
				config: { url: 'ws://test' },
			})
			const reconnect = vi.spyOn(engine as unknown as Reconnecting, 'reconnectForQuerySubsets')
			await engine.start()
			await vi.waitFor(() => expect(engine.getState()).toBe('streaming'))
			const running = engine.reconnect()
			engine.registerQuerySubset({ collection: 'todos', where: { done: false } })
			await running
			await vi.waitFor(() => expect(engine.getState()).toBe('streaming'))
			await vi.advanceTimersByTimeAsync(2000)
			expect(reconnect).not.toHaveBeenCalled()
			await engine.stop()
		} finally {
			vi.useRealTimers()
		}
	})

	test('a subset registered while the handshake is being prepared is carried by it: no reconnect', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
		try {
			const { client, server } = createMemoryTransportPair()
			setupServerResponder(server)
			let release: (nodes: []) => void = () => {}
			let probing: () => void = () => {}
			const probeStarted = new Promise<void>((resolve) => {
				probing = resolve
			})
			const slowNodes = new Promise<[]>((resolve) => {
				release = resolve
			})
			const syncState = {
				loadLastAckedServerVector: async () => new Map<string, number>(),
				saveLastAckedServerVector: async () => {},
				mergeServerVectors: (a: Map<string, number>, b: Map<string, number>) =>
					new Map([...a, ...b]),
				countUnsyncedOperations: async () => 0,
				getUnsyncedOperations: async () => [],
				listLocalNodes: () => {
					// Only the handshake's own probe waits; node selection before it does not.
					if (engine.getState() !== 'handshaking') return Promise.resolve([])
					probing()
					return slowNodes
				},
			} as unknown as SyncStatePersistence
			const engine: SyncEngine = new SyncEngine({
				transport: client,
				store: createMockStore(),
				config: { url: 'ws://test' },
				syncState,
			})
			const reconnect = vi.spyOn(engine as unknown as Reconnecting, 'reconnectForQuerySubsets')
			const starting = engine.start()
			await probeStarted
			engine.registerQuerySubset({ collection: 'todos', where: { done: false } })
			// The debounce fires while the handshake still waits for its probe.
			await vi.advanceTimersByTimeAsync(2000)
			release([])
			await starting
			await vi.waitFor(() => expect(engine.getState()).toBe('streaming'))
			await vi.advanceTimersByTimeAsync(2000)
			expect(reconnect).not.toHaveBeenCalled()
			await engine.stop()
		} finally {
			vi.useRealTimers()
		}
	})

	test('a subset registered while a LATER session prepares its handshake is carried by it (the old key is forgotten)', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
		try {
			const { client, server } = createMemoryTransportPair()
			setupServerResponder(server)
			let slow = false
			let release: (nodes: []) => void = () => {}
			let probing: () => void = () => {}
			const probeStarted = new Promise<void>((resolve) => {
				probing = resolve
			})
			const slowNodes = new Promise<[]>((resolve) => {
				release = resolve
			})
			const syncState = {
				loadLastAckedServerVector: async () => new Map<string, number>(),
				saveLastAckedServerVector: async () => {},
				mergeServerVectors: (a: Map<string, number>, b: Map<string, number>) =>
					new Map([...a, ...b]),
				countUnsyncedOperations: async () => 0,
				getUnsyncedOperations: async () => [],
				listLocalNodes: () => {
					if (!slow || engine.getState() !== 'handshaking') return Promise.resolve([])
					probing()
					return slowNodes
				},
			} as unknown as SyncStatePersistence
			const engine: SyncEngine = new SyncEngine({
				transport: client,
				store: createMockStore(),
				config: { url: 'ws://test' },
				syncState,
			})
			const reconnect = vi.spyOn(engine as unknown as Reconnecting, 'reconnectForQuerySubsets')
			// A first session sent its handshake with no subsets: that is the stale key.
			await engine.start()
			await vi.waitFor(() => expect(engine.getState()).toBe('streaming'))
			slow = true
			const second = engine.reconnect()
			await probeStarted
			engine.registerQuerySubset({ collection: 'todos', where: { done: false } })
			// The debounce fires while the second handshake still waits for its probe.
			await vi.advanceTimersByTimeAsync(2000)
			release([])
			await second
			await vi.waitFor(() => expect(engine.getState()).toBe('streaming'))
			await vi.advanceTimersByTimeAsync(2000)
			expect(reconnect).not.toHaveBeenCalled()
			await engine.stop()
		} finally {
			vi.useRealTimers()
		}
	})

	test('a subset registered after the handshake went out still reconnects', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
		try {
			const { client, server } = createMemoryTransportPair()
			setupServerResponder(server)
			const engine = new SyncEngine({
				transport: client,
				store: createMockStore(),
				config: { url: 'ws://test' },
			})
			const reconnect = vi
				.spyOn(engine as unknown as Reconnecting, 'reconnectForQuerySubsets')
				.mockResolvedValue(undefined)
			await engine.start()
			await vi.waitFor(() => expect(engine.getState()).toBe('streaming'))
			engine.registerQuerySubset({ collection: 'todos', where: { completed: false } })
			await vi.advanceTimersByTimeAsync(2000)
			expect(reconnect).toHaveBeenCalledTimes(1)
			await engine.stop()
		} finally {
			vi.useRealTimers()
		}
	})
})

describe('SyncEngine upload selection (S1 stopgap)', () => {
	test('an own op on a synced collection outside the uplink scope is recorded and surfaced, not silently kept', async () => {
		const { client } = createMemoryTransportPair()
		const emitter = createMockEmitter()
		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test', scopeMap: { todos: { userId: 'user-1' } } },
			emitter,
		})

		const op: Operation = { ...makeOp('foreign', 1), data: { userId: 'user-2', title: 'x' } }
		await engine.pushOperation(op)

		expect(engine.getOutboundQueue().totalPending).toBe(0)
		const rejected = await engine.getRejectedOperations()
		expect(rejected).toHaveLength(1)
		expect(rejected[0]).toMatchObject({
			operationId: 'foreign',
			code: 'OUT_OF_UPLINK_SCOPE',
			retriable: false,
		})
		expect(emitter.events).toContainEqual(
			expect.objectContaining({
				type: 'sync:operation-rejected',
				operationId: 'foreign',
				code: 'OUT_OF_UPLINK_SCOPE',
			}),
		)
	})

	test('RT-89: without a scope map, a schema-synced collection the grant omits is surfaced', async () => {
		const { client } = createMemoryTransportPair()
		const emitter = createMockEmitter()
		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test', syncedCollections: ['notes'] },
			emitter,
		})
		// What the handshake leaves when the server's grant names another collection only.
		;(engine as unknown as { activeUplinkScope: Record<string, unknown> }).activeUplinkScope = {
			other: {},
		}

		await engine.pushOperation({ ...makeOp('note-1', 1), collection: 'notes' })
		await engine.pushOperation({ ...makeOp('draft-1', 2), collection: 'drafts' })

		expect(engine.getOutboundQueue().totalPending).toBe(0)
		const rejected = await engine.getRejectedOperations()
		// The synced collection is refused visibly; the schema's local-only one stays quiet.
		expect(rejected.map((r) => [r.operationId, r.code])).toEqual([
			['note-1', 'OUT_OF_UPLINK_SCOPE'],
		])
	})

	test('an op on a local-only collection (absent from every scope) stays local without a rejection', async () => {
		const { client } = createMemoryTransportPair()
		const emitter = createMockEmitter()
		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test', scopeMap: { todos: { userId: 'user-1' } } },
			emitter,
		})

		await engine.pushOperation({ ...makeOp('draft', 1), collection: 'drafts' })

		expect(engine.getOutboundQueue().totalPending).toBe(0)
		expect(await engine.getRejectedOperations()).toHaveLength(0)
		expect(emitter.events.some((e) => e.type === 'sync:operation-rejected')).toBe(false)
	})

	test("delta upload sends only this node's own operations, never relayed ones", async () => {
		const { client, server } = createMemoryTransportPair()
		const own = makeOp('own-1', 1, 'test-node')
		const relayed = makeOp('relayed-1', 1, 'other-node')
		const getOperationRange = vi.fn(async (nodeId: string) =>
			nodeId === 'test-node' ? [own] : [relayed],
		)
		const store = createMockStore({
			getVersionVector: () =>
				new Map([
					['test-node', 1],
					['other-node', 1],
				]),
			getOperationRange,
		})
		const uploaded = respondAndCollectUploads(server)

		const engine = new SyncEngine({ transport: client, store, config: { url: 'ws://test' } })
		await engine.start()
		await vi.waitFor(() => expect(engine.getState()).toBe('streaming'))

		expect(uploaded).toEqual(['own-1'])
		expect(getOperationRange.mock.calls.every(([nodeId]) => nodeId === 'test-node')).toBe(true)
	})
})

describe('SyncEngine delta cursor', () => {
	test('persists cursor during initial sync and clears on completion', async () => {
		const { client, server } = createMemoryTransportPair()
		const saved: Array<{ lastOperationId: string; batchIndex: number } | null> = []
		const serializer = new JsonMessageSerializer()

		server.onMessage((msg) => {
			if (msg.type === 'handshake') {
				const handshake = msg as HandshakeMessage
				server.send({
					type: 'handshake-response',
					messageId: 'resp-1',
					nodeId: 'server-node',
					versionVector: {},
					schemaVersion: handshake.schemaVersion,
					accepted: true,
				})

				server.send({
					type: 'operation-batch',
					messageId: 'delta-paginated',
					operations: [serializer.encodeOperation(makeOp('remote-1', 1, 'server-node'))],
					isFinal: true,
					batchIndex: 0,
					totalBatches: 1,
					cursor: encodeDeltaCursor({ lastOperationId: 'remote-1', batchIndex: 0 }),
				})
			} else if (msg.type === 'operation-batch') {
				server.send({
					type: 'acknowledgment',
					messageId: 'ack-1',
					acknowledgedMessageId: msg.messageId,
					lastSequenceNumber: 0,
				})
			}
		})

		const mockSyncState = {
			loadLastAckedServerVector: vi.fn(async () => new Map()),
			saveLastAckedServerVector: vi.fn(async () => {}),
			mergeServerVectors: vi.fn((a: VersionVector, b: VersionVector) => new Map([...a, ...b])),
			countUnsyncedOperations: vi.fn(async () => 0),
			getUnsyncedOperations: vi.fn(async () => []),
			loadDeltaCursor: vi.fn(async () => null),
			saveDeltaCursor: vi.fn(async (cursor) => {
				saved.push(cursor)
			}),
		}

		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
			syncState: mockSyncState,
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))

		expect(saved.some((cursor) => cursor?.lastOperationId === 'remote-1')).toBe(true)
		expect(saved[saved.length - 1]).toBeNull()
	})
})

describe('apply failure observability', () => {
	test('emits sync:apply-failed when store returns rejected', async () => {
		const emitter = createMockEmitter()
		const remoteOp = makeOp('reject-op', 1, 'remote-node')
		const { client, server } = createMemoryTransportPair()
		setupServerResponder(server, { serverDelta: [remoteOp] })

		const store = createMockStore({
			applyRemoteOperation: vi.fn(async () => 'rejected' as const),
		})

		const engine = new SyncEngine({
			transport: client,
			store,
			config: { url: 'ws://test' },
			emitter,
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 50))

		const failures = emitter.events.filter((event) => event.type === 'sync:apply-failed')
		expect(failures).toHaveLength(1)
		expect(failures[0]).toMatchObject({
			operationId: remoteOp.id,
			code: APPLY_FAILURE_CODES.APPLY_REJECTED,
		})
	})
})

describe('SyncEngine operation rejection', () => {
	test('diverts a server-rejected op out of the queue, records it, and emits without disconnecting', async () => {
		const { client, server } = createMemoryTransportPair()
		const pushedBatches: OperationBatchMessage[] = []

		// A server that accepts the handshake, sends an empty delta so the engine
		// reaches streaming, then rejects every operation the client pushes (still
		// acking the batch, exactly as the real server does).
		server.onMessage((msg) => {
			if (msg.type === 'handshake') {
				const handshake = msg as HandshakeMessage
				server.send({
					type: 'handshake-response',
					messageId: `resp-${handshake.messageId}`,
					nodeId: 'server-node',
					versionVector: {},
					schemaVersion: handshake.schemaVersion,
					accepted: true,
				})
				server.send({
					type: 'operation-batch',
					messageId: 'delta-empty',
					operations: [],
					isFinal: true,
					batchIndex: 0,
				})
			} else if (msg.type === 'operation-batch') {
				const batch = msg as OperationBatchMessage
				if (batch.operations.length > 0) pushedBatches.push(batch)
				for (const op of batch.operations) {
					server.send({
						type: 'operation-rejected',
						messageId: `rej-${op.id}`,
						operationId: op.id,
						collection: op.collection,
						recordId: op.recordId,
						code: 'SCOPE_VIOLATION',
						message: 'Outside the accepted uplink scope',
						retriable: false,
					})
				}
				server.send({
					type: 'acknowledgment',
					messageId: `ack-${batch.messageId}`,
					acknowledgedMessageId: batch.messageId,
					lastSequenceNumber: 0,
				})
			}
		})

		const emitter = createMockEmitter()
		const engine = new SyncEngine({
			transport: client,
			store: createMockStore({ getNodeId: () => 'node-1' }),
			config: { url: 'ws://test' },
			emitter,
		})

		await engine.start()
		await new Promise((resolve) => setTimeout(resolve, 10))
		expect(engine.getState()).toBe('streaming')

		const op = makeOp('rej-op-1', 1)
		await engine.pushOperation(op)

		await vi.waitFor(async () => {
			expect((await engine.getRejectedOperations()).length).toBe(1)
		})

		// Recorded, explainable, and keyed by the op id.
		const rejected = await engine.getRejectedOperations()
		expect(rejected[0]?.operationId).toBe(op.id)
		expect(rejected[0]?.collection).toBe(op.collection)
		expect(rejected[0]?.code).toBe('SCOPE_VIOLATION')
		expect(rejected[0]?.retriable).toBe(false)

		// App-observable event fired exactly once.
		const events = emitter.events.filter((e) => e.type === 'sync:operation-rejected')
		expect(events).toHaveLength(1)
		expect(events[0]).toMatchObject({ operationId: op.id, code: 'SCOPE_VIOLATION' })

		// A per-op rejection is not a connection error: the engine stays streaming.
		expect(engine.getState()).toBe('streaming')

		// The op left the pending set, so it is never retried.
		expect(engine.exportDiagnostics().pendingOperations).toBe(0)
		await new Promise((resolve) => setTimeout(resolve, 50))
		expect(pushedBatches).toHaveLength(1)
		expect(pushedBatches[0]?.operations.map((item) => item.id)).toEqual([op.id])

		// The app can forget it once reconciled.
		await engine.clearRejectedOperations([op.id])
		expect(await engine.getRejectedOperations()).toHaveLength(0)

		await engine.stop()
	})

	test('retryable per-op rejection plus partial ack keeps the unacked suffix pending', async () => {
		const { client, server } = createMemoryTransportPair()
		const pushedBatches: OperationBatchMessage[] = []

		server.onMessage((msg) => {
			if (msg.type === 'handshake') {
				const handshake = msg as HandshakeMessage
				server.send({
					type: 'handshake-response',
					messageId: `resp-${handshake.messageId}`,
					nodeId: 'server-node',
					versionVector: {},
					schemaVersion: handshake.schemaVersion,
					accepted: true,
				})
				server.send({
					type: 'operation-batch',
					messageId: 'delta-empty',
					operations: [],
					isFinal: true,
					batchIndex: 0,
				})
				return
			}

			if (msg.type !== 'operation-batch' || msg.operations.length === 0) {
				return
			}

			const batch = msg as OperationBatchMessage
			pushedBatches.push(batch)

			if (pushedBatches.length === 1) {
				const rejected = batch.operations[1]
				if (!rejected) throw new Error('expected second operation in first pushed batch')
				server.send({
					type: 'operation-rejected',
					messageId: `rej-${rejected.id}`,
					operationId: rejected.id,
					collection: rejected.collection,
					recordId: rejected.recordId,
					code: 'SCOPE_VIOLATION',
					message: 'Refresh sync scopes and retry',
					retriable: true,
				})
				server.send({
					type: 'acknowledgment',
					messageId: `ack-${batch.messageId}`,
					acknowledgedMessageId: batch.messageId,
					lastSequenceNumber: 1,
				})
			} else if (pushedBatches.length === 2) {
				server.send({
					type: 'acknowledgment',
					messageId: `ack-${batch.messageId}`,
					acknowledgedMessageId: batch.messageId,
					lastSequenceNumber: 2,
				})
			}
		})

		const emitter = createMockEmitter()
		const engine = new SyncEngine({
			transport: client,
			store: createMockStore(),
			config: { url: 'ws://test' },
			emitter,
		})

		const op1 = makeOp('accepted-prefix', 1, 'test-node')
		const op2 = makeOp('retryable-suffix', 2, 'test-node')
		await engine.pushOperation(op1)
		await engine.pushOperation(op2)
		await engine.start()

		await vi.waitFor(() => {
			expect(pushedBatches.length).toBeGreaterThanOrEqual(2)
		})

		expect(pushedBatches[0]?.operations.map((op) => op.id)).toEqual([op1.id, op2.id])
		expect(pushedBatches[1]?.operations.map((op) => op.id)).toEqual([op2.id])
		await vi.waitFor(() => {
			expect(engine.exportDiagnostics().pendingOperations).toBe(0)
		})
		expect(await engine.getRejectedOperations()).toHaveLength(0)

		// Each acknowledgment names the operations it stored: the prefix, then the retry (D7).
		const stored = emitter.events
			.filter((e) => e.type === 'sync:operations-acknowledged')
			.map((e) => (e.type === 'sync:operations-acknowledged' ? e.operationIds : []))
		expect(stored).toEqual([[op1.id], [op2.id]])

		const events = emitter.events.filter((e) => e.type === 'sync:operation-rejected')
		expect(events).toHaveLength(1)
		expect(events[0]).toMatchObject({
			operationId: op2.id,
			code: 'SCOPE_VIOLATION',
			retriable: true,
		})

		await engine.stop()
	})
})

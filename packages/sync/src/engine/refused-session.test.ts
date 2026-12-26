import type { KoraEvent, KoraEventEmitter, Operation } from '@korajs/core'
import type { AuthSyncState } from '@korajs/core/bindings'
import { describe, expect, test, vi } from 'vitest'
import type { SyncMessage } from '../protocol/messages'
import { type MemoryTransport, createMemoryTransportPair } from '../transport/memory-transport'
import { SyncEngine } from './sync-engine'
import type { SyncStore } from './sync-store'

function recorder(): { emitter: KoraEventEmitter; events: KoraEvent[] } {
	const events: KoraEvent[] = []
	const emitter = {
		emit: (event: KoraEvent) => {
			events.push(event)
		},
		on: () => () => {},
		off: () => {},
	} as unknown as KoraEventEmitter
	return { emitter, events }
}

function makeStore(extra: Partial<SyncStore> = {}): SyncStore {
	return {
		getVersionVector: () => new Map(),
		getNodeId: () => 'node-a',
		applyRemoteOperation: async () => 'applied',
		getOperationRange: async (): Promise<Operation[]> => [],
		...extra,
	}
}

const refusal = (code: string): SyncMessage => ({
	type: 'error',
	messageId: 'e',
	code,
	message: code,
	retriable: false,
})

describe('a refused timestamp', () => {
	const accept = (server: MemoryTransport): void => {
		server.onMessage((msg) => {
			if (msg.type !== 'handshake') return
			server.send({
				type: 'handshake-response',
				messageId: 'r',
				nodeId: 'server',
				versionVector: {},
				schemaVersion: 1,
				accepted: true,
				serverTime: Date.now(),
			})
		})
	}

	test('ends the session to measure and re-stamp again; only a second one is reported', async () => {
		const { client, server } = createMemoryTransportPair()
		accept(server)
		const { emitter, events } = recorder()
		const engine = new SyncEngine({
			transport: client,
			store: makeStore({
				setClockReferenceOffset: () => {},
				rebaseUnsyncedOperations: async () => ({
					operations: [],
					idMapping: {},
					rebasedCount: 0,
				}),
			}),
			config: { url: 'ws://test' },
			emitter,
		})
		await engine.start()
		await vi.waitFor(() => expect(engine.getState()).toBe('syncing'))
		server.send(refusal('INVALID_TIMESTAMP'))
		await vi.waitFor(() => expect(engine.getState()).toBe('disconnected'))
		expect(engine.isClockBlocked()).toBe(false)
		expect(events.some((e) => e.type === 'sync:disconnected')).toBe(true)

		await engine.start()
		await vi.waitFor(() => expect(engine.getState()).toBe('syncing'))
		server.send(refusal('INVALID_TIMESTAMP'))
		await vi.waitFor(() => expect(engine.getState()).toBe('disconnected'))
		expect(engine.isClockBlocked()).toBe(true)
		expect(engine.getStatus().status).toBe('clock-error')
	})
})

describe('a refused credential', () => {
	function setup(refreshed: string) {
		const { client, server } = createMemoryTransportPair()
		server.onMessage((msg) => {
			if (msg.type !== 'handshake') return
			if (msg.authToken !== 'good') {
				server.send(refusal('AUTH_FAILED'))
				return
			}
			server.send({
				type: 'handshake-response',
				messageId: 'r',
				nodeId: 'server',
				versionVector: {},
				schemaVersion: 1,
				accepted: true,
			})
		})
		const auth = vi.fn(async (request?: { forceRefresh?: boolean }) => ({
			token: request?.forceRefresh ? refreshed : 'stale',
		}))
		const authState = async (): Promise<AuthSyncState> => ({
			state: 'authenticated',
			userId: 'u',
			token: 'stale',
		})
		const { emitter, events } = recorder()
		const engine = new SyncEngine({
			transport: client,
			store: makeStore(),
			config: { url: 'ws://test', auth, authState },
			emitter,
		})
		return { engine, auth, events }
	}

	test('is refreshed once before sync asks the person to sign in', async () => {
		const { engine, auth, events } = setup('good')
		await engine.start()
		await vi.waitFor(() => expect(engine.getState()).toBe('disconnected'))
		expect(engine.isAuthRejected()).toBe(false)
		await engine.start()
		expect(auth).toHaveBeenLastCalledWith({ forceRefresh: true })
		await vi.waitFor(() => expect(engine.getState()).toBe('syncing'))
		expect(events.some((e) => e.type === 'sync:auth-failed')).toBe(false)
	})

	test.each(['stale', 'other'])(
		'suspends sync when the refreshed one (%s) is no better',
		async (token) => {
			const { engine, events } = setup(token)
			await engine.start()
			await vi.waitFor(() => expect(engine.getState()).toBe('disconnected'))
			await engine.start()
			await vi.waitFor(() => expect(engine.isAuthRejected()).toBe(true))
			expect(engine.getStatus().status).toBe('auth-required')
			expect(events.filter((e) => e.type === 'sync:auth-failed')).toHaveLength(1)
		},
	)
})

describe('a remote operation that looks far in the future', () => {
	test.each([
		{ clock: 'was wrong and is right now', later: 0, handshakes: 2, held: 0 },
		{ clock: 'is as it was', later: -3_600_000, handshakes: 2, held: 1 },
		{ clock: 'seems a little different', later: -3_605_000, handshakes: 2, held: 1 },
	])(
		'makes the device measure again, without a loop: the server clock $clock',
		async ({ later, handshakes, held }) => {
			const wallTime = Date.now()
			const remote: Operation = {
				id: 'remote-1',
				nodeId: 'node-b',
				type: 'insert',
				collection: 'todos',
				recordId: 'r1',
				data: { title: 'x' },
				previousData: null,
				timestamp: { wallTime, logical: 0, nodeId: 'node-b' },
				sequenceNumber: 1,
				causalDeps: [],
				schemaVersion: 1,
			}
			const { client, server } = createMemoryTransportPair()
			let count = 0
			server.onMessage((msg) => {
				if (msg.type !== 'handshake') return
				count++
				server.send({
					type: 'handshake-response',
					messageId: 'r',
					nodeId: 'server',
					versionVector: {},
					schemaVersion: 1,
					accepted: true,
					serverTime: Date.now() + (count === 1 ? -3_600_000 : later),
				})
				server.send({
					type: 'operation-batch',
					messageId: `b${count}`,
					operations: [{ ...remote, timestamp: { ...remote.timestamp } } as never],
					isFinal: true,
					batchIndex: 0,
				})
			})
			const applied: string[] = []
			const engine = new SyncEngine({
				transport: client,
				store: makeStore({
					setClockReferenceOffset: () => {},
					rebaseUnsyncedOperations: async () => ({
						operations: [],
						idMapping: {},
						rebasedCount: 0,
					}),
					applyRemoteOperation: async (op) => {
						applied.push(op.id)
						return 'applied'
					},
				}),
				config: { url: 'ws://test' },
			})
			await engine.start()
			await vi.waitFor(() => expect(count).toBe(handshakes))
			await vi.waitFor(() => expect(engine.getState()).toBe('streaming'))
			await new Promise((resolve) => setTimeout(resolve, 50))
			expect(count).toBe(handshakes)
			expect(await engine.getQuarantinedOperations()).toHaveLength(held)
			expect(applied.length > 0).toBe(held === 0)
			await engine.stop()
		},
	)
})

import type { Operation } from '@korajs/core'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { SyncMessage } from '../protocol/messages'
import type { SyncTransport } from '../transport/transport'
import { MemoryQueueStorage } from './memory-queue-storage'
import { SyncEngine } from './sync-engine'
import type { SyncStore } from './sync-store'

/** A transport whose connect() settles only when the test says so. */
class GatedTransport implements SyncTransport {
	readonly attempts: Array<{ open(): void; fail(): void }> = []
	answers = true
	/** What closing the connection waits for. */
	closing: Promise<void> = Promise.resolve()
	readonly uploaded: string[] = []
	private up = false
	private onMsg: (message: SyncMessage) => void = () => {}
	private onCls: (reason: string) => void = () => {}

	connect(): Promise<void> {
		return new Promise((resolve, reject) => {
			this.attempts.push({
				open: () => {
					this.up = true
					resolve()
				},
				fail: () => reject(new Error('no line')),
			})
		})
	}
	async disconnect(): Promise<void> {
		await this.closing
		this.up = false
	}
	send(message: SyncMessage): void {
		if (!this.up) throw new Error('not connected')
		if (message.type === 'operation-batch') {
			this.uploaded.push(...message.operations.map((op) => op.id))
		}
		if (message.type !== 'handshake' || !this.answers) return
		this.onMsg({
			type: 'handshake-response',
			messageId: 'r',
			nodeId: 'server',
			versionVector: {},
			schemaVersion: 1,
			accepted: true,
		})
		this.onMsg({
			type: 'operation-batch',
			messageId: 'b',
			operations: [],
			isFinal: true,
			batchIndex: 0,
		})
	}
	onMessage(handler: (message: SyncMessage) => void): void {
		this.onMsg = handler
	}
	onClose(handler: (reason: string) => void): void {
		this.onCls = handler
	}
	onError(): void {}
	isConnected(): boolean {
		return this.up
	}
	cut(): void {
		this.up = false
		this.onCls('cut')
	}
}

function makeStore(): SyncStore {
	return {
		getVersionVector: () => new Map(),
		getNodeId: () => 'node-a',
		applyRemoteOperation: async () => 'applied',
		getOperationRange: async (): Promise<Operation[]> => [],
	}
}

function setup(queueStorage = new MemoryQueueStorage()) {
	const transport = new GatedTransport()
	const engine = new SyncEngine({
		transport,
		store: makeStore(),
		config: { url: 'ws://test' },
		queueStorage,
	})
	return { transport, engine }
}

const attempt = async (transport: GatedTransport, index: number) => {
	await vi.waitFor(() => expect(transport.attempts.length).toBeGreaterThan(index))
	return transport.attempts[index]
}

describe('stop and start within milliseconds', () => {
	afterEach(() => {
		vi.useRealTimers()
	})

	test('a start after a stop connects, although the stopped attempt is still running', async () => {
		const { transport, engine } = setup()
		const first = engine.start()
		const one = await attempt(transport, 0)
		await engine.stop()
		const second = engine.start()
		one?.open()
		await first
		;(await attempt(transport, 1))?.open()
		await second
		await vi.waitFor(() => expect(engine.getState()).toBe('streaming'))
		await engine.stop()
	})

	test('a reconnect after a stop connects, although the stopped reconnect is still running', async () => {
		const { transport, engine } = setup()
		const first = engine.reconnect()
		const one = await attempt(transport, 0)
		await engine.stop()
		const second = engine.reconnect()
		one?.open()
		await first
		;(await attempt(transport, 1))?.open()
		await second
		await vi.waitFor(() => expect(engine.getState()).toBe('streaming'))
		await engine.stop()
	})

	test('a start while a live session is being stopped connects again', async () => {
		const { transport, engine } = setup()
		const first = engine.start()
		;(await attempt(transport, 0))?.open()
		await first
		await vi.waitFor(() => expect(engine.getState()).toBe('streaming'))
		const stopping = engine.stop()
		const second = engine.start()
		await stopping
		;(await attempt(transport, 1))?.open()
		await second
		await vi.waitFor(() => expect(engine.getState()).toBe('streaming'))
		await engine.stop()
	})

	test('a write made while the session closes is uploaded by the next one', async () => {
		const storage = new MemoryQueueStorage()
		const { transport, engine } = setup(storage)
		const first = engine.start()
		;(await attempt(transport, 0))?.open()
		await first
		await vi.waitFor(() => expect(engine.getState()).toBe('streaming'))
		// The upload is taken, and waits for its note in the database, when the session ends.
		let noted = (): void => {}
		const note = new Promise<void>((resolve) => {
			noted = resolve
		})
		const marking = vi.fn(() => note)
		Object.assign(storage, { markSent: marking })
		let closed = (): void => {}
		transport.closing = new Promise((resolve) => {
			closed = resolve
		})
		const stopping = engine.stop()
		await engine.pushOperation({
			id: 'late',
			nodeId: 'node-a',
			type: 'insert',
			collection: 'todos',
			recordId: 'r',
			data: {},
			previousData: null,
			timestamp: { wallTime: 1, logical: 0, nodeId: 'node-a' },
			sequenceNumber: 1,
			causalDeps: [],
			schemaVersion: 1,
		})
		expect(marking).toHaveBeenCalledTimes(1)
		closed()
		await stopping
		Object.assign(storage, { markSent: async () => {} })
		noted()
		const second = engine.start()
		;(await attempt(transport, 1))?.open()
		await second
		await vi.waitFor(() => expect(transport.uploaded).toEqual(['late']))
		await engine.stop()
	})

	test('a stop right after a start keeps the engine stopped', async () => {
		const { transport, engine } = setup()
		const starting = engine.start()
		await engine.stop()
		await starting
		expect(transport.attempts).toHaveLength(0)
		expect(engine.getState()).toBe('disconnected')
	})

	test('the last of many calls decides', async () => {
		const { transport, engine } = setup()
		const calls = [engine.start(), engine.stop(), engine.start(), engine.stop()]
		await Promise.all(calls)
		expect(transport.attempts).toHaveLength(0)
		calls.push(engine.start(), engine.stop(), engine.start())
		;(await attempt(transport, 0))?.open()
		await Promise.all(calls)
		await vi.waitFor(() => expect(engine.getState()).toBe('streaming'))
		await engine.stop()
	})

	test('a server that never answers the handshake does not hold the engine for ever', async () => {
		vi.useFakeTimers()
		const { transport, engine } = setup()
		transport.answers = false
		const starting = engine.start()
		await vi.advanceTimersByTimeAsync(1)
		transport.attempts[0]?.open()
		await starting
		expect(engine.getState()).toBe('handshaking')
		await vi.advanceTimersByTimeAsync(60_000)
		expect(engine.getState()).toBe('disconnected')
	})
})

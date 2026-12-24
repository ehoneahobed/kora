import { defineSchema, t } from '@korajs/core'
import { JsonMessageSerializer, type SyncMessage } from '@korajs/sync'
import { afterEach, describe, expect, test, vi } from 'vitest'
import WebSocket from 'ws'
import { KoraSyncServer, type KoraSyncServerConfig } from '../../src/index'
import type { LogEntry } from '../../src/logging/structured-logger'
import { createProductionServer } from '../../src/server/production-server'
import { MemoryServerStore } from '../../src/store/memory-server-store'

/**
 * Until its handshake is accepted a connection is a stranger's: a frame above
 * `maxHandshakeBytes` ends it before the frame is held whole or parsed. Real `ws` sockets,
 * because the limit is set on the socket's own receiver.
 */
const schema = defineSchema({
	version: 1,
	collections: { todos: { fields: { title: t.string() } } },
})

/** The documented default. */
const DEFAULT_MAX_HANDSHAKE_BYTES = 1024 * 1024

const stops: Array<() => Promise<void>> = []
afterEach(async () => {
	for (const stop of stops.splice(0).reverse()) await stop()
})

class CountingSerializer extends JsonMessageSerializer {
	decoded = 0
	override decode(data: string | Uint8Array | ArrayBuffer): SyncMessage {
		this.decoded += 1
		return super.decode(data)
	}
}

async function production(options: Partial<KoraSyncServerConfig> = {}) {
	const store = new MemoryServerStore('server')
	await store.setSchema(schema)
	const serializer = new CountingSerializer()
	const logs: LogEntry[] = []
	const server = createProductionServer({
		store,
		port: 0,
		syncOptions: { serializer, logger: { log: (entry) => logs.push(entry) }, ...options },
	})
	const url = await server.start()
	stops.push(() => server.stop())
	return { url: `${url.replace('http', 'ws')}/kora-sync`, serializer, logs }
}

async function connect(url: string, perMessageDeflate = true) {
	const socket = new WebSocket(url, { perMessageDeflate })
	const messages: SyncMessage[] = []
	const closed = new Promise<number>((resolve) => socket.once('close', (code) => resolve(code)))
	socket.on('message', (data) => messages.push(JSON.parse(String(data)) as SyncMessage))
	socket.on('error', () => undefined)
	await new Promise<void>((resolve) => socket.once('open', () => resolve()))
	stops.push(async () => socket.terminate())
	return { socket, messages, closed }
}

function handshake(padding = 0, versionVector: Record<string, number> = {}): string {
	return JSON.stringify({
		type: 'handshake',
		messageId: 'hs',
		nodeId: 'device-1',
		versionVector,
		schemaVersion: 1,
		protocolVersion: 2,
		...(padding > 0 ? { authToken: 'x'.repeat(padding) } : {}),
	})
}

const accepted = (messages: SyncMessage[]): boolean =>
	messages.some((message) => message.type === 'handshake-response' && message.accepted)

describe('the frame limit before a handshake is accepted', () => {
	test.each([
		['compressed', true],
		['uncompressed', false],
	])('a %s frame above it closes the connection undecoded', async (_name, deflate) => {
		const { url, serializer, logs } = await production()
		const { socket, closed, messages } = await connect(url, deflate)
		socket.send(handshake(DEFAULT_MAX_HANDSHAKE_BYTES))
		expect(await closed).toBe(1009)
		expect(serializer.decoded).toBe(0)
		expect(accepted(messages)).toBe(false)
		await vi.waitFor(() =>
			expect(logs.find((entry) => entry.event === 'session.handshake_too_large')).toMatchObject({
				level: 'warn',
				details: { maxHandshakeBytes: DEFAULT_MAX_HANDSHAKE_BYTES },
			}),
		)
	})

	test('a frame sent in parts is refused by its total', async () => {
		const { url, serializer } = await production({ maxHandshakeBytes: 4096 })
		const { socket, closed } = await connect(url, false)
		for (let part = 0; part < 5; part++) socket.send('x'.repeat(1000), { fin: false })
		expect(await closed).toBe(1009)
		expect(serializer.decoded).toBe(0)
	})

	test('a handshake that knows ten thousand devices is accepted', async () => {
		const { url } = await production()
		const { socket, messages } = await connect(url)
		const vector = Object.fromEntries(
			Array.from({ length: 10_000 }, () => [crypto.randomUUID(), 1_000]),
		)
		socket.send(handshake(0, vector))
		await vi.waitFor(() => expect(accepted(messages)).toBe(true))
	})

	test('once accepted, frames up to maxMessageBytes pass and larger ones do not', async () => {
		const { url, serializer } = await production({
			maxHandshakeBytes: 4096,
			maxMessageBytes: 64 * 1024,
		})
		const { socket, messages, closed } = await connect(url)
		socket.send(handshake())
		await vi.waitFor(() => expect(accepted(messages)).toBe(true))
		const ack = (padding: number): string =>
			JSON.stringify({
				type: 'acknowledgment',
				messageId: 'ack',
				acknowledgedMessageId: 'x'.repeat(padding),
				lastSequenceNumber: 0,
			})
		socket.send(ack(32 * 1024))
		await vi.waitFor(() => expect(serializer.decoded).toBe(2))
		expect(socket.readyState).toBe(WebSocket.OPEN)
		socket.send(ack(64 * 1024))
		expect(await closed).toBe(1009)
		expect(serializer.decoded).toBe(2)
	})

	test('a refused handshake does not raise it', async () => {
		const { url, serializer } = await production({
			maxHandshakeBytes: 4096,
			auth: { authenticate: async () => null },
		})
		const { socket, closed } = await connect(url)
		socket.send(handshake())
		socket.send(handshake(5000))
		await closed
		expect(serializer.decoded).toBeLessThanOrEqual(1)
	})

	test.each([0, -1, 1.5, Number.NaN])('maxHandshakeBytes %s is refused', (value) => {
		expect(
			() => new KoraSyncServer({ store: new MemoryServerStore('s'), maxHandshakeBytes: value }),
		).toThrow(/maxHandshakeBytes/)
	})
})

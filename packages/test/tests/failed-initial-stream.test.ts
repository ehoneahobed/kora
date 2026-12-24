import { defineSchema, t } from '@korajs/core'
import type { ServerStore } from '@korajs/server'
import { afterEach, expect, test, vi } from 'vitest'
import { type TestNetwork, createTestNetwork } from '../src'

/**
 * A device that already holds everything still waits for the end of its download before it
 * uploads. When the one read behind that end fails, nothing else on the server changes, so the
 * server has to try again by itself.
 */
const schema = defineSchema({
	version: 1,
	collections: { todos: { fields: { title: t.string() } } },
})

let network: TestNetwork | null = null
afterEach(async () => {
	vi.restoreAllMocks()
	await network?.close()
	network = null
})

test('a caught-up device whose download could not be read still uploads its next write', async () => {
	network = await createTestNetwork(schema, { devices: 1 })
	const device = network.devices[0]
	if (!device) throw new Error('no device')
	await device.collection('todos').insert({ title: 'A' })
	await device.sync()
	// Once more, so the device's own write is behind its watermark.
	await device.disconnect()
	await device.reconnect()
	await device.disconnect()

	const store = (network.server as unknown as { store: ServerStore }).store
	let failed = 0
	const failOnce = (method: 'getOperationsAfterDelivery' | 'getOperationsAfterDeliveryIn') => {
		const read = store[method]?.bind(store) as ((...args: unknown[]) => unknown) | undefined
		if (!read) return
		vi.spyOn(store, method as 'getOperationsAfterDelivery').mockImplementation((async (
			...args: unknown[]
		) => {
			// Only the stream's read: the delivery poll and the handshake read here too.
			if (failed === 0 && new Error().stack?.includes('streamDelivery')) {
				failed += 1
				throw new Error('Connection terminated unexpectedly')
			}
			return read(...args)
		}) as never)
	}
	failOnce('getOperationsAfterDelivery')
	failOnce('getOperationsAfterDeliveryIn')

	const reconnected = device.reconnect().catch(() => undefined)
	await vi.waitFor(() => expect(failed).toBe(1), { timeout: 5_000 })
	await device.collection('todos').insert({ title: 'B' })
	const server = network.server
	await vi.waitFor(() => expect(server.getAllOperations()).toHaveLength(2), { timeout: 15_000 })
	await reconnected
}, 40_000)

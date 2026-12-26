import { defineSchema, op, t } from '@korajs/core'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { TestDevice, TestNetwork } from '../src/index'
import {
	createTestNetwork,
	expectConvergedEventually,
	wrapTransportPairWithServerClock,
} from '../src/index'

/**
 * End-to-end clock-integrity flow across store + sync + server: a device whose clock is wrong
 * keeps syncing, tells the app how wrong it is, and never stores a write stamped in the
 * future anywhere.
 *
 * The wrong clock is simulated by mocking `Date.now()` on the device while a transport
 * wrapper injects the server's true time into the handshake, so the skew the engine measures
 * is real even though both run in one process.
 */

const schema = defineSchema({
	version: 1,
	collections: {
		todos: {
			fields: {
				title: t.string(),
				done: t.boolean().default(false),
				left: t.number().merge('counter').default(0),
			},
		},
	},
})

/** Captured before any Date.now mock so it always yields the real wall clock. */
const REAL_NOW: () => number = Date.now.bind(Date)
const CLOCK_AHEAD_MS = 10 * 60_000
const SERVER_FUTURE_TOLERANCE_MS = 60_000

let network: TestNetwork | null = null

afterEach(async () => {
	if (network) {
		await network.close()
		network = null
	}
})

function devices(...indices: number[]): TestDevice[] {
	return indices.map((i) => {
		const d = network?.devices[i]
		if (!d) throw new Error(`Device at index ${i} not found`)
		return d
	})
}

describe('Clock integrity: a wrong clock is corrected and reported', () => {
	test('a fast device syncs, says so, and cannot win over later writes of others', async () => {
		network = await createTestNetwork(schema, {
			devices: 2,
			wrapTransport: (pair) => wrapTransportPairWithServerClock(pair, REAL_NOW),
		})
		const [fast, other] = devices(0, 1)
		const severities: string[] = []
		fast.emitter.on('sync:clock-skew', (event) => {
			severities.push(event.severity)
		})
		const serverHoldsNoFuture = (): void => {
			const limit = REAL_NOW() + SERVER_FUTURE_TOLERANCE_MS
			for (const op of network?.server.getAllOperations() ?? []) {
				expect(op.timestamp.wallTime).toBeLessThanOrEqual(limit)
			}
		}

		// Written offline under the fast clock, then synced while it is still fast.
		const clockSpy = vi.spyOn(Date, 'now').mockImplementation(() => REAL_NOW() + CLOCK_AHEAD_MS)
		let id = ''
		try {
			id = (await fast.collection('todos').insert({ title: 'first' })).id
			await fast.collection('todos').insert({ title: 'second' })
			await fast.sync()

			const status = fast.getSyncEngine()?.getStatus()
			expect(status?.status).toBe('synced')
			expect(status?.clockWarning).toBe('fast')
			expect(Math.abs((status?.clockSkewMs ?? 0) + CLOCK_AHEAD_MS)).toBeLessThan(5000)
			expect(severities).toEqual(['fast-corrected'])

			// A write made while connected is stamped by the server's time at once.
			await fast.collection('todos').update(id, { title: 'fast' })
			await fast.sync()
			expect(network.server.getAllOperations()).toHaveLength(3)
			serverHoldsNoFuture()
		} finally {
			clockSpy.mockRestore()
		}

		// A device with a right clock edits what it saw: its edit wins everywhere.
		await other.sync()
		await other.collection('todos').update(id, { title: 'later' })
		await other.sync()
		await expectConvergedEventually([fast, other], schema, { timeoutMs: 8000 })
		const titles = (await fast.getState('todos')).map((r) => (r as Record<string, unknown>).title)
		expect(titles.sort()).toEqual(['later', 'second'])

		// Once the clock is right the warning goes away with the next handshake.
		await fast.disconnect()
		await fast.sync()
		expect(fast.getSyncEngine()?.getStatus().clockWarning).toBeNull()
	}, 30000)

	// Slow devices are tested where the server has a clock of its own (kora:
	// wrong-clocks.test.ts): here `Date.now()` is one for both.

	test('with end-to-end encryption: corrected writes arrive once and decrypt elsewhere', async () => {
		network = await createTestNetwork(schema, {
			devices: 2,
			wrapTransport: (pair) => wrapTransportPairWithServerClock(pair, REAL_NOW),
			encryption: {
				config: { enabled: true, key: 'correct horse battery staple' },
				salt: new Uint8Array(16).fill(7),
				iterations: 1_000,
			},
		})
		const [fast, other] = devices(0, 1)
		const clock = vi.spyOn(Date, 'now').mockImplementation(() => REAL_NOW() + CLOCK_AHEAD_MS)
		try {
			const { id } = await fast.collection('todos').insert({ title: 'new', left: 10 })
			for (let i = 1; i <= 20; i++) {
				await fast.collection('todos').update(id, { title: `t${i}`, left: op.increment(-1) })
			}
			await fast.sync()
		} finally {
			clock.mockRestore()
		}
		await other.sync()
		await expectConvergedEventually([fast, other], schema, { timeoutMs: 8_000 })
		expect(network.server.getAllOperations()).toHaveLength(21)
		expect(await other.getState('todos')).toMatchObject([{ title: 't20', left: -10 }])
	}, 30_000)
})

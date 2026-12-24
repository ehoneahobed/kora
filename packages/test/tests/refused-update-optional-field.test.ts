import { defineSchema, t } from '@korajs/core'
import { afterEach, describe, expect, test } from 'vitest'
import { type TestNetwork, createTestNetwork } from '../src/index'

/**
 * A refused update is undone on its author by re-folding the record without it. A field
 * that only the refused update set must go back to empty: the server never held a value
 * for it, and a later write must not be judged against a value the device alone kept.
 */
const schema = defineSchema({
	version: 1,
	collections: {
		requests: {
			fields: {
				summary: t.string(),
				decidedBy: t.string().optional(),
			},
		},
	},
})

describe('a refused update that set an optional field', () => {
	let network: TestNetwork
	afterEach(async () => {
		await network?.close()
	})

	test('leaves the field empty on its author, so the same value can be written again', async () => {
		// Refuse the first attempt to decide the request; accept the next (a decider who had
		// to sign in first, say).
		let attempts = 0
		network = await createTestNetwork(schema, {
			devices: 1,
			validateOperation: (op) => {
				if (op.type !== 'update' || !('decidedBy' in (op.data ?? {}))) return { action: 'accept' }
				attempts += 1
				return attempts === 1
					? { action: 'reject', code: 'NOT_YET', message: 'Sign in first' }
					: { action: 'accept' }
			},
		})
		const [device] = network.devices
		if (!device) throw new Error('expected a device')
		const request = await device.collection('requests').insert({ summary: 'Discount' })
		await device.sync()
		await device.collection('requests').update(request.id, { decidedBy: 'kofi' })
		await device.sync()

		expect((await device.getRejectedOperations()).map((r) => r.code)).toEqual(['NOT_YET'])
		const [row] = (await device.getState('requests')).filter((r) => r.id === request.id)
		// Undone: as on the server, which never held a decider.
		expect(row?.decidedBy ?? null).toBeNull()
		expect(row?.summary).toBe('Discount')

		// The same value again is a real write, and it reaches the server.
		await device.collection('requests').update(request.id, { decidedBy: 'kofi' })
		await device.sync()
		const stored = network.server
			.getAllOperations()
			.filter((op) => op.recordId === request.id && op.type === 'update')
		expect(stored.map((op) => (op.data as { decidedBy?: unknown } | null)?.decidedBy)).toEqual([
			'kofi',
		])
	})
})

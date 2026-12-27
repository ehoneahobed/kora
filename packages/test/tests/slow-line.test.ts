/**
 * Devices on slow lines, over real sockets. A client gives a connection up when no message is
 * complete for two and a half heartbeats, so a batch that takes longer than that would start again
 * for ever. Heartbeats are short here, and the lines as much faster: 500 ms and 60 KB/s stand for
 * 25 s and 1.2 KB/s.
 *
 * `KORA_CONVERGENCE_CLIENT` runs it with the devices of a released version.
 */
import { randomBytes } from 'node:crypto'
import type { LogEntry } from '@korajs/server'
import { afterEach, describe, expect, test } from 'vitest'
import { Device, World, clientPackages, openStore } from './fixtures/paged-world'
import { type SlowLine, slowLine } from './fixtures/slow-line'

let world: World | null = null
let line: SlowLine | null = null
const logged: LogEntry[] = []
afterEach(async () => {
	await world?.close()
	await line?.close()
	world = null
	line = null
	logged.length = 0
})

const RECORDS = 30
/** Does not compress. */
const body = (bytes = 2_000): string => randomBytes((bytes * 3) / 4).toString('base64')

async function setup(
	rate: number,
	appHeartbeatIntervalMs = 500,
): Promise<{ made: World; to: SlowLine }> {
	const made = new World(
		await clientPackages(),
		await openStore(),
		{
			deliveryBatchBytes: 1024 * 1024,
			batchSize: 100,
			appHeartbeatIntervalMs,
			logger: { log: (entry) => logged.push(entry) },
		},
		true,
	)
	world = made
	await made.store.setSchema(made.schema)
	const to = await slowLine(made, rate)
	line = to
	await insert(made, 'documents', 'd1', { title: 'd1', ownerId: 'ann' })
	return { made, to }
}

const insert = (made: World, collection: string, recordId: string, data: Record<string, unknown>) =>
	made.server.getKoraContext().apply({ type: 'insert', collection, recordId, data })

async function newDevice(made: World): Promise<Device> {
	const device = new Device(made, 'bob', `bob-${made.devices.length}`)
	await device.open()
	made.devices.push(device)
	return device
}

/** Reconnects as an app would, until the device has `count` records of `collection`. */
async function complete(
	device: Device,
	to: SlowLine,
	collection: string,
	count: number,
	withinMs = 20_000,
): Promise<void> {
	const deadline = Date.now() + withinMs
	for (;;) {
		if (!device.connected()) await device.connectTo(to.url)
		const held = (await device.rows(collection)).length
		if (held === count && device.status === 'synced') return
		if (Date.now() > deadline) {
			throw new Error(`${held} of ${count} ${collection} after ${to.connections} connections`)
		}
		await new Promise((resolve) => setTimeout(resolve, 50))
	}
}

const repeated = (to: SlowLine): number => to.batches.length - new Set(to.batches).size

describe('a line far too slow for a batch of the usual size', () => {
	test('a full download finishes, and nothing under way is sent again', async () => {
		const { made, to } = await setup(60_000)
		for (let i = 0; i < RECORDS; i++) {
			await insert(made, 'comments', `c${i}`, { documentId: 'd1', body: body() })
		}
		await made.server.access.grant({ userId: 'bob', group: ['documents', 'd1'], role: 'view' })
		await complete(await newDevice(made), to, 'comments', RECORDS)
		expect(repeated(to)).toBe(0)
		// The first batch may be too much for the line; what comes after a new start is not.
		expect(to.connections).toBeLessThanOrEqual(2)
		expect(to.carried).toBeLessThan(1.5 * to.sizes.reduce((sum, size) => sum + size, 0))
	}, 40_000)

	test('so does the ordinary stream', async () => {
		const { made, to } = await setup(60_000)
		// No access rules on these.
		for (let i = 0; i < RECORDS; i++) await insert(made, 'labels', `l${i}`, { name: body() })
		await complete(await newDevice(made), to, 'labels', RECORDS)
		expect(repeated(to)).toBe(0)
		expect(to.connections).toBeLessThanOrEqual(2)
		expect(to.carried).toBeLessThan(1.5 * to.sizes.reduce((sum, size) => sum + size, 0))
		// It is a line of small batches for the next session too.
		const first = to.sizes.length
		for (let i = 0; i < 20; i++) await insert(made, 'labels', `m${i}`, { name: body() })
		const device = made.devices[0] as Device
		await device.disconnect()
		await complete(device, to, 'labels', RECORDS + 20)
		expect(Math.max(...to.sizes.slice(first))).toBeLessThan(40_000)
	}, 40_000)

	test('a page that is under way for longer than the pause before a resend is left alone', async () => {
		const { made, to } = await setup(7_000, 25_000)
		// Together more than a first batch may hold.
		await insert(made, 'comments', 'big', { documentId: 'd1', body: body(14_000) })
		await insert(made, 'comments', 'other', { documentId: 'd1', body: body(6_000) })
		await made.server.access.grant({ userId: 'bob', group: ['documents', 'd1'], role: 'view' })
		await complete(await newDevice(made), to, 'comments', 2)
		expect(repeated(to)).toBe(0)
		expect(to.connections).toBe(1)
	}, 40_000)

	test('a record larger than the line can carry is named in the log', async () => {
		const { made, to } = await setup(20_000)
		await insert(made, 'labels', 'huge', { name: body(100_000) })
		const device = await newDevice(made)
		await expect(complete(device, to, 'labels', 1, 3_000)).rejects.toThrow('0 of 1')
		expect(logged.map(({ event }) => event)).toContain('session.record_too_large_for_line')
		// A better line is all it takes.
		to.rate = 2_000_000
		await complete(device, to, 'labels', 1)
	}, 40_000)
})

test('a fast line gets batches of the full size at once', async () => {
	const { made, to } = await setup(1_000_000_000, 25_000)
	for (let i = 0; i < 400; i++) {
		await insert(made, 'comments', `c${i}`, { documentId: 'd1', body: body(8_000) })
	}
	await made.server.access.grant({ userId: 'bob', group: ['documents', 'd1'], role: 'view' })
	await complete(await newDevice(made), to, 'comments', 400)
	expect(Math.max(...to.sizes)).toBeGreaterThan(900_000)
	expect(to.connections).toBe(1)
	expect(repeated(to)).toBe(0)
}, 40_000)

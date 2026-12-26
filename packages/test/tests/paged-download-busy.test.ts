/**
 * Full downloads on a server that is written to all the time. A device that already has something
 * gets the stream beside its pages, and there is always more of it: every turn must still send a
 * page, or go to the next device in line.
 */
import { afterEach, describe, expect, test } from 'vitest'
import { Device, World, clientPackages, openStore, until } from './fixtures/paged-world'

const BIG = 30
const comment = (documentId: string): Record<string, unknown> => ({
	documentId,
	body: 'x'.repeat(200),
})

let world: World | null = null
let stopWriting: (() => Promise<void>) | null = null
afterEach(async () => {
	await stopWriting?.()
	stopWriting = null
	await world?.close()
	world = null
})

/** Bob has d2 already and joins the large d1; `others` join d1 as new devices. */
async function setup(others: string[] = []): Promise<{ made: World; bob: Device }> {
	const made = new World(
		await clientPackages(),
		await openStore(),
		{ deliveryBatchBytes: 1_500, batchSize: 50, fullDownloads: { maxConcurrent: 1 } },
		true,
	)
	world = made
	await made.store.setSchema(made.schema)
	const { apply } = made.server.getKoraContext()
	const insert = (collection: string, recordId: string, data: Record<string, unknown>) =>
		apply({ type: 'insert', collection, recordId, data })
	for (const id of ['d1', 'd2', 'd3']) await insert('documents', id, { title: id, ownerId: 'ann' })
	await insert('comments', 'busy-d2', comment('d2'))
	await insert('comments', 'busy-d3', comment('d3'))
	for (let i = 0; i < BIG; i++) await insert('comments', `big-${i}`, comment('d1'))
	const grant = (userId: string, id: string) =>
		made.server.access.grant({ userId, group: ['documents', id], role: 'view' })
	await grant('bob', 'd2')
	const bob = await newDevice(made, 'bob')
	await bob.catchUp()
	await bob.disconnect()
	await grant('bob', 'd1')
	for (const other of others) await grant(other, 'd1')
	return { made, bob }
}

async function newDevice(made: World, user: string): Promise<Device> {
	const device = new Device(made, user, user)
	await device.open()
	made.devices.push(device)
	return device
}

/** Change a comment of the document every `every` ms, until told to stop. */
function keepWriting(made: World, documentId: string, every: number): void {
	const { apply } = made.server.getKoraContext()
	let on = true
	const done = (async () => {
		for (let i = 0; on; i++) {
			await apply({
				type: 'update',
				collection: 'comments',
				recordId: `busy-${documentId}`,
				data: { body: `v${i}` },
			})
			await new Promise((resolve) => setTimeout(resolve, every))
		}
	})()
	stopWriting = async () => {
		on = false
		await done
	}
}

const big = async (device: Device): Promise<number> =>
	(await device.rows('comments')).filter(({ documentId }) => documentId === 'd1').length

/** Wait until the device has `count` records of the large group. */
async function has(device: Device, count: number, ms: number): Promise<void> {
	const deadline = Date.now() + ms
	while ((await big(device)) < count) {
		if (Date.now() > deadline) {
			throw new Error(`${device.name} has ${await big(device)} of ${count} after ${ms} ms`)
		}
		await new Promise((resolve) => setTimeout(resolve, 50))
	}
}

describe('a server that is written to faster than a device answers', () => {
	for (const [whose, documentId] of [
		['a group the device has', 'd2'],
		['a group its user cannot see', 'd3'],
	] as const) {
		for (const every of [40, 0]) {
			test(`pages go out beside writes to ${whose}, every ${every} ms`, async () => {
				const { made, bob } = await setup()
				bob.delay = 100
				keepWriting(made, documentId, every)
				await bob.connect()
				// The writes never stop: all of it comes while they go on.
				await has(bob, BIG, 25_000)
				await stopWriting?.()
				await bob.catchUp()
				expect((await bob.rows('comments')).find(({ id }) => id === 'busy-d2')).toEqual(
					expect.objectContaining({
						body: (await made.rows('comments')).find(({ id }) => id === 'busy-d2')?.body,
					}),
				)
			}, 60_000)
		}
	}

	test('a new device gets its turn', async () => {
		const { made, bob } = await setup(['cy'])
		bob.delay = 100
		await bob.connect()
		await has(bob, 1, 10_000)
		keepWriting(made, 'd3', 40)
		const cy = await newDevice(made, 'cy')
		await cy.connect()
		await has(cy, BIG, 45_000)
		await has(bob, BIG, 45_000)
	}, 100_000)
})

test('a device that gets nothing of the stream gives its turn away', async () => {
	const { made, bob } = await setup(['cy'])
	await bob.connect(2)
	await until(() => !bob.connected(), 'the line to be cut')
	// Pages would reach it, but not what goes out before the next one.
	bob.loses = (message) => message.maxDeliverySequence > message.baseDeliverySequence
	const { apply } = made.server.getKoraContext()
	await apply({
		type: 'update',
		collection: 'comments',
		recordId: 'busy-d2',
		data: { body: 'new' },
	})
	await bob.connect()
	const cy = await newDevice(made, 'cy')
	await cy.connect()
	await has(cy, BIG, 25_000)
	expect(await big(bob)).toBeLessThan(BIG)
	bob.loses = () => false
	await has(bob, BIG, 45_000)
}, 100_000)

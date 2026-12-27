/**
 * Records that name one the device does not have: it was deleted, its user may not read it, or it
 * is still to come. The database of a device refuses a reference to nothing, so such a record
 * used to be left out for good, or to stop everything after it, while the device said "synced".
 *
 * A device that says it is complete holds exactly the records its user may read, the same as one
 * that was online all the time, however they reached it: with a small download, in pages, or with
 * the stream. `KORA_CONVERGENCE_CLIENT` runs it with the devices of a released version.
 */
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
	CLIENT_FROM,
	Device,
	type Row,
	World,
	clientPackages,
	openStore,
	until,
} from './fixtures/paged-world'

const PAGED = 1_500
const SMALL = 1024 * 1024

const comment = (data: Record<string, unknown> = {}): Record<string, unknown> => ({
	documentId: 'd1',
	body: 'x'.repeat(200),
	...data,
})

let world: World | null = null
afterEach(async () => {
	await world?.close()
	world = null
})

/** Ann's documents d1, d2 and d3. */
async function setup(deliveryBatchBytes: number): Promise<World> {
	const made = new World(
		await clientPackages(),
		await openStore(),
		{ deliveryBatchBytes, batchSize: 50 },
		true,
	)
	world = made
	await made.store.setSchema(made.schema)
	for (const id of ['d1', 'd2', 'd3']) {
		await write('insert', `documents/${id}`, { title: id, ownerId: 'ann' })
	}
	return made
}

function theWorld(): World {
	if (!world) throw new Error('No world was set up')
	return world
}

/** A write by the server, to `collection/id`. */
async function write(
	type: 'insert' | 'update' | 'delete',
	name: string,
	data?: Record<string, unknown>,
): Promise<void> {
	const [collection = '', recordId = ''] = name.split('/')
	await theWorld()
		.server.getKoraContext()
		.apply({ type, collection, recordId, ...(data ? { data } : {}) })
}

const grant = (id: string, userId = 'bob'): Promise<unknown> =>
	theWorld().server.access.grant({ userId, group: ['documents', id], role: 'view' })
const revoke = (id: string): Promise<unknown> =>
	theWorld().server.access.revoke({ userId: 'bob', group: ['documents', id] })

async function newDevice(user = 'bob'): Promise<Device> {
	const made = theWorld()
	const device = new Device(made, user, `${user}-${made.devices.length}`)
	await device.open()
	made.devices.push(device)
	return device
}

/** The device's records are exactly those its user may read, and it says that it is complete. */
async function expectAll(device: Device): Promise<void> {
	await vi.waitFor(
		async () => {
			await device.catchUp()
			for (const [collection, rows] of Object.entries(await theWorld().readable(device.user))) {
				const held = await device.rows(collection)
				const plain = (list: Row[]) =>
					list
						.map(({ id, documentId, body, title, name }) => ({ id, documentId, body, title, name }))
						.map((row) => JSON.stringify(row))
						.sort()
				expect(plain(held)).toEqual(plain(rows))
			}
			expect(device.status).toBe('synced')
		},
		{ timeout: 8_000, interval: 50 },
	)
}

/** Fill the document, so that with small pages it takes several. */
async function fill(): Promise<void> {
	for (let i = 11; i < 30; i++) await write('insert', `comments/c${i}`, comment())
}

/** What c10 names, and why the device does not have it. */
const PARENTS: Record<string, { names: Record<string, string>; makeIt(): Promise<void> }> = {
	'a deleted record without access rules': {
		names: { labelId: 'p' },
		makeIt: () => write('insert', 'labels/p', { name: 'a label' }),
	},
	'a deleted record of the same group': {
		names: { replyTo: 'p' },
		makeIt: () => write('insert', 'comments/p', comment()),
	},
	'a record of a group the user is not in': {
		names: { replyTo: 'p' },
		makeIt: () => write('insert', 'comments/p', comment({ documentId: 'd2' })),
	},
}

describe('a record that names one the device lacks', () => {
	for (const [what, { names, makeIt }] of Object.entries(PARENTS)) {
		const isDeleted = what.startsWith('a deleted')
		const parent = 'labelId' in names ? 'labels/p' : 'comments/p'

		for (const [how, bytes] of [
			['in one batch', SMALL],
			['in pages', PAGED],
		] as const) {
			test(`${what}: comes with a first download ${how}`, async () => {
				await setup(bytes)
				await makeIt()
				await write('insert', 'comments/c10', comment(names))
				await write('insert', 'comments/c10b', comment({ replyTo: 'c10' }))
				await fill()
				if (isDeleted) await write('delete', parent)
				await grant('d1')
				const device = await newDevice()
				await expectAll(device)
				// And nothing stands still behind it.
				await write('update', 'comments/c10', { body: 'edited' })
				await write('insert', 'comments/c50', comment(names))
				await expectAll(device)
				expect((await device.rows('comments')).map((row) => row.id)).toContain('c50')
			}, 30_000)
		}

		test(`${what}: comes with the stream`, async () => {
			await setup(SMALL)
			await grant('d1')
			const device = await newDevice()
			await expectAll(device)
			await device.disconnect()
			await makeIt()
			await write('insert', 'comments/c10', comment(names))
			if (isDeleted) await write('delete', parent)
			await expectAll(device)
			await write('insert', 'comments/c50', comment(names))
			await expectAll(device)
		}, 30_000)

		test(`${what}: comes with a small group joined while connected`, async () => {
			await setup(SMALL)
			await grant('d3')
			const device = await newDevice()
			await expectAll(device)
			await makeIt()
			await write('insert', 'comments/c10', comment(names))
			if (isDeleted) await write('delete', parent)
			await grant('d1')
			await write('insert', 'comments/later', comment({ documentId: 'd3' }))
			await expectAll(device)
		}, 30_000)
	}

	test('nothing of the missing one is shown or sent but its name', async () => {
		await setup(PAGED)
		await write('insert', 'comments/p', comment({ documentId: 'd2', body: 'not for bob' }))
		await write('insert', 'comments/c10', comment({ replyTo: 'p' }))
		await fill()
		await grant('d1')
		const device = await newDevice()
		await expectAll(device)
		expect(await device.store.collection('comments').findById('p')).toBeNull()
		expect(JSON.stringify(device.received)).toContain('"p"')
		expect(JSON.stringify(device.received)).not.toContain('not for bob')
	}, 30_000)
})

describe('the missing record comes later', () => {
	test('because its group is joined', async () => {
		await setup(PAGED)
		await write('insert', 'comments/p', comment({ documentId: 'd2' }))
		const made = (await theWorld().rows('comments'))[0]?._created_at
		await write('insert', 'comments/c10', comment({ replyTo: 'p' }))
		await fill()
		await grant('d1')
		const device = await newDevice()
		await expectAll(device)
		await grant('d2')
		await expectAll(device)
		const row = await device.store.collection('comments').findById('p')
		expect(row).toMatchObject({ documentId: 'd2' })
		// Made when it was made, not when a place was kept for it.
		if (made !== undefined) expect(row?.createdAt ?? Number(made)).toBe(Number(made))
		// And it goes again, while the record that names it stays.
		await revoke('d2')
		await expectAll(device)
		expect((await device.rows('comments')).map(({ id }) => id)).toContain('c10')
	}, 30_000)

	test('because it is restored', async () => {
		await setup(PAGED)
		await write('insert', 'labels/p', { name: 'a label' })
		await write('insert', 'comments/c10', comment({ labelId: 'p' }))
		await fill()
		await write('delete', 'labels/p')
		await grant('d1')
		const device = await newDevice()
		await expectAll(device)
		expect(await device.rows('labels')).toEqual([])
		const labelled = () =>
			device.store.collection('comments').where({ labelId: 'p' }).include('labels').exec()
		expect(await labelled()).toMatchObject([{ id: 'c10', labelId: 'p', label: null }])
		await write('update', 'labels/p', { name: 'back again' })
		await expectAll(device)
		expect(await device.rows('labels')).toMatchObject([{ id: 'p', name: 'back again' }])
		expect(await labelled()).toMatchObject([{ id: 'c10', label: { name: 'back again' } }])
	}, 30_000)

	test('because it was moved away and back during the download', async () => {
		await setup(PAGED)
		await write('insert', 'comments/zp', comment())
		await write('insert', 'comments/c10', comment({ replyTo: 'zp' }))
		await fill()
		await grant('d1')
		await write('update', 'comments/zp', { documentId: 'd2' })
		const device = await newDevice()
		await device.connect(4)
		await until(() => !device.connected(), 'the line to be cut')
		await write('update', 'comments/zp', { documentId: 'd1' })
		await expectAll(device)
	}, 30_000)
})

describe('a place kept for a record', () => {
	test('leaves alone what the device has of it, live or taken away', async () => {
		await setup(SMALL)
		await write('insert', 'comments/seen', comment({ body: 'seen' }))
		await write('insert', 'comments/lost', comment({ documentId: 'd2' }))
		await grant('d1')
		await grant('d2')
		const device = await newDevice()
		await expectAll(device)
		await revoke('d2')
		await expectAll(device)
		const before = await device.store.collection('comments').findById('seen')
		// A new session does not know what the device has, and keeps a place for both.
		await device.disconnect()
		await write('insert', 'comments/a', comment({ replyTo: 'seen' }))
		await write('insert', 'comments/b', comment({ replyTo: 'lost' }))
		await expectAll(device)
		expect(await device.store.collection('comments').findById('seen')).toEqual(before)
		expect(await device.store.collection('comments').findById('lost')).toBeNull()
	}, 30_000)

	test('does not move the clock of the device', async () => {
		await setup(SMALL)
		await write('insert', 'comments/c10', comment({ replyTo: 'never-there' }))
		await grant('d1')
		const device = await newDevice()
		await expectAll(device)
		await device.store.collection('comments').insert(comment({ body: 'mine' }))
		await vi.waitFor(async () => {
			const mine = (await theWorld().rows('comments')).find((row) => row.body === 'mine')
			expect(mine).toBeDefined()
			const operations = await theWorld().store.getRecordOperations('comments', mine?.id ?? '')
			expect(operations[0]?.timestamp.wallTime).toBeLessThan(Date.now() + 60_000)
		})
	}, 30_000)
})

for (const summaries of ['known', 'unknown']) {
	test(`a record deleted in one group and restored in another goes with the second (its history ${summaries})`, async () => {
		const { store } = await setup(PAGED)
		// Without a summary of who saw the record, the delete is judged by its own values.
		if (summaries === 'unknown') store.getRecordLiveViews = undefined
		await fill()
		await grant('d1')
		await grant('d2')
		await write('insert', 'comments/a', comment())
		await write('delete', 'comments/a')
		await write('update', 'comments/a', { body: 'restored', documentId: 'd2' })
		const device = await newDevice()
		// Its page shows it as it is now, while the device has yet to hear of the delete.
		device.hears = 4
		await device.connect()
		await vi.waitFor(async () =>
			expect((await device.rows('comments')).map(({ id }) => id)).toContain('a'),
		)
		await device.disconnect()
		device.hears = Number.POSITIVE_INFINITY
		await revoke('d2')
		await expectAll(device)
		expect((await device.rows('comments')).map(({ id }) => id)).not.toContain('a')
	}, 30_000)
}

test('a lost batch is sent again with the places it kept', async () => {
	await setup(SMALL)
	await grant('d1')
	const device = await newDevice()
	await expectAll(device)
	let lost = 0
	device.loses = ({ operations }) => operations.length > 0 && ++lost === 1
	await write('insert', 'comments/c10', comment({ replyTo: 'nowhere' }))
	await vi.waitFor(
		async () => expect((await device.rows('comments')).map(({ id }) => id)).toEqual(['c10']),
		{ timeout: 20_000 },
	)
	expect(lost).toBeGreaterThan(1)
	await expectAll(device)
}, 40_000)

// Released clients refuse any backup that holds something the server made up.
describe.skipIf(CLIENT_FROM !== undefined)('what a device keeps of it', () => {
	/** A device with a record that names a missing one, and a page's worth of others. */
	async function filled(names: Record<string, string>): Promise<Device> {
		await setup(PAGED)
		await write('insert', 'comments/c10', comment(names))
		await write('insert', 'comments/c10b', comment({ replyTo: 'c29' }))
		await fill()
		await grant('d1')
		const device = await newDevice()
		await expectAll(device)
		return device
	}
	const shown = async (device: Device) => ({
		comments: (await device.rows('comments')).map(({ id }) => id).sort(),
		labels: await device.rows('labels'),
	})

	for (const names of [{}, { labelId: 'gone' }, { replyTo: 'gone' }]) {
		test(`a backup is restored as it was: ${JSON.stringify(names)}`, async () => {
			const device = await filled(names)
			const backup = await device.store.exportBackup()
			const other = await newDevice()
			expect(await other.store.importBackup(backup)).toMatchObject({ success: true })
			expect(await shown(other)).toEqual(await shown(device))
			// Again, onto a device that holds all of it, and then it goes on.
			expect(await other.store.importBackup(backup)).toMatchObject({ success: true })
			expect(await shown(other)).toEqual(await shown(device))
			await write('update', 'comments/c10', { body: 'edited' })
			await expectAll(other)
		}, 30_000)
	}

	test('the check of the log finds nothing wrong', async () => {
		const device = await filled({ labelId: 'gone', replyTo: 'gone' })
		const before = await shown(device)
		expect(await device.store.verifyLogIntegrity()).toMatchObject({ clean: true, quarantined: [] })
		expect(await shown(device)).toEqual(before)
		await expectAll(device)
	}, 30_000)
})

test('access rules taken away half way: the device gets everything and says so', async () => {
	const made = await setup(PAGED)
	await fill()
	await grant('d1')
	const device = await newDevice()
	await device.connect(3)
	await until(() => !device.connected(), 'the line to be cut')
	expect(await device.store.loadAccessRulesKey()).toMatch(/^kora:partial:/)
	await made.dropRules()
	await write('insert', 'comments/other', comment({ documentId: 'd3', labelId: 'nowhere' }))
	await vi.waitFor(
		async () => {
			await device.catchUp()
			expect((await device.rows('comments')).map(({ id }) => id).sort()).toEqual(
				(await made.rows('comments')).map(({ id }) => id).sort(),
			)
		},
		{ timeout: 8_000, interval: 50 },
	)
	expect(await device.rows('documents')).toHaveLength(3)
	// It goes on from there: no session starts over.
	await device.catchUp()
	const before = device.received.length
	await device.catchUp()
	await device.connect()
	await device.catchUp()
	const again = device.received.slice(before).flatMap((batch) => batch.operations)
	expect(again).toEqual([])
}, 30_000)

// Released clients let go of what was read when anything arrives for the record.
test.skipIf(CLIENT_FROM !== undefined)(
	'a record shown from a direct read stays in view while others that name it arrive first',
	async () => {
		await setup(PAGED)
		await write('insert', 'labels/p', { name: 'shown' })
		for (let i = 10; i < 25; i++) await write('insert', `comments/c${i}`, comment({ labelId: 'p' }))
		await grant('d1')
		const device = await newDevice()
		const at = { wallTime: 1_000, logical: 0, nodeId: 'server' }
		const seen = { frontier: 1, grantKey: 'g' }
		await device.store.seedRecords(
			[
				{
					collection: 'labels',
					id: 'p',
					values: { name: 'shown', kindId: null },
					fieldVersions: { name: at },
					created: at,
					latest: at,
				},
			],
			seen,
		)
		const labels = async () => (await device.rows('labels')).map(({ id }) => id)
		let hidden = 0
		for (let cut = 1; cut <= 4; cut++) {
			await device.connect(cut)
			await until(() => !device.connected(), 'the line to be cut')
			if ((await labels()).length === 0) hidden += 1
		}
		expect(hidden).toBe(0)
		await device.catchUp()
		await expectAll(device)
	},
	30_000,
)

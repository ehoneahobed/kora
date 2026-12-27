/** What the server remembers of a device must not keep the device's old sessions in memory. */
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { expect, test } from 'vitest'
import { Device, World, clientPackages, openStore, until } from './fixtures/paged-world'

setFlagsFromString('--expose-gc')
const collectGarbage = runInNewContext('gc') as () => void

const DEVICES = 12

/** Connect devices in all the ways a session can end, and return what is left of the sessions. */
async function visit(world: World): Promise<WeakRef<object>[]> {
	const sessions = (world.server as unknown as { sessions: Map<string, object> }).sessions
	const seen: WeakRef<object>[] = []
	for (let i = 0; i < DEVICES; i++) {
		const device = new Device(world, 'bob', `phone-${i}`)
		await device.open()
		// A third never answers a page, and a third is cut off in the middle of the download.
		if (i % 3 === 1) device.loses = () => true
		await device.connect(i % 3 === 2 ? 2 : undefined)
		for (const session of sessions.values()) seen.push(new WeakRef(session))
		if (i % 3 === 0) await until(() => device.status === 'synced', 'the download')
		// Half of them are closed by the server.
		if (i % 2 === 0) {
			for (const session of [...sessions.values()]) (session as { close(): void }).close()
		}
		await device.close()
		await until(() => sessions.size === 0, 'the session to end')
	}
	return seen
}

test('ended sessions can be collected, though the server remembers the line of each device', async () => {
	const world = new World(
		await clientPackages(),
		await openStore(),
		{ deliveryBatchBytes: 1_500, batchSize: 50 },
		false,
	)
	try {
		await world.store.setSchema(world.schema)
		const { apply } = world.server.getKoraContext()
		await apply({
			type: 'insert',
			collection: 'documents',
			recordId: 'd1',
			data: { title: 'd1', ownerId: 'bob' },
		})
		for (let i = 0; i < 20; i++) {
			await apply({
				type: 'insert',
				collection: 'comments',
				recordId: `c${i}`,
				data: { documentId: 'd1', body: 'x'.repeat(300) },
			})
		}
		const seen = await visit(world)
		expect(seen.length).toBe(DEVICES)
		// Collected as soon as nothing holds them, however long that takes: a session that is
		// still held stays for ever.
		await until(
			() => {
				collectGarbage()
				return seen.every((session) => session.deref() === undefined)
			},
			'the ended sessions to be collected',
			20_000,
		)
	} finally {
		await world.close()
	}
}, 60_000)

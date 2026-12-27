/**
 * What a device writes while the server narrows what it may see. The narrowing hides the records
 * outside the new grant, but not those with unsent writes: the server judges these. A write that is
 * committed while the narrowing is under way must count too, at whatever moment it comes: nothing
 * would bring the record back, for a device is not sent its own writes.
 */
import type { SyncMessage } from '@korajs/sync'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
	CLIENT_FROM,
	Device,
	type Row,
	World,
	clientPackages,
	openStore,
} from './fixtures/paged-world'

let world: World | null = null
afterEach(async () => {
	await world?.close()
	world = null
})

type Comments = ReturnType<Device['store']['collection']>
const comment = (documentId: string, body = 'x'.repeat(200)): Record<string, unknown> => ({
	documentId,
	body,
})
const apply = (
	type: 'insert' | 'update' | 'delete',
	collection: string,
	recordId: string,
	data?: Record<string, unknown>,
) =>
	(world as World).server
		.getKoraContext()
		.apply({ type, collection, recordId, ...(data ? { data } : {}) })
const grant = (id: string, role = 'view') =>
	(world as World).server.access.grant({ userId: 'bob', group: ['documents', id], role })
const revoke = (id: string) =>
	(world as World).server.access.revoke({ userId: 'bob', group: ['documents', id] })

/** Documents d1, d2 and d3 with 12 comments each; bob may see d1. */
async function setup(deliveryBatchBytes: number, related = false): Promise<Device> {
	const made = new World(
		await clientPackages(),
		await openStore(),
		{ deliveryBatchBytes, batchSize: 50 },
		related,
	)
	world = made
	await made.store.setSchema(made.schema)
	for (const id of ['d1', 'd2', 'd3']) {
		await apply('insert', 'documents', id, { title: id, ownerId: 'ann' })
		for (let i = 0; i < 12; i++) await apply('insert', 'comments', `${id}-${i}`, comment(id))
	}
	await grant('d1')
	return newDevice('bob-1')
}

async function newDevice(name: string): Promise<Device> {
	const device = new Device(world as World, 'bob', name)
	await device.open()
	world?.devices.push(device)
	return device
}

/** All devices and the server agree on what bob may read. */
async function expectAll(...devices: Device[]): Promise<Row[]> {
	const sorted = (rows: Row[]) =>
		rows.map(({ id, body }) => `${id} ${body}`).sort((a, b) => a.localeCompare(b))
	let held: Row[] = []
	for (const device of devices) {
		// Twice: what one of them wrote last reaches the others.
		for (let i = 0; i < 2; i++) await device.catchUp()
		await new Promise((resolve) => setTimeout(resolve, 100))
		await device.catchUp()
	}
	const may = sorted((await (world as World).readable('bob')).comments ?? [])
	for (const device of devices) {
		held = await device.rows('comments')
		expect(sorted(held)).toEqual(may)
		expect(device.refused.size).toBe(0)
	}
	return held
}

/** The device shows comments of that document only. */
const narrowedTo = (device: Device, id: string): Promise<void> =>
	vi.waitFor(async () => {
		const held = await device.rows('comments')
		expect(new Set(held.map(({ documentId }) => documentId))).toEqual(new Set([id]))
	}, 10_000)

type Moment = 'before the hide' | 'committed, not announced'
/**
 * Do `work` on the device at a moment of the first `step` on comments: just before the store hides,
 * after the engine decided to, or so that its write is committed and nobody was told of it yet.
 */
function during(
	device: Device,
	step: 'applyCollectionNarrowing' | 'applyScopeRetraction' | 'deferScopeRetraction',
	moment: Moment,
	work: () => Promise<unknown>,
): { done: () => boolean } {
	const store = device.store as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
	const adapter = (
		device.store as unknown as {
			adapter: { transaction: (...args: unknown[]) => Promise<unknown> }
		}
	).adapter
	const original = store[step] as (...args: unknown[]) => Promise<unknown>
	const transaction = adapter.transaction
	let done = false
	store[step] = async (...args) => {
		if (done || args[0] !== 'comments') return original.apply(device.store, args)
		done = true
		if (moment === 'before the hide') {
			await work()
			return original.apply(device.store, args)
		}
		let release = (): void => {}
		const released = new Promise<void>((resolve) => {
			release = resolve
		})
		let committed = (): void => {}
		const commit = new Promise<void>((resolve) => {
			committed = resolve
		})
		adapter.transaction = async (...given) => {
			adapter.transaction = transaction
			const result = await transaction.apply(adapter, given)
			committed()
			await released
			return result
		}
		const writing = work()
		await commit
		const result = await original.apply(device.store, args)
		release()
		await writing
		return result
	}
	return { done: () => done }
}

const SIZES = { 'in pages': 1_500, 'in one batch': 1024 * 1024 }
// The devices of a released version hide it, and show it again when the server sends it back.
for (const moment of ['before the hide', 'committed, not announced'] as const) {
	for (const [how, bytes] of Object.entries(SIZES)) {
		describe(`a write ${moment}, with the download ${how}`, () => {
			const write = (device: Device) => device.store.collection('comments')

			for (const connected of [false, true]) {
				const when = connected ? 'by a connected device' : 'as it connects'
				test(`a new record in the group it is about to get, ${when}`, async () => {
					const device = await setup(bytes)
					if (connected) {
						// Twice: the second session has nothing to narrow at its start.
						await device.catchUp()
						await device.disconnect()
						await device.catchUp()
					}
					const other = await newDevice('bob-2')
					await other.catchUp()
					// The narrowing is to groups without d2; by the time it is applied he has d2.
					device.holdUploads()
					const spy = during(device, 'applyCollectionNarrowing', moment, async () => {
						await grant('d2')
						await revoke('d1')
						await write(device).insert(comment('d2', 'mine'))
					})
					if (connected) await grant('d3')
					else await device.connect()
					// What the server sends of d2 was read before it hears of the write.
					await vi.waitFor(async () => {
						if (!device.connected()) await device.connect()
						const got = (await device.rows('comments')).map(({ documentId }) => documentId)
						expect(got).not.toContain('d1')
						// 13 with his own, which an updated device never hides.
						const least = CLIENT_FROM === undefined ? 13 : 12
						expect(got.filter((id) => id === 'd2').length).toBeGreaterThanOrEqual(least)
					}, 10_000)
					device.releaseUploads()
					const held = await expectAll(device, other)
					expect(spy.done()).toBe(true)
					expect(held.filter(({ body }) => body === 'mine')).toHaveLength(1)
				}, 40_000)
			}

			for (const kind of ['update', 'delete'] as const) {
				test(`${kind} of a record of a group that comes back`, async () => {
					const device = await setup(bytes)
					await grant('d3')
					const other = await newDevice('bob-2')
					await other.catchUp()
					await device.catchUp()
					await device.disconnect()
					await revoke('d3')
					const spy = during(device, 'applyCollectionNarrowing', moment, () =>
						kind === 'update'
							? write(device).update('d3-5', { body: 'mine' })
							: write(device).delete('d3-5'),
					)
					await device.connect()
					await grant('d3')
					const held = await expectAll(device, other)
					expect(spy.done()).toBe(true)
					expect(held.filter(({ id }) => id === 'd3-5').map(({ body }) => body)).toEqual(
						kind === 'update' ? ['mine'] : [],
					)
				}, 40_000)
			}

			test.skipIf(CLIENT_FROM !== undefined)(
				'an edit of a record that leaves for a while is judged by the server',
				async () => {
					const device = await setup(bytes)
					await device.catchUp()
					device.holdUploads()
					// With an unsent write in it, the batch is applied one record at a time.
					await write(device).update('d1-6', { body: 'mine too' })
					const spy = during(device, 'applyScopeRetraction', moment, () =>
						write(device).update('d1-5', { body: 'mine' }),
					)
					for (const id of ['d1-5', 'd1-6']) {
						await apply('update', 'comments', id, { documentId: 'd2' })
					}
					await vi.waitFor(() => expect(spy.done()).toBe(true), 10_000)
					for (const id of ['d1-5', 'd1-6']) {
						await apply('update', 'comments', id, { documentId: 'd1' })
					}
					device.releaseUploads()
					await vi.waitFor(async () => {
						const held = await expectAll(device)
						const bodies = held.map(({ body }) => body)
						expect(bodies).toContain('mine')
						expect(bodies).toContain('mine too')
					}, 10_000)
				},
				40_000,
			)
		})
	}
}

// A device of a released version shows it again, and keeps it.
describe.skipIf(CLIENT_FROM !== undefined)('a write to a group that is lost for good', () => {
	for (const [kind, silent] of [
		['update', false],
		['delete', false],
		['update', true],
		['delete', true],
	] as const) {
		const heard = silent ? ' (sync hears of it in the next session)' : ''
		test(`is refused, and a refused ${kind} does not show the record again${heard}`, async () => {
			const device = await setup(1024 * 1024)
			await grant('d3')
			await device.catchUp()
			await device.disconnect()
			const comments = device.store.collection('comments')
			await revoke('d3')
			during(device, 'applyCollectionNarrowing', 'before the hide', () =>
				kind === 'update' ? comments.update('d3-5', { body: 'mine' }) : comments.delete('d3-5'),
			)
			device.silent = silent
			await device.connect()
			if (silent) {
				await narrowedTo(device, 'd1')
				device.silent = false
				await device.disconnect()
				await device.connect()
			}
			await vi.waitFor(() => expect(device.refused.size).toBe(1), 10_000)
			await vi.waitFor(async () => {
				const held = await device.rows('comments')
				expect(new Set(held.map(({ documentId }) => documentId))).toEqual(new Set(['d1']))
				expect(held).toHaveLength(12)
			}, 5_000)
			// Nor when the refusal was the last thing it heard.
			await device.disconnect()
			await device.catchUp()
			expect(await device.rows('comments')).toHaveLength(12)
			// It is there again with the group.
			await grant('d3')
			await expect
				.poll(async () => (await device.rows('comments')).length, { timeout: 10_000 })
				.toBe(24)
		}, 40_000)
	}
})

test.skipIf(CLIENT_FROM !== undefined)(
	'a place for the record, sent for another that names it, does not keep it in view',
	async () => {
		const device = await setup(1024 * 1024, true)
		await grant('d3')
		await device.catchUp()
		await device.disconnect()
		await revoke('d3')
		device.holdUploads()
		during(device, 'applyCollectionNarrowing', 'before the hide', () =>
			device.store.collection('comments').update('d3-5', { body: 'mine' }),
		)
		await device.connect()
		await apply('insert', 'comments', 'answer', { ...comment('d1'), replyTo: 'd3-5' })
		await vi.waitFor(async () => {
			expect((await device.rows('comments')).map(({ id }) => id)).toContain('answer')
		}, 10_000)
		device.releaseUploads()
		await vi.waitFor(() => expect(device.refused.size).toBe(1), 10_000)
		await narrowedTo(device, 'd1')
	},
	40_000,
)

test.skipIf(CLIENT_FROM !== undefined).each([
	['pages', 1_500],
	['one batch', 1024 * 1024],
])(
	'rules that change and change back, with the line cut while the view narrows, hide nothing for good (%s)',
	async (_name, deliveryBatchBytes) => {
		const device = await setup(deliveryBatchBytes)
		await device.catchUp()
		await narrowedTo(device, 'd1')
		// Now he may read no comments: they are hidden, and there the line is cut.
		await world?.restart('edit')
		const store = device.store as unknown as Record<
			string,
			(...args: unknown[]) => Promise<unknown>
		>
		const narrow = store.applyCollectionNarrowing as (...args: unknown[]) => Promise<unknown>
		let cut: Promise<void> | null = null
		store.applyCollectionNarrowing = async (...args) => {
			const hidden = await narrow.apply(device.store, args)
			if (cut === null && args[0] === 'comments') {
				cut = device.disconnect()
				await new Promise((resolve) => setTimeout(resolve, 100))
			}
			return hidden
		}
		await device.connect()
		await vi.waitFor(() => expect(cut).not.toBeNull(), 10_000)
		await cut
		expect(await device.rows('comments')).toEqual([])
		await world?.restart('view')
		await device.catchUp()
		await narrowedTo(device, 'd1')
	},
	40_000,
)

describe('a record the device made, in a group its user has lost since', () => {
	const documentsOf = async (device: Device): Promise<Set<unknown>> =>
		new Set((await device.rows('comments')).map(({ documentId }) => documentId))

	test.skipIf(CLIENT_FROM !== undefined)(
		'goes, though the write is part of a download it goes through',
		async () => {
			// Cut off in its first download, before it has a place in the stream.
			const device = await setup(1_500)
			device.loses = () => device.received.length > 8
			await device.connect()
			let id = ''
			await vi.waitFor(async () => {
				id = (await device.rows('comments'))[0]?.id ?? ''
				expect(id).not.toBe('')
			}, 10_000)
			await device.disconnect()
			// Now he may write comments to d1 and not read them.
			await world?.restart('edit')
			const heard = device.received.length
			device.loses = () => device.received.length > heard
			during(device, 'applyCollectionNarrowing', 'before the hide', () =>
				device.store.collection('comments').update(id, { body: 'mine' }),
			)
			await device.connect()
			await vi.waitFor(async () => {
				expect((await device.rows('comments')).map(({ body }) => body)).toEqual(['mine'])
			}, 10_000)
			// It uploads at the start of the next session, and hears nothing else in that one.
			await device.disconnect()
			device.loses = () => true
			await device.connect()
			await vi.waitFor(async () => {
				const stored = await (world as World).rows('comments')
				expect(stored.find((row) => row.id === id)?.body).toBe('mine')
			}, 10_000)
			await device.disconnect()
			expect(device.watermark).toBe(0)
			// The one after begins at 0 again, and his edit is in it.
			device.loses = () => false
			await device.catchUp()
			await vi.waitFor(async () => expect(await device.rows('comments')).toEqual([]), 5_000)
			expect(device.refused.size).toBe(0)
		},
		40_000,
	)

	test('goes, though the loss was on its way before the answer to the write', async () => {
		const device = await setup(1024 * 1024)
		await grant('d3')
		await device.catchUp()
		await device.disconnect()
		await device.catchUp()
		// The write is stored; the group is taken away before the server says so.
		const store = (world as World).store as unknown as Record<
			string,
			(...args: unknown[]) => Promise<unknown>
		>
		const original = store.applyRemoteOperation as (...args: unknown[]) => Promise<unknown>
		store.applyRemoteOperation = async (...args) => {
			const result = await original.apply(store, args)
			if ((args[0] as { nodeId: string }).nodeId === device.store.getNodeId()) {
				store.applyRemoteOperation = original
				await revoke('d3')
				await new Promise((resolve) => setTimeout(resolve, 300))
			}
			return result
		}
		await device.store.collection('comments').insert(comment('d3', 'mine'))
		await vi.waitFor(async () => {
			expect(store.applyRemoteOperation).toBe(original)
			expect(await documentsOf(device)).toEqual(new Set(['d1']))
		}, 5_000)
		expect(device.refused.size).toBe(0)
	}, 40_000)

	test('goes, though the device heard neither of the group nor of its loss', async () => {
		const device = await setup(1024 * 1024)
		await device.catchUp()
		device.hears = 0
		await grant('d2')
		await device.store.collection('comments').insert(comment('d2', 'mine'))
		await vi.waitFor(async () => {
			const rows = await (world as World).rows('comments')
			expect(rows.some(({ body }) => body === 'mine')).toBe(true)
		}, 5_000)
		await device.disconnect()
		await revoke('d2')
		device.hears = Number.POSITIVE_INFINITY
		await device.catchUp()
		await vi.waitFor(async () => {
			expect(await documentsOf(device)).toEqual(new Set(['d1']))
		}, 5_000)
		expect(device.refused.size).toBe(0)
	}, 40_000)
})

describe('a write the server takes long to judge', () => {
	/** What the server's store does with each write of `device`, before or after it is stored. */
	const judging = (
		device: Device,
		judge: (store: () => Promise<unknown>) => Promise<unknown>,
	): void => {
		const store = (world as World).store as unknown as Record<
			string,
			(...args: unknown[]) => Promise<unknown>
		>
		const original = store.applyRemoteOperation as (...args: unknown[]) => Promise<unknown>
		store.applyRemoteOperation = (...args) => {
			const go = (): Promise<unknown> => original.apply(store, args)
			return (args[0] as { nodeId: string }).nodeId === device.store.getNodeId() ? judge(go) : go()
		}
	}
	/** Connected and up to date, with d1 (which he may edit) and `others`. */
	const connected = async (...others: string[]): Promise<Device> => {
		const device = await setup(1024 * 1024)
		await grant('d1', 'edit')
		for (const id of others) await grant(id)
		await device.catchUp()
		return device
	}
	const holds = async (device: Device, id: string): Promise<boolean> =>
		(await device.rows('comments')).some(({ documentId }) => documentId === id)
	const gate = (): { opened: Promise<void>; open: () => void } => {
		let open = (): void => {}
		const opened = new Promise<void>((resolve) => {
			open = resolve
		})
		return { opened, open }
	}

	test('does not keep what its user lost in view, and comes through afterwards', async () => {
		const device = await connected('d2')
		const { opened, open } = gate()
		let asked = false
		judging(device, async (go) => {
			asked = true
			await opened
			return go()
		})
		await device.store.collection('comments').update('d1-1', { body: 'mine' })
		await vi.waitFor(() => expect(asked).toBe(true))
		await revoke('d2')
		await vi.waitFor(async () => expect(await holds(device, 'd2')).toBe(false), 2_000)
		// A session that begins meanwhile is no different.
		await grant('d3')
		await device.disconnect()
		await revoke('d3')
		await device.connect()
		await vi.waitFor(async () => expect(await holds(device, 'd3')).toBe(false), 2_000)
		open()
		expect((await expectAll(device)).find(({ id }) => id === 'd1-1')?.body).toBe('mine')
	}, 30_000)

	test('nothing of a group given and taken away meanwhile is sent after it is gone', async () => {
		const device = await connected()
		const { opened, open } = gate()
		judging(device, async (go) => {
			await opened
			return go()
		})
		await device.store.collection('comments').update('d1-1', { body: 'mine' })
		await grant('d2')
		await vi.waitFor(async () => expect(await holds(device, 'd2')).toBe(true), 2_000)
		await revoke('d2')
		const told = device.received.length
		await apply('update', 'comments', 'd2-1', { body: 'secret' })
		await vi.waitFor(async () => expect(await holds(device, 'd2')).toBe(false), 2_000)
		open()
		await expectAll(device)
		const since = device.received.slice(told).flatMap(({ operations }) => operations)
		expect(since.filter(({ recordId }) => recordId.startsWith('d2'))).toEqual([])
	}, 30_000)

	test('is stored, and its record leaves the view before the device has the answer', async () => {
		const device = await connected()
		await grant('d3', 'edit')
		await device.catchUp()
		await vi.waitFor(async () => expect(await holds(device, 'd3')).toBe(true))
		const { opened, open } = gate()
		let stored = false
		judging(device, async (go) => {
			const result = await go()
			stored = true
			await opened
			return result
		})
		await device.store.collection('comments').update('d3-1', { body: 'mine' })
		await vi.waitFor(() => expect(stored).toBe(true))
		await revoke('d3')
		await vi.waitFor(async () => {
			const left = (await device.rows('comments')).filter(({ documentId }) => documentId === 'd3')
			expect(left.length).toBeLessThanOrEqual(1)
		}, 2_000)
		open()
		await vi.waitFor(async () => expect(await holds(device, 'd3')).toBe(false), 5_000)
		await expectAll(device)
	}, 30_000)

	test('many small edits after a narrowing cost one copy of the record at most', async () => {
		const device = await connected('d3')
		await apply('insert', 'comments', 'big', comment('d1', 'b'.repeat(20_000)))
		await device.catchUp()
		await revoke('d3')
		await vi.waitFor(async () => expect(await holds(device, 'd3')).toBe(false), 5_000)
		await vi.waitFor(async () => expect(await device.rows('comments')).toHaveLength(13), 5_000)
		const told = device.received.length
		for (let i = 0; i < 40; i++) {
			await device.store.collection('comments').update('big', { labelId: `l${i}` })
			await new Promise((resolve) => setTimeout(resolve, 5))
		}
		await expectAll(device)
		const writes = await (world as World).store.getRecordOperations?.('comments', 'big')
		expect(writes).toHaveLength(41)
		const back = device.received.slice(told).flatMap(({ operations }) => operations)
		// A released client does not say which of its writes the narrowing can have met.
		expect(back.filter(({ recordId }) => recordId === 'big').length).toBeLessThanOrEqual(
			CLIENT_FROM === undefined ? 0 : 1,
		)
	}, 30_000)
})

describe('a write that was stored, and the line died before the answer', () => {
	const isAnswer = (message: SyncMessage): boolean => message.type === 'acknowledgment'
	const retracts = (message: SyncMessage): boolean =>
		message.type === 'operation-batch' && (message.retractions?.length ?? 0) > 0
	const mine = async (): Promise<Row[]> =>
		(await (world as World).rows('comments')).filter(({ body }) => String(body).startsWith('mine'))

	/**
	 * A device that has d1 and d2, whose `writes` are stored without it knowing. It is offline.
	 * The stream has been past them, with something else.
	 */
	async function unanswered(
		deliveryBatchBytes: number,
		writes: (comments: Comments) => Promise<unknown>,
		stored = 1,
	): Promise<Device> {
		const device = await setup(deliveryBatchBytes)
		await grant('d2')
		await device.catchUp()
		await device.disconnect()
		// Made offline, so that they go in one upload. The answer is lost and the line stays: the
		// stream goes on.
		await writes(device.store.collection('comments'))
		device.drops = isAnswer
		await device.connect()
		await vi.waitFor(async () => expect(await mine()).toHaveLength(stored), 5_000)
		await apply('update', 'comments', 'd1-0', { body: 'later' })
		await vi.waitFor(async () => {
			expect((await device.rows('comments')).some(({ body }) => body === 'later')).toBe(true)
		}, 5_000)
		await device.disconnect()
		device.drops = () => false
		return device
	}

	const several = async (comments: Comments): Promise<void> => {
		await comments.insert(comment('d2', 'mine 1'))
		await comments.insert(comment('d2', 'mine 2'))
		await comments.update('d2-3', { body: 'mine 3' })
		await comments.update('d2-3', { body: 'mine 4' })
		await comments.update('d1-3', { body: 'mine 5' })
	}

	for (const [how, bytes] of Object.entries(SIZES)) {
		test(`goes with its group, inserted, updated and several of them (${how})`, async () => {
			const device = await unanswered(bytes, several, 4)
			await revoke('d2')
			await device.catchUp()
			await narrowedTo(device, 'd1')
			const held = await expectAll(device)
			expect(held.find(({ id }) => id === 'd1-3')?.body).toBe('mine 5')
		}, 40_000)

		test(`goes too when a large group comes at the same time (${how})`, async () => {
			const device = await unanswered(bytes, several, 4)
			await revoke('d2')
			await grant('d3')
			await device.catchUp()
			const held = await expectAll(device)
			expect(held.some(({ documentId }) => documentId === 'd2')).toBe(false)
		}, 40_000)

		// Whatever arrives before the line dies again, the device is told in the end.
		for (const [when, dies] of [
			['before the retraction', retracts],
			['between the retraction and the answer', isAnswer],
			['right after the answer', null],
		] as const) {
			test(`goes when the line is cut again ${when} (${how})`, async () => {
				const device = await unanswered(bytes, several, 4)
				await revoke('d2')
				let cut = false
				let last = false
				device.carries = (message) => {
					if (dies === null ? last : dies(message)) cut = true
					if (isAnswer(message)) last = true
					return !cut
				}
				await device.connect()
				if (dies === null) {
					// The next message, whichever it is, finds the line dead.
					await vi.waitFor(() => expect(last).toBe(true), 5_000)
					await apply('update', 'comments', 'd1-0', { body: 'again' })
				}
				await vi.waitFor(() => expect(cut).toBe(true), 5_000)
				await device.disconnect()
				device.carries = () => true
				await device.catchUp()
				await narrowedTo(device, 'd1')
				await expectAll(device)
			}, 40_000)
		}

		test(`stays when the group came back meanwhile (${how})`, async () => {
			const device = await unanswered(bytes, several, 4)
			await revoke('d2')
			await grant('d2')
			await device.catchUp()
			const held = await expectAll(device)
			expect(held.filter(({ documentId }) => documentId === 'd2')).toHaveLength(14)
			expect(device.received.filter(retracts)).toEqual([])
		}, 40_000)
	}

	test('waits for its answer until the retraction arrived, so a line that dies then loses nothing', async () => {
		const device = await unanswered(1024 * 1024, several, 4)
		await revoke('d2')
		let lost = false
		device.drops = (message) => {
			lost ||= retracts(message)
			return retracts(message)
		}
		await device.connect()
		await vi.waitFor(() => expect(lost).toBe(true), 5_000)
		// Time enough to take in whatever else it was sent.
		await new Promise((resolve) => setTimeout(resolve, 500))
		await device.disconnect()
		device.drops = () => false
		await device.catchUp()
		await narrowedTo(device, 'd1')
		await expectAll(device)
	}, 40_000)

	test('goes from a device that was complete already, which then hears that it still is', async () => {
		const device = await unanswered(1024 * 1024, several, 4)
		await revoke('d2')
		const before = device.received.length
		const since = () => device.received.slice(before)
		device.holdUploads()
		await device.connect()
		await vi.waitFor(() => expect(since().some(({ isFinal }) => isFinal)).toBe(true), 5_000)
		device.releaseUploads()
		await vi.waitFor(() => {
			// A batch that removes records takes the device's word for being complete away.
			const retracted = since().findIndex(retracts)
			expect(retracted).toBeGreaterThanOrEqual(0)
			expect(
				since()
					.slice(retracted)
					.some(({ isFinal }) => isFinal),
			).toBe(true)
		}, 5_000)
		await narrowedTo(device, 'd1')
		await expectAll(device)
	}, 40_000)

	test('a retraction that got lost is sent again', async () => {
		const device = await unanswered(1024 * 1024, several, 4)
		await revoke('d2')
		let lost = 0
		device.loses = (message) => retracts(message) && lost++ === 0
		await device.catchUp()
		await vi.waitFor(() => expect(lost).toBeGreaterThan(1), 10_000)
		await narrowedTo(device, 'd1')
		await expectAll(device)
	}, 40_000)

	test.skipIf(CLIENT_FROM !== undefined)(
		'its record stays while the device has a later write of it that is unsent',
		async () => {
			const device = await unanswered(1024 * 1024, (comments) =>
				comments.update('d2-3', { body: 'mine' }),
			)
			await revoke('d2')
			let edited: Promise<unknown> | null = null
			// Written when the retraction is about to be applied, and held on its way.
			during(device, 'deferScopeRetraction', 'before the hide', async () => {
				device.holdUploads()
				edited = device.store.collection('comments').update('d2-3', { body: 'mine, later' })
				await edited
			})
			await device.connect()
			await vi.waitFor(() => expect(edited).not.toBeNull(), 10_000)
			await new Promise((resolve) => setTimeout(resolve, 500))
			const held = await device.rows('comments')
			expect(held.filter(({ documentId }) => documentId === 'd2').map(({ body }) => body)).toEqual([
				'mine, later',
			])
			// The server refuses it: he may not write there any more.
			device.releaseUploads()
			await vi.waitFor(() => expect(device.refused.size).toBe(1), 10_000)
			await narrowedTo(device, 'd1')
		},
		40_000,
	)
})

/**
 * A device that is added again, under another account and node, after the server was put back
 * from an older copy. What it had sent before is gone from the server, and the new account may
 * not send the old node's operations as they are: every write reaches the server once, or the
 * device says that it could not be sent.
 */
import 'fake-indexeddb/auto'
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { op } from '@korajs/core'
import type { KoraEvent } from '@korajs/core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { KoraSyncServer, createSqliteServerStore } from '../../../packages/server/src/index'
import { ClockDevice, Person } from '../support/clock-device'
import { SERVER_WORLD, installClocks, resetClocks, trueNow, world } from '../support/clock-world'

vi.mock('../../src/create-sync-transport', async () => {
	const { LineTransport } = await import('../support/clock-world')
	return { createSyncTransport: () => new LineTransport() }
})

const DAY = 24 * 60 * 60 * 1_000

let dir = ''
let server: KoraSyncServer
const devices: ClockDevice[] = []
let restoreClocks = (): void => {}

const settle = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const boot = (historyEpoch: string, takesBack = false): void => {
	server = world.run(
		SERVER_WORLD,
		() =>
			new KoraSyncServer({
				store: createSqliteServerStore({ filename: join(dir, 'server.db'), nodeId: 'server' }),
				historyEpoch,
				...(takesBack
					? { acceptResuppliedHistory: { until: new Date(trueNow() + 30 * DAY) } }
					: {}),
			}),
	)
	for (const each of devices) each.line.server = server
}
const halt = async (): Promise<void> => {
	for (const each of devices) each.online(false)
	await settle(30)
	await world.run(SERVER_WORLD, () => server.stop())
}
const copy = (from: string, to: string): void => {
	for (const end of ['', '-wal', '-shm']) {
		if (existsSync(to + end)) rmSync(to + end)
		if (existsSync(from + end)) copyFileSync(from + end, to + end)
	}
}
const device = async (name: string, person = new Person(name)): Promise<ClockDevice> => {
	const made = new ClockDevice(name, dir, server, { person })
	devices.push(made)
	await made.start()
	return made
}
const eventually = (check: () => Promise<void> | void): Promise<void> =>
	vi.waitFor(check, { timeout: 5_000, interval: 5 })
const numbers = async (on: ClockDevice): Promise<unknown[]> =>
	(await on.all('sales')).map((row) => row.n).sort()
const stock = async (on: ClockDevice, id: string): Promise<unknown> =>
	(await on.get('items', id))?.stock
const repaired = (on: ClockDevice): KoraEvent[] =>
	on.events.filter((e) => e.type === 'sync:local-node' && e.action === 'retired-repaired')
const report = (on: ClockDevice) =>
	on.run((app) => app.getSyncEngine()?.getHistoryEpoch()?.report ?? null)

beforeAll(() => {
	restoreClocks = installClocks()
})
afterAll(() => restoreClocks())
beforeEach(() => {
	resetClocks()
	dir = mkdtempSync(join(tmpdir(), 'kora-again-'))
})
afterEach(async () => {
	for (const each of devices.splice(0)) await each.stop()
	await world.run(SERVER_WORLD, () => server.stop())
	rmSync(dir, { recursive: true, force: true })
})

/** Another account signs in, hence another node. */
async function become(on: ClockDevice, person: Person, name: string): Promise<void> {
	const node = (): string => on.run((app) => app.getStore().getNodeId())
	const before = node()
	on.run(() => person.become(name))
	await eventually(() => expect(node()).not.toBe(before))
}

/** The device is added again under another account, which gets the work of the first. */
async function addAgain(on: ClockDevice, person: Person): Promise<void> {
	await become(on, person, `${on.name}-again`)
	on.online(true)
	await on.synced()
	await on.handOver()
	await eventually(() => expect(repaired(on).length).toBeGreaterThan(0))
	await on.synced()
}

/**
 * `b` joins after the backup, sells once and takes 1 from the stock while it is connected, and
 * once more, with 4, while it is not. Then the server is put back.
 */
async function restored(takesBack: boolean, witness: boolean) {
	boot('before')
	const a = await device('a')
	const item = await a.insert('items', { stock: 100 })
	await a.synced()
	await halt()
	copy(join(dir, 'server.db'), join(dir, 'copy.db'))
	boot('before')
	const person = new Person('b')
	const b = await device('b', person)
	await eventually(async () => expect(await stock(b, item.id)).toBe(100))
	await b.insert('sales', { n: 1 })
	await b.update('items', item.id, { stock: op.increment(-1) })
	await b.synced()
	if (witness) {
		a.online(true)
		await eventually(async () => {
			expect(await numbers(a)).toEqual([1])
			expect(await stock(a, item.id)).toBe(99)
		})
	}
	b.online(false)
	await b.insert('sales', { n: 2 })
	await b.update('items', item.id, { stock: op.increment(-4) })
	const mine = await b.operations()
	await halt()
	copy(join(dir, 'copy.db'), join(dir, 'server.db'))
	boot('after', takesBack)

	return { a, b, item, mine, person, addAgain: () => addAgain(b, person) }
}

describe('a device added again after the server was put back', () => {
	test.each([
		['seen by nobody else', false],
		['which another device holds', true],
	])(
		'sends the records the server had acknowledged and lost, %s',
		async (_name, witness) => {
			const { a, b, item, mine, addAgain } = await restored(false, witness)
			await addAgain()
			a.online(true)
			await a.synced()
			const fresh = await device('fresh')
			await fresh.synced()
			for (const each of [a, b, fresh]) {
				await eventually(async () => expect(await numbers(each), each.name).toEqual([1, 2]))
			}
			// The first stock change may be on another device already, where a copy would count
			// again: it stays where it is, and the device says so.
			await eventually(async () => expect(await stock(fresh, item.id)).toBe(96))
			expect(await stock(b, item.id)).toBe(95)
			expect(await stock(a, item.id)).toBe(witness ? 95 : 96)

			const lost = mine.find((each) => each.type === 'update')
			const missing = [
				{
					operationId: lost?.id,
					nodeId: lost?.nodeId,
					collection: 'items',
					recordId: item.id,
					reason: 'counts-twice',
				},
			]
			expect(repaired(b)).toEqual([
				expect.objectContaining({
					operationCount: 4,
					storedCount: 0,
					reauthoredCount: 3,
					unrecovered: missing,
				}),
			])
			expect(report(b)).toMatchObject({ unrecovered: missing, unrecoveredCount: 1 })
			// It is still told after a restart.
			await b.restart()
			await b.synced()
			expect(report(b)).toMatchObject({ unrecovered: missing, unrecoveredCount: 1 })
		},
		30_000,
	)

	test('gives them back as they are to a server that takes them', async () => {
		const { a, b, item, mine, addAgain } = await restored(true, true)
		await addAgain()
		a.online(true)
		await a.synced()
		const fresh = await device('fresh')
		await fresh.synced()
		for (const each of [a, b, fresh]) {
			await eventually(async () => {
				expect(await numbers(each), each.name).toEqual([1, 2])
				expect(await stock(each, item.id), each.name).toBe(95)
			})
			const ids = (await each.operations()).map((one) => one.id)
			expect(ids, each.name).toEqual(
				expect.arrayContaining(mine.filter((one) => one.sequenceNumber <= 2).map((one) => one.id)),
			)
		}
		expect(report(b)).toMatchObject({ unrecovered: [], unrecoveredCount: 0 })
	}, 30_000)

	test('gives them back after a second restore that says so', async () => {
		const { a, b, item, mine, addAgain } = await restored(false, true)
		await addAgain()
		await halt()
		boot('after, and takes them back', true)
		for (const each of devices) each.online(true)
		const fresh = await device('fresh')
		for (const each of [a, b, fresh]) {
			await each.synced()
			await eventually(async () => {
				expect(await numbers(each), each.name).toEqual([1, 2])
				expect(await stock(each, item.id), each.name).toBe(95)
			})
		}
		const lost = mine.find((each) => each.type === 'update')
		expect((await fresh.operations()).map((one) => one.id)).toContain(lost?.id)
	}, 30_000)

	test('keeps what somebody else had sent from it for them, and they send it as it was', async () => {
		boot('before')
		const person = new Person('one')
		const b = await device('b', person)
		await b.synced()
		await halt()
		copy(join(dir, 'server.db'), join(dir, 'copy.db'))
		boot('before')
		b.online(true)
		await b.insert('sales', { n: 1 })
		await b.synced()
		const [first] = await b.operations()
		const node = (): string => b.run((app) => app.getStore().getNodeId())
		const before = node()
		b.run(() => person.become('two'))
		await eventually(() => expect(node()).not.toBe(before))
		// Nothing of the first one is left to send: the device forgets that node.
		await b.restart()
		await b.synced()
		expect((await b.run((app) => app.getStore().listLocalNodes())).length).toBe(1)
		await halt()
		copy(join(dir, 'copy.db'), join(dir, 'server.db'))
		boot('after')
		b.online(true)
		await eventually(() =>
			expect(b.status().heldNodes).toMatchObject([
				{ nodeId: before, operationCount: 1, reason: 'other-user', principal: 'one' },
			]),
		)
		b.run(() => person.become('one'))
		await eventually(() => expect(b.status().heldNodes ?? []).toEqual([]))
		await b.synced()
		const fresh = await device('fresh')
		await eventually(async () => expect(await numbers(fresh)).toEqual([1]))
		expect((await fresh.operations()).map((one) => one.id)).toEqual([first?.id])
	}, 30_000)

	test.each([
		['and no restore ever', 0, false],
		['after a restore', 1, false],
		['after a restore, then a restart', 1, true],
		['after two restores in a row', 2, false],
	])(
		'counts a change once that was sent into a dead line, %s',
		async (_name, restores, restart) => {
			boot('before')
			const person = new Person('b')
			const b = await device('b', person)
			const item = await b.insert('items', { stock: 100 })
			await b.synced()
			for (let i = 0; i < restores; i++) {
				await halt()
				boot(`after ${i}`)
				b.online(true)
				await b.insert('sales', { n: i })
				await b.synced()
				await eventually(() => expect(report(b)?.epoch).toBe(`after ${i}`))
			}
			await b.sendIntoDeadLine(() => b.update('items', item.id, { stock: op.increment(-7) }))
			if (restart) await b.restart()
			await addAgain(b, person)
			const fresh = await device('fresh')
			await eventually(async () => expect(await stock(fresh, item.id)).toBe(93))
			expect(await stock(b, item.id)).toBe(93)
			expect(repaired(b)).toEqual([expect.objectContaining({ reauthoredCount: 1 })])
			expect(report(b)?.unrecoveredCount ?? 0).toBe(0)
		},
		30_000,
	)

	test.each([
		['one restore', 1, false],
		['one restore and a restart', 1, true],
		['two restores, the change sent again in between', 2, true],
	])(
		'never counts a change twice that another device holds and whose answer was lost: %s',
		async (_name, restores, restart) => {
			boot('before')
			const a = await device('a')
			const item = await a.insert('items', { stock: 100 })
			await a.synced()
			await halt()
			copy(join(dir, 'server.db'), join(dir, 'copy.db'))
			boot('before')
			a.online(true)
			const person = new Person('b')
			const b = await device('b', person)
			await eventually(async () => expect(await stock(b, item.id)).toBe(100))
			await b.synced()
			await a.synced()
			b.line.deaf = true
			await b.update('items', item.id, { stock: op.increment(-7) })
			await eventually(async () => expect(await stock(a, item.id)).toBe(93))
			const change = (await b.operations()).find((each) => each.type === 'update')
			for (let i = 0; i < restores; i++) {
				if (i > 0) {
					// It goes to the next server as well, which never gets it.
					b.line.dead = true
					b.line.swallowed = 0
					b.online(true)
					await eventually(() => expect(b.line.swallowed).toBeGreaterThan(0))
				}
				await halt()
				b.line.dead = false
				b.line.deaf = false
				copy(join(dir, 'copy.db'), join(dir, 'server.db'))
				boot(`after ${i}`)
				if (restart) await b.restart()
			}
			await addAgain(b, person)
			a.online(true)
			await a.synced()
			const fresh = await device('fresh')
			await fresh.synced()
			expect(await stock(a, item.id)).toBe(93)
			expect(await stock(b, item.id)).toBe(93)
			expect(repaired(b)).toEqual([
				expect.objectContaining({
					reauthoredCount: 0,
					unrecovered: [expect.objectContaining({ operationId: change?.id })],
				}),
			])
			expect((await a.operations()).filter((each) => each.type === 'update')).toHaveLength(1)
		},
		30_000,
	)

	test('waits with its copies until the server had the chance to take the first ones back', async () => {
		const { b, item, mine, person } = await restored(false, true)
		await become(b, person, 'b-again')
		b.online(true)
		await b.synced()
		await eventually(() => expect(report(b)?.epoch).toBe('after'))
		await halt()
		boot('after, and takes them back', true)
		// Handed over before the device reaches that server: its first session is told of the
		// new epoch, and asked which of the earlier account's writes to copy.
		await expect(b.handOver()).rejects.toThrow('no line')
		await b.restart()
		b.online(true)
		await eventually(() => expect(repaired(b).length).toBeGreaterThan(0))
		await b.synced()
		const fresh = await device('fresh')
		await eventually(async () => expect(await stock(fresh, item.id)).toBe(95))
		expect((await fresh.operations()).map((one) => one.id)).toEqual(
			expect.arrayContaining(mine.filter((one) => one.sequenceNumber <= 2).map((one) => one.id)),
		)
		expect(report(b)).toMatchObject({ unrecovered: [], unrecoveredCount: 0 })
	}, 30_000)

	test('gives back after a second restore what nobody was given after the first', async () => {
		const { b, item, mine, person } = await restored(false, true)
		await become(b, person, 'b-again')
		b.online(true)
		await b.synced()
		await eventually(() => expect(report(b)?.epoch).toBe('after'))
		await halt()
		boot('after, and takes them back', true)
		b.online(true)
		await eventually(() => expect(report(b)?.epoch).toBe('after, and takes them back'))
		await b.synced()
		const fresh = await device('fresh')
		await eventually(async () => expect(await stock(fresh, item.id)).toBe(99))
		expect((await fresh.operations()).map((one) => one.id)).toEqual(
			expect.arrayContaining(mine.filter((one) => one.sequenceNumber <= 2).map((one) => one.id)),
		)
	}, 30_000)
})

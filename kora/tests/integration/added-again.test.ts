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

	/** The device is added again: another account, hence another node. */
	const addAgain = async (name: string): Promise<void> => {
		const node = (): string => b.run((app) => app.getStore().getNodeId())
		const before = node()
		b.run(() => person.become(name))
		await eventually(() => expect(node()).not.toBe(before))
		b.online(true)
		await b.synced()
		await b.handOver()
		await eventually(() => expect(repaired(b).length).toBeGreaterThan(0))
		await b.synced()
	}
	return { a, b, item, mine, addAgain }
}

describe('a device added again after the server was put back', () => {
	test.each([
		['seen by nobody else', false],
		['which another device holds', true],
	])(
		'sends the records the server had acknowledged and lost, %s',
		async (_name, witness) => {
			const { a, b, item, mine, addAgain } = await restored(false, witness)
			await addAgain('b-again')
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
		await addAgain('b-again')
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
		await addAgain('b-again')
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
})

/**
 * Clock corrections beside a server that was put back from an older copy, and changes that
 * belong together. A write that may have been shared never gets a second identity: a device
 * that holds the first would count its increments twice.
 */
import 'fake-indexeddb/auto'
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { op } from '@korajs/core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { KoraSyncServer, createSqliteServerStore } from '../../../packages/server/src/index'
import { ClockDevice } from '../support/clock-device'
import {
	SERVER_WORLD,
	installClocks,
	resetClocks,
	sleepAll,
	trueNow,
	world,
} from '../support/clock-world'

vi.mock('../../src/create-sync-transport', async () => {
	const { LineTransport } = await import('../support/clock-world')
	return { createSyncTransport: () => new LineTransport() }
})

const SECOND = 1_000
const MINUTE = 60 * SECOND
const DAY = 24 * 60 * MINUTE

let dir = ''
let server: KoraSyncServer
const devices: ClockDevice[] = []
let restoreClocks = (): void => {}

const settle = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const boot = (historyEpoch?: string): void => {
	server = world.run(
		SERVER_WORLD,
		() =>
			new KoraSyncServer({
				store: createSqliteServerStore({ filename: join(dir, 'server.db'), nodeId: 'server' }),
				...(historyEpoch
					? {
							historyEpoch,
							acceptResuppliedHistory: { until: new Date(trueNow() + 30 * DAY) },
						}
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
const device = async (name: string, offset = 0): Promise<ClockDevice> => {
	const made = new ClockDevice(name, dir, server, { offset })
	devices.push(made)
	await made.start()
	return made
}
const shows = (on: ClockDevice, id: string, field: string, value: unknown): Promise<void> =>
	vi.waitFor(async () => expect((await on.get('items', id))?.[field]).toBe(value), {
		timeout: 5_000,
		interval: 5,
	})

beforeAll(() => {
	restoreClocks = installClocks()
})
afterAll(() => restoreClocks())
beforeEach(() => {
	resetClocks()
	dir = mkdtempSync(join(tmpdir(), 'kora-shared-'))
})
afterEach(async () => {
	for (const each of devices.splice(0)) await each.stop()
	SERVER_WORLD.offset = 0
	await world.run(SERVER_WORLD, () => server.stop())
	rmSync(dir, { recursive: true, force: true })
})

describe('a server put back from an older copy', () => {
	const epochs = [
		['and says so', 'before', 'after'],
		['and says nothing', undefined, undefined],
	] as const

	/** The ids of the operations that change the stock. */
	const sales = async (on: ClockDevice): Promise<string[]> =>
		(await on.operations())
			.filter((each) => each.type === 'update')
			.map((each) => each.id)
			.sort()

	/** Everybody shows the same count, and each sale is there once, under its first id. */
	const countedOnce = async (id: string, stock: number, before: string[]): Promise<void> => {
		for (const each of devices) await each.synced()
		await settle(200)
		const counts = await Promise.all(devices.map((each) => each.get('items', id)))
		expect(counts.map((row) => row?.stock)).toEqual(devices.map(() => stock))
		for (const each of devices) {
			expect(await sales(each), each.name).toEqual(expect.arrayContaining(before))
		}
	}

	test.each(epochs)(
		'%s: one write of a fast clock waits beside them',
		async (_name, first, second) => {
			boot(first)
			const a = await device('a')
			const b = await device('b')
			const item = await a.insert('items', { stock: 10 })
			await shows(b, item.id, 'stock', 10)
			await halt()
			copy(join(dir, 'server.db'), join(dir, 'copy.db'))
			boot(first)
			for (const each of devices) each.online(true)
			await a.update('items', item.id, { stock: op.increment(-1) })
			await a.update('items', item.id, { stock: op.increment(-2) })
			await shows(b, item.id, 'stock', 7)
			await a.synced()
			const before = await sales(a)
			await halt()
			copy(join(dir, 'copy.db'), join(dir, 'server.db'))
			a.world.offset = 10 * MINUTE
			await a.restart()
			await a.insert('sales', { n: 1 })
			a.world.offset = 0
			await a.restart()
			boot(second)
			for (const each of devices) each.online(true)
			await countedOnce(item.id, 7, before)
		},
		30_000,
	)

	test.each(epochs)(
		'%s: a clock that ran ahead meanwhile',
		async (_name, first, second) => {
			boot(first)
			const a = await device('a')
			const b = await device('b')
			const item = await a.insert('items', { stock: 10 })
			await shows(b, item.id, 'stock', 10)
			await halt()
			copy(join(dir, 'server.db'), join(dir, 'copy.db'))
			boot(first)
			for (const each of devices) each.online(true)
			await a.update('items', item.id, { stock: op.increment(-1) })
			await a.update('items', item.id, { stock: op.increment(-2) })
			await shows(b, item.id, 'stock', 7)
			await a.synced()
			const before = await sales(a)
			await halt()
			copy(join(dir, 'copy.db'), join(dir, 'server.db'))
			boot(second)
			a.world.offset = 5 * MINUTE
			await a.restart()
			await a.insert('sales', { n: 1 })
			// The line is cut a few times while the device sends what the server lost.
			for (const ms of [2, 4, 7, 11]) {
				a.online(true)
				await settle(ms)
				a.online(false)
				await a.insert('sales', { n: ms })
			}
			for (const each of devices) each.online(true)
			await countedOnce(item.id, 7, before)
		},
		30_000,
	)

	test.each(epochs)(
		'%s: writes made after a small leap of the clock',
		async (_name, first, second) => {
			boot(first)
			const a = await device('a')
			const b = await device('b')
			const item = await a.insert('items', { stock: 10 })
			await shows(b, item.id, 'stock', 10)
			await halt()
			copy(join(dir, 'server.db'), join(dir, 'copy.db'))
			boot(first)
			for (const each of devices) each.online(true)
			await a.synced()
			await b.synced()
			// The clock leaps by less than the server minds: these writes are taken, and shared.
			a.world.offset = 30 * SECOND
			await a.update('items', item.id, { stock: op.increment(-1) })
			await a.update('items', item.id, { stock: op.increment(-2) })
			await shows(b, item.id, 'stock', 7)
			await a.synced()
			const before = await sales(a)
			await halt()
			copy(join(dir, 'copy.db'), join(dir, 'server.db'))
			boot(second)
			for (const each of devices) each.online(true)
			await countedOnce(item.id, 7, before)
		},
		30_000,
	)

	test.each(epochs)(
		'%s: a server clock that ran ahead, put right as well',
		async (_name, first, second) => {
			SERVER_WORLD.offset = 3 * SECOND
			boot(first)
			const a = await device('a')
			const b = await device('b')
			const item = await a.insert('items', { stock: 10 })
			await shows(b, item.id, 'stock', 10)
			await halt()
			copy(join(dir, 'server.db'), join(dir, 'copy.db'))
			SERVER_WORLD.offset = 10 * MINUTE
			boot(first)
			for (const each of devices) each.online(true)
			await a.synced()
			await a.update('items', item.id, { stock: op.increment(-1) })
			await a.update('items', item.id, { stock: op.increment(-2) })
			await shows(b, item.id, 'stock', 7)
			await a.synced()
			const before = await sales(a)
			await halt()
			copy(join(dir, 'copy.db'), join(dir, 'server.db'))
			SERVER_WORLD.offset = 0
			boot(second)
			for (const each of devices) each.online(true)
			await settle(300)
			// The server cannot take them yet. They keep their ids, and nobody counts them twice.
			for (const each of devices) {
				expect((await each.get('items', item.id))?.stock, each.name).toBe(7)
				expect(await sales(each), each.name).toEqual(before)
			}
			await vi.waitFor(() => {
				const { status, reason, waitsUntil } = a.status()
				expect(status).toBe('clock-error')
				expect(reason).toBe('change-from-future')
				// Stamped 10 minutes ahead, taken from a minute before that.
				expect(Math.abs((waitsUntil ?? 0) - trueNow() - 9 * MINUTE)).toBeLessThan(5 * SECOND)
			})
			expect(a.status().pendingOperations).toBeGreaterThan(0)
			sleepAll(11 * MINUTE)
			await a.insert('sales', { n: 1 })
			for (const each of devices) {
				each.online(false)
				each.online(true)
			}
			await countedOnce(item.id, 7, before)
		},
		30_000,
	)
})

describe('changes that belong together', () => {
	test.each([
		['put right before the last of them', 0],
		['put right after them all', 10 * MINUTE],
	])(
		'a fast clock, %s: the total comes after the record',
		async (_name, later) => {
			boot()
			const a = await device('a')
			const b = await device('b')
			await a.synced()
			a.online(false)
			a.world.offset = 10 * MINUTE
			await a.restart()
			// Created with nothing, then counted up, as a sale is: one write each.
			const one = await a.insert('items', { price: 0 })
			const two = await a.insert('items', { price: 0 })
			await a.update('items', one.id, { price: 5 })
			a.world.offset = later
			await a.restart()
			await a.update('items', one.id, { price: 7 })
			await a.update('items', two.id, { price: 9 })
			a.world.offset = 0
			a.online(true)
			await a.synced()
			await shows(b, one.id, 'price', 7)
			await shows(b, two.id, 'price', 9)
			await settle(50)
			expect((await a.get('items', one.id))?.price).toBe(7)
			expect((await a.get('items', two.id))?.price).toBe(9)
		},
		20_000,
	)

	test('written just before the clock is put right: what follows stays after it', async () => {
		// The first may be stored already, so it stays as it is.
		boot()
		const a = await device('a')
		const b = await device('b')
		await a.synced()
		a.world.offset = 50 * SECOND
		const item = await a.insert('items', { price: 0 })
		a.online(false)
		a.world.offset = 0
		await a.update('items', item.id, { price: 9 })
		a.online(true)
		await a.synced()
		await shows(b, item.id, 'price', 9)
		await settle(50)
		expect((await a.get('items', item.id))?.price).toBe(9)
	}, 20_000)
})

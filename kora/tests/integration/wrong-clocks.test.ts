/**
 * Devices whose clocks are wrong, over a real server: a change keeps meaning the time it was
 * made at, whatever day it is sent, and no wrong clock (the server's included) stops them.
 */
import 'fake-indexeddb/auto'
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { op } from '@korajs/core'
import type { SyncMessage } from '@korajs/sync'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import {
	KoraSyncServer,
	MemoryServerStore,
	createSqliteServerStore,
} from '../../../packages/server/src/index'
import { ClockDevice, Person, shopSchema } from '../support/clock-device'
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

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

let dir = ''
let server: KoraSyncServer
const devices: ClockDevice[] = []
let restoreClocks = (): void => {}

const device = async (
	name: string,
	options: ConstructorParameters<typeof ClockDevice>[3] = {},
): Promise<ClockDevice> => {
	const made = new ClockDevice(name, dir, server, options)
	devices.push(made)
	await made.start()
	return made
}
const settle = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
/** Wait until `on` shows `value` in a field. */
const shows = (on: ClockDevice, id: string, field: string, value: unknown): Promise<void> =>
	vi.waitFor(async () => expect((await on.get('items', id))?.[field]).toBe(value), {
		timeout: 5_000,
		interval: 5,
	})
const setServerClock = (offset: number): void => {
	SERVER_WORLD.offset = offset
}

beforeAll(() => {
	restoreClocks = installClocks()
})
afterAll(() => restoreClocks())
beforeEach(() => {
	resetClocks()
	dir = mkdtempSync(join(tmpdir(), 'kora-clocks-'))
	server = world.run(
		SERVER_WORLD,
		() => new KoraSyncServer({ store: new MemoryServerStore('server') }),
	)
})
afterEach(async () => {
	vi.restoreAllMocks()
	for (const each of devices.splice(0)) await each.stop()
	setServerClock(0)
	await world.run(SERVER_WORLD, () => server.stop())
	rmSync(dir, { recursive: true, force: true })
})

describe('a device whose clock is wrong', () => {
	test.each([
		['2 minutes fast', 2 * MINUTE],
		['5 days fast', 5 * DAY],
		['right', 0],
		['5 days slow', -5 * DAY],
	])('%s: its old offline price loses to a newer one', async (_name, offset) => {
		const a = await device('a', { offset })
		const b = await device('b')
		const item = await a.insert('items', { price: 100 })
		await shows(b, item.id, 'price', 100)
		a.online(false)
		await a.restart()
		await a.update('items', item.id, { price: 1 })
		sleepAll(DAY)
		await b.update('items', item.id, { price: 2 })
		await b.synced()
		sleepAll(DAY)
		await a.insert('sales', { n: 1 })
		a.online(true)
		await a.synced()
		await shows(a, item.id, 'price', 2)
		await settle(50)
		await shows(b, item.id, 'price', 2)
		const { clockWarning, clockSkewMs } = a.status()
		expect(clockWarning ?? null).toBe(offset === 0 ? null : offset > 0 ? 'fast' : 'slow')
		expect(Math.abs((clockSkewMs ?? 0) + offset)).toBeLessThan(2_000)
	})

	test.each([
		['2 minutes fast', 2 * MINUTE],
		['3 hours slow', -3 * HOUR],
	])('%s: its newer offline price beats an older one', async (_name, offset) => {
		const a = await device('a', { offset })
		const b = await device('b')
		const item = await a.insert('items', { price: 100 })
		await shows(b, item.id, 'price', 100)
		a.online(false)
		await a.restart()
		sleepAll(DAY)
		await b.update('items', item.id, { price: 1 })
		await b.synced()
		sleepAll(HOUR)
		await a.update('items', item.id, { price: 2 })
		sleepAll(DAY)
		a.online(true)
		await a.synced()
		await shows(b, item.id, 'price', 2)
		await settle(50)
		await shows(a, item.id, 'price', 2)
	})

	test('the sales of an offline weekend keep their times, on every device', async () => {
		const a = await device('a', { offset: 2 * MINUTE, online: false })
		const start = trueNow()
		const first = await a.insert('sales', { n: 1 })
		sleepAll(2 * DAY)
		await a.insert('sales', { n: 2 })
		a.online(true)
		await a.synced()
		const b = await device('b')
		await b.synced()
		for (const each of [a, b]) {
			await vi.waitFor(async () => expect((await each.all('sales')).length).toBe(2))
			const sale = await each.get('sales', first.id)
			expect(Math.abs((sale?.createdAt ?? 0) - start)).toBeLessThan(2_000)
		}
	})

	test('two people on one device: the second one’s price stays', async () => {
		const person = new Person('first')
		const a = await device('a', { offset: 5 * MINUTE, person })
		const item = await a.insert('items', { price: 100 })
		await a.synced()
		a.online(false)
		await a.restart()
		await settle(50)
		await a.update('items', item.id, { price: 1 })
		const node = a.run((app) => app.getStore().getNodeId())
		a.run(() => person.become('second'))
		await vi.waitFor(() => expect(a.run((app) => app.getStore().getNodeId())).not.toBe(node))
		await a.update('items', item.id, { price: 2 })
		a.online(true)
		await a.synced()
		a.run(() => person.become('first'))
		await vi.waitFor(() => expect(a.status().heldNodes ?? []).toEqual([]), { timeout: 5_000 })
		await a.synced()
		const b = await device('b')
		await shows(b, item.id, 'price', 2)
		await shows(a, item.id, 'price', 2)
	})

	test('killed at any moment of its handshake, everything arrives once', async () => {
		const a = await device('a')
		const item = await a.insert('items', { stock: 100, price: 1 })
		await a.synced()
		a.world.offset = 5 * MINUTE
		for (let round = 0; round < 25; round++) {
			a.online(false)
			await a.restart()
			for (let i = 0; i < 3; i++) {
				await a.update('items', item.id, { stock: op.increment(-1), price: round * 3 + i })
			}
			a.online(true)
			await settle(round % 13)
			await a.crash()
		}
		await a.synced()
		const b = await device('b')
		await shows(b, item.id, 'stock', 25)
		await shows(b, item.id, 'price', 74)
		await shows(a, item.id, 'stock', 25)
	}, 30_000)

	test('a server restored from a backup does not apply its changes twice', async () => {
		const file = join(dir, 'server.db')
		const boot = (historyEpoch: string): void => {
			server = world.run(
				SERVER_WORLD,
				() =>
					new KoraSyncServer({
						store: createSqliteServerStore({ filename: file, nodeId: 'server' }),
						historyEpoch,
						acceptResuppliedHistory: { until: new Date(trueNow() + DAY) },
					}),
			)
			for (const each of devices) each.line.server = server
		}
		const halt = async (): Promise<void> => {
			for (const each of devices) each.online(false)
			await settle(30)
			await world.run(SERVER_WORLD, () => server.stop())
		}
		await halt()
		boot('before')
		const a = await device('a')
		const b = await device('b')
		const item = await a.insert('items', { stock: 10 })
		await shows(b, item.id, 'stock', 10)
		await halt()
		copyFileSync(file, join(dir, 'backup'))
		boot('before')
		a.online(true)
		b.online(true)
		await a.update('items', item.id, { stock: op.increment(-1) })
		await shows(b, item.id, 'stock', 9)
		await halt()
		for (const end of ['', '-wal', '-shm']) if (existsSync(file + end)) rmSync(file + end)
		copyFileSync(join(dir, 'backup'), file)
		boot('after')
		a.world.offset = 5 * MINUTE
		await a.restart()
		await a.insert('sales', { n: 1 })
		a.online(true)
		await a.synced()
		b.online(true)
		await b.synced()
		await settle(200)
		await shows(a, item.id, 'stock', 9)
		await shows(b, item.id, 'stock', 9)
	}, 20_000)
})

describe('a server whose clock is wrong', () => {
	test('a day ahead, then put right: every device goes on at once', async () => {
		setServerClock(DAY)
		const a = await device('a', { offset: DAY })
		const b = await device('b')
		const c = await device('c', { online: false })
		const item = await a.insert('items', { price: 1 })
		await shows(b, item.id, 'price', 1)
		a.online(false)
		b.online(false)
		await settle(20)
		setServerClock(0)
		a.world.offset = 0
		for (const each of [a, b, c]) each.online(true)
		for (const each of [a, b, c]) await each.synced()
		await shows(c, item.id, 'price', 1)
		// Later changes still replace what carries a stamp of tomorrow.
		await c.update('items', item.id, { price: 2 })
		await shows(b, item.id, 'price', 2)
		await b.update('items', item.id, { price: 3 })
		await shows(c, item.id, 'price', 3)
		for (const each of [a, b, c]) {
			await each.synced()
			expect(each.status().clockWarning ?? null).toBeNull()
			expect(Math.abs(each.status().clockSkewMs ?? 0)).toBeLessThan(2_000)
		}
		await b.restart()
		await b.synced()
	})

	test('set back while it checks a change: the change is not refused for good', async () => {
		const a = await device('a')
		await a.synced()
		for (let reads = 1; reads <= 60; reads++) {
			// The clock steps back after this many readings.
			let left = reads
			Object.defineProperty(SERVER_WORLD, 'offset', {
				configurable: true,
				get: () => (left-- > 0 ? 0 : -2 * MINUTE),
			})
			await a.insert('sales', { n: reads })
			await settle(5)
			Object.defineProperty(SERVER_WORLD, 'offset', {
				configurable: true,
				writable: true,
				value: 0,
			})
			await a.synced()
			expect(a.events.filter((event) => event.type === 'sync:operation-rejected')).toEqual([])
		}
		const b = await device('b')
		await vi.waitFor(async () => expect((await b.all('sales')).length).toBe(60))
	}, 60_000)
})

describe('sync that is not wanted, or slow', () => {
	test('disconnect() stays disconnected over an auth event', async () => {
		const person = new Person('first')
		const a = await device('a', { person })
		await a.synced()
		await a.run((app) => app.sync?.disconnect())
		await vi.waitFor(() => expect(a.status().status).toBe('offline'))
		const { connects } = a.line
		a.run(() => person.announce())
		await settle(200)
		expect(a.status().status).toBe('offline')
		expect(a.line.connects).toBe(connects)
		await a.run((app) => app.sync?.connect())
		await a.synced()
	})

	test('signed out: it waits for a sign-in instead of trying again and again', async () => {
		const person = new Person(null)
		const a = await device('a', { person })
		await settle(200)
		const { calls } = person
		await settle(600)
		expect(person.calls - calls).toBeLessThan(3)
		a.run(() => person.become('first'))
		await a.synced()
	})

	test('a server that needs a little longer than the limit is reached in the end', async () => {
		// The limit of 60 s and an answer after 61 s, both at 1/200.
		const real = globalThis.setTimeout
		vi.spyOn(globalThis, 'setTimeout').mockImplementation(
			((call: () => void, ms?: number): NodeJS.Timeout =>
				real(call, ms !== undefined && ms >= MINUTE ? ms / 200 : ms)) as never,
		)
		const accept = server.handleConnection.bind(server)
		vi.spyOn(server, 'handleConnection').mockImplementation((transport) => {
			const send = transport.send.bind(transport)
			transport.send = (message: SyncMessage): void => {
				real(() => {
					if (transport.isConnected()) world.run(SERVER_WORLD, () => send(message))
				}, 305)
			}
			return accept(transport)
		})
		const a = await device('a')
		await a.synced(10_000)
	}, 15_000)
})

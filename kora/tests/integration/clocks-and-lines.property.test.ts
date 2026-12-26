/**
 * Random histories of several devices with wrong clocks, cut lines and restarts, against a
 * real server, compared with a small model that knows nothing of clocks:
 *
 * - every write reaches the server and every device, and nothing stays pending, although no
 *   device's clock is ever put right for it;
 * - a field only one device writes ends with the last value that device wrote;
 * - a shared field never ends with a value somebody had seen and replaced;
 * - the devices come back by themselves, and never try faster than their backoff allows.
 *
 * A failure prints its seed. `KORA_LINES_SEED=n` repeats one history,
 * `KORA_LINES_HISTORIES=n` runs more of them.
 */
import 'fake-indexeddb/auto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineSchema, t } from '@korajs/core'
import type { SyncMessage, SyncTransport } from '@korajs/sync'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import { KoraSyncServer, MemoryServerStore } from '../../../packages/server/src/index'
import { createServerTransportPair } from '../../../packages/server/src/internal'

/** Whose code is running: its clock is what `Date.now()` answers. */
interface World {
	offset: number
	line: Line | null
}
interface Line {
	up: boolean
	connects: number
	server: KoraSyncServer
	cut: () => void
}
const world = new AsyncLocalStorage<World>()
const SERVER_WORLD: World = { offset: 0, line: null }
const realNow = Date.now

class DeviceTransport implements SyncTransport {
	private inner: ReturnType<typeof createServerTransportPair>['client'] | null = null
	private onMsg: (m: SyncMessage) => void = () => {}
	private onCls: (r: string) => void = () => {}
	private readonly device = world.getStore() as World

	async connect(): Promise<void> {
		const line = this.device.line as Line
		line.connects++
		await new Promise((resolve) => setTimeout(resolve, 1))
		if (!line.up) throw new Error('no line')
		const pair = createServerTransportPair()
		this.inner = pair.client
		const mine = (): boolean => this.inner === pair.client
		pair.client.onMessage((m) => {
			if (mine()) world.run(this.device, () => this.onMsg(m))
		})
		pair.client.onClose((r) => {
			if (mine()) world.run(this.device, () => this.onCls(r))
		})
		line.cut = () => {
			if (!mine()) return
			this.inner = null
			world.run(SERVER_WORLD, () => void pair.client.disconnect())
			world.run(this.device, () => this.onCls('the line was cut'))
		}
		world.run(SERVER_WORLD, () => line.server.handleConnection(pair.server))
	}
	async disconnect(): Promise<void> {
		const inner = this.inner
		this.inner = null
		await world.run(SERVER_WORLD, () => inner?.disconnect())
	}
	send(message: SyncMessage): void {
		const inner = this.inner
		if (!inner) throw new Error('not connected')
		world.run(SERVER_WORLD, () => inner.send(message))
	}
	onMessage(h: (m: SyncMessage) => void): void {
		this.onMsg = h
	}
	onClose(h: (r: string) => void): void {
		this.onCls = h
	}
	onError(): void {}
	isConnected(): boolean {
		return this.inner?.isConnected() ?? false
	}
}

vi.mock('../../src/create-sync-transport', () => ({
	createSyncTransport: () => new DeviceTransport(),
}))

const { createApp } = await import('../../src/create-app')
type App = ReturnType<typeof createApp>

const DEVICES = 3
const RETRY_MS = 15
const SECOND = 1000
const MINUTE = 60 * SECOND
const DAY = 24 * 60 * MINUTE

const schema = defineSchema({
	version: 1,
	collections: {
		items: {
			fields: {
				own0: t.number().default(0),
				own1: t.number().default(0),
				own2: t.number().default(0),
				shared: t.number().default(0),
			},
		},
	},
})

type Row = { id: string } & Record<string, number>
interface Items {
	insert(data: Record<string, number>): Promise<Row>
	update(id: string, data: Record<string, number>): Promise<Row>
	findById(id: string): Promise<Row | null>
	where(conditions: Record<string, unknown>): { exec(): Promise<Row[]> }
}

/** A small seeded generator (mulberry32): the same seed gives the same history. */
function generator(seed: number): () => number {
	let state = seed >>> 0
	return () => {
		state = (state + 0x6d2b79f5) >>> 0
		let z = state
		z = Math.imul(z ^ (z >>> 15), z | 1)
		z ^= z + Math.imul(z ^ (z >>> 7), z | 61)
		return ((z ^ (z >>> 14)) >>> 0) / 4294967296
	}
}

class Device {
	readonly world: World
	private app: App | null = null
	private startedAt = 0

	constructor(
		readonly index: number,
		private readonly file: string,
		server: KoraSyncServer,
		offset: number,
	) {
		this.world = { offset, line: { up: true, connects: 0, server, cut: () => {} } }
	}

	get line(): Line {
		return this.world.line as Line
	}

	run<T>(call: (app: App) => Promise<T>): Promise<T> {
		return world.run(this.world, () => call(this.app as App))
	}

	items<T>(call: (items: Items) => Promise<T>): Promise<T> {
		return this.run((app) => call((app as unknown as { items: Items }).items))
	}

	async open(): Promise<void> {
		this.startedAt ||= realNow()
		await world.run(this.world, async () => {
			this.app = createApp({
				schema,
				store: { adapter: 'better-sqlite3', name: this.file },
				sync: {
					url: 'ws://memory',
					autoConnect: true,
					reconnectInterval: RETRY_MS,
					maxReconnectInterval: RETRY_MS * 2,
				},
			})
			await this.app.ready
		})
	}

	async close(): Promise<void> {
		const app = this.app
		if (!app) return
		await world.run(this.world, () => app.close())
		this.app = null
	}

	/** Connection attempts per retry interval since the device was first opened. */
	attemptRate(): number {
		return this.line.connects / ((realNow() - this.startedAt) / RETRY_MS + 1)
	}

	status(): string {
		const status = world.run(this.world, () => this.app?.sync?.getStatus())
		return `${status?.status}/${status?.pendingOperations} skew ${status?.clockSkewMs} warning ${status?.clockWarning}`
	}

	settled(): boolean {
		return this.status().startsWith('synced/0 ')
	}
}

async function history(seed: number): Promise<void> {
	const random = generator(seed)
	const pick = (n: number): number => Math.floor(random() * n)
	const dir = mkdtempSync(join(tmpdir(), 'kora-lines-'))
	const server = world.run(
		SERVER_WORLD,
		() => new KoraSyncServer({ store: new MemoryServerStore('lines') }),
	)
	const log: string[] = []
	const offset = (): number => {
		const size = [5 * SECOND, 2 * MINUTE, 50 * MINUTE, DAY, 5 * DAY][pick(5)] as number
		return Math.round((random() * 2 - 1) * size)
	}
	const devices = Array.from(
		{ length: DEVICES },
		(_, i) => new Device(i, join(dir, `d${i}.db`), server, random() < 0.4 ? 0 : offset()),
	)

	/** Model: the last value of each device's own field, and which shared values were replaced. */
	const own = new Map<string, Record<string, number>>()
	const written = new Map<string, Set<number>>()
	const replaced = new Map<string, Set<number>>()
	let next = 1

	const settle = async (why: string): Promise<void> => {
		SERVER_WORLD.offset = 0
		for (const device of devices) device.line.up = true
		const until = realNow() + 20_000
		const rows = async (device: Device): Promise<string> =>
			JSON.stringify(
				(await device.items((items) => items.where({}).exec()))
					.map((r) => [r.id, r.own0, r.own1, r.own2, r.shared])
					.sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)),
			)
		for (;;) {
			const views = await Promise.all(devices.map(rows))
			if (devices.every((d) => d.settled()) && views.every((v) => v === views[0])) return
			if (realNow() > until) {
				throw new Error(
					`${why}: the devices did not settle: ${devices.map((d) => d.status()).join(' | ')}\n${views.join('\n')}`,
				)
			}
			await new Promise((resolve) => setTimeout(resolve, 5))
		}
	}

	try {
		for (const device of devices) await device.open()
		for (let step = 0; step < 40; step++) {
			const device = devices[pick(DEVICES)] as Device
			const action = random()
			if (action < 0.15 || own.size === 0) {
				const value = next++
				const row = await device.items((items) => items.insert({ shared: value }))
				own.set(row.id, {})
				written.set(row.id, new Set([value]))
				replaced.set(row.id, new Set())
				log.push(`${device.index} insert ${row.id.slice(-4)} shared ${value}`)
			} else if (action < 0.5) {
				const rows = await device.items((items) => items.where({}).exec())
				const row = rows[pick(rows.length)]
				if (!row) continue
				const value = next++
				const field = random() < 0.5 ? 'shared' : `own${device.index}`
				await device.items((items) => items.update(row.id, { [field]: value }))
				if (field === 'shared') {
					written.get(row.id)?.add(value)
					replaced.get(row.id)?.add(row.shared as number)
				} else {
					own.set(row.id, { ...own.get(row.id), [field]: value })
				}
				log.push(`${device.index} update ${row.id.slice(-4)} ${field} ${value}`)
			} else if (action < 0.62) {
				device.world.offset = random() < 0.25 ? 0 : offset()
				log.push(`${device.index} clock ${device.world.offset}`)
			} else if (action < 0.74) {
				device.line.up = !device.line.up
				if (!device.line.up) device.line.cut()
				log.push(`${device.index} line ${device.line.up ? 'up' : 'cut'}`)
			} else if (action < 0.82) {
				await device.close()
				if (random() < 0.5) device.world.offset = offset()
				await device.open()
				log.push(`${device.index} restart, clock ${device.world.offset}`)
			} else if (action < 0.9) {
				await device.run(async (app) => {
					const calls = [app.sync?.disconnect(), app.sync?.connect()]
					await Promise.allSettled(calls)
				})
				log.push(`${device.index} disconnect and connect`)
			} else if (action < 0.92) {
				// The server's own clock steps back (until the devices settle): they must not
				// take themselves for fast and stamp their work before what it replaces.
				// As at a server restart: nobody is connected, no operation is half checked.
				const lines = devices.map((each) => each.line.up)
				for (const each of devices) {
					each.line.up = false
					each.line.cut()
				}
				await new Promise((resolve) => setTimeout(resolve, 20))
				SERVER_WORLD.offset = -Math.round(random() * DAY)
				devices.forEach((each, i) => {
					each.line.up = lines[i] as boolean
				})
				log.push(`server clock ${SERVER_WORLD.offset}`)
			} else if (action < 0.96) {
				await new Promise((resolve) => setTimeout(resolve, pick(40)))
			} else {
				log.push('settle')
				await settle(`step ${step}`)
			}
		}
		await settle('the end')

		const rows = await (devices[0] as Device).items((items) => items.where({}).exec())
		expect(rows.map((r) => r.id).sort()).toEqual([...own.keys()].sort())
		for (const row of rows) {
			for (const [field, value] of Object.entries(own.get(row.id) ?? {})) {
				expect(row[field], `${row.id} ${field}`).toBe(value)
			}
			const shared = row.shared as number
			expect(written.get(row.id)?.has(shared), `${row.id} shared was written`).toBe(true)
			expect(replaced.get(row.id)?.has(shared), `${row.id} shared ${shared} was replaced`).toBe(
				false,
			)
		}
		for (const device of devices) {
			// Two retry policies at most (an attempt each), and the calls the history makes.
			expect(device.attemptRate(), `device ${device.index} attempts`).toBeLessThan(3)
		}
	} catch (error) {
		throw new Error(
			`seed ${seed} (KORA_LINES_SEED=${seed}): ${error instanceof Error ? error.message : String(error)}\n${log.join('\n')}`,
		)
	} finally {
		for (const device of devices) {
			await device.close().catch(() => undefined)
		}
		SERVER_WORLD.offset = 0
		await world.run(SERVER_WORLD, () => server.stop())
		rmSync(dir, { recursive: true, force: true })
	}
}

describe('random histories with wrong clocks and cut lines', () => {
	beforeAll(() => {
		Date.now = () => realNow() + (world.getStore()?.offset ?? 0)
	})
	afterAll(() => {
		Date.now = realNow
	})

	const only = process.env.KORA_LINES_SEED
	const count = Number(process.env.KORA_LINES_HISTORIES ?? 25)
	const seeds = only ? [Number(only)] : Array.from({ length: count }, (_, i) => i + 1)
	test.each(seeds)('seed %i', history, 60_000)
})

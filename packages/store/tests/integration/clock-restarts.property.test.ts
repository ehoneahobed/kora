import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineSchema, op, t } from '@korajs/core'
import type { Operation } from '@korajs/core'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { BetterSqlite3Adapter } from '../../src/adapters/better-sqlite3-adapter'
import { Store } from '../../src/store/store'

/*
 * Random histories of several devices whose clocks are wrong and keep changing, compared
 * with a model that knows no clock at all: who had seen what.
 *
 * - Right after a write, the device that made it reads it back.
 * - A field ends on a write no other write of that field had seen and replaced.
 * - A counter ends on the exact sum of its increments.
 * - Every device ends with the same rows, and no upload is stamped in the server's future.
 *
 * KORA_CLOCK_SEED=<n> repeats one history, KORA_CLOCK_HISTORIES=<n> runs more of them.
 */

const schema = defineSchema({
	version: 1,
	collections: {
		goods: {
			fields: { name: t.string(), place: t.string(), quantity: t.number().merge('counter') },
		},
	},
})

const TRUE_START = 1_800_000_000_000
const SECOND = 1_000
const MINUTE = 60 * SECOND
const DAY = 24 * 60 * MINUTE
const SERVER_TOLERANCE = 60 * SECOND

const only = process.env.KORA_CLOCK_SEED
const histories = Number(process.env.KORA_CLOCK_HISTORIES ?? 60)
const seeds = only ? [Number(only)] : Array.from({ length: histories }, (_, i) => i + 1)

function generator(seed: number): () => number {
	let state = seed * 2_654_435_761
	return () => {
		state = (state + 0x6d2b79f5) | 0
		let x = Math.imul(state ^ (state >>> 15), 1 | state)
		x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
		return ((x ^ (x >>> 14)) >>> 0) / 4_294_967_296
	}
}

type Seen = Map<string, number>
interface ModelWrite {
	device: string
	number: number
	seen: Seen
	value: string
}

interface Device {
	name: string
	file: string
	store: Store
	/** This device's clock minus the true time. */
	clockError: number
	/** Model: the writes this device has seen, by author. */
	seen: Seen
	/** Own sequence numbers the server holds. */
	uploaded: number
	pulled: number
}

class World {
	trueTime = TRUE_START
	readonly server: Operation[] = []
	readonly serverSeen: Seen = new Map()
	readonly writes = new Map<string, ModelWrite[]>()
	readonly quantity = new Map<string, number>()
	readonly story: string[] = []
	readonly devices: Device[] = []
	private current: Device | null = null

	constructor(
		readonly random: () => number,
		readonly folder: string,
	) {
		vi.spyOn(Date, 'now').mockImplementation(() => this.trueTime + (this.current?.clockError ?? 0))
	}

	below(limit: number): number {
		return Math.floor(this.random() * limit)
	}

	pick<T>(items: readonly T[]): T {
		return items[this.below(items.length)] as T
	}

	/** Run `work` on the device: with the device's clock. */
	async on<T>(device: Device, work: () => Promise<T>): Promise<T> {
		this.current = device
		try {
			return await work()
		} finally {
			this.current = null
		}
	}

	async addDevice(name: string): Promise<Device> {
		const file = join(this.folder, `${name}.db`)
		const device: Device = {
			name,
			file,
			store: this.newStore(name, file),
			clockError: 0,
			seen: new Map(),
			uploaded: 0,
			pulled: 0,
		}
		await this.on(device, () => device.store.open())
		this.devices.push(device)
		return device
	}

	newStore(name: string, file: string): Store {
		return new Store({ schema, adapter: new BetterSqlite3Adapter(file), nodeId: name })
	}

	async restart(device: Device): Promise<void> {
		this.story.push(`${device.name} restarts`)
		await this.on(device, async () => {
			await device.store.close()
			device.store = this.newStore(device.name, device.file)
			await device.store.open()
		})
	}

	stepClock(device: Device): void {
		const size = this.pick([2 * SECOND, 50 * SECOND, 2 * MINUTE, 4 * MINUTE, 60 * MINUTE, 3 * DAY])
		const next = this.pick([0, size, -size])
		this.story.push(`${device.name}'s clock is now ${next / SECOND} s off`)
		device.clockError = next
	}

	note(device: Device, key: string, value: string): void {
		const number = (device.seen.get(device.name) ?? 0) + 1
		device.seen.set(device.name, number)
		const write = { device: device.name, number, seen: new Map(device.seen), value }
		this.writes.set(key, [...(this.writes.get(key) ?? []), write])
	}

	async write(device: Device): Promise<void> {
		const rows = await device.store.collection('goods').where({}).exec()
		const label = `${device.name}-${(device.seen.get(device.name) ?? 0) + 1}`
		await this.on(device, async () => {
			const goods = device.store.collection('goods')
			if (rows.length === 0 || this.random() < 0.15) {
				const row = await goods.insert({ name: label, place: label, quantity: 10 })
				this.story.push(`${device.name} adds ${row.id.slice(-6)} (${label})`)
				this.note(device, `${row.id}/name`, label)
				this.note(device, `${row.id}/place`, label)
				this.quantity.set(row.id, 10)
				return
			}
			const id = this.pick(rows).id
			const field = this.pick(['name', 'place', 'quantity'] as const)
			if (field === 'quantity') {
				const by = this.below(9) - 4
				if (by === 0) return
				const before = await goods.findById(id)
				await goods.update(id, { quantity: op.increment(by) })
				this.story.push(`${device.name} adds ${by} to ${id.slice(-6)}`)
				this.quantity.set(id, (this.quantity.get(id) ?? 0) + by)
				const after = await goods.findById(id)
				expect(after?.quantity).toBe(Number(before?.quantity) + by)
				return
			}
			await goods.update(id, { [field]: label })
			this.story.push(`${device.name} sets ${field} of ${id.slice(-6)} to ${label}`)
			this.note(device, `${id}/${field}`, label)
			const row = await goods.findById(id)
			expect(row?.[field], 'a device reads its own write').toBe(label)
		})
	}

	/** What the sync engine does with a server whose clock is right. */
	async sync(device: Device): Promise<void> {
		this.story.push(`${device.name} syncs`)
		await this.on(device, async () => {
			const { store } = device
			store.setClockReferenceOffset(this.trueTime - Date.now())
			const horizon = this.trueTime + SERVER_TOLERANCE
			const last = store.getVersionVector().get(device.name) ?? 0
			let own = await store.getOperationRange(device.name, device.uploaded + 1, last)
			const ahead = own.some((entry) => entry.timestamp.wallTime > horizon)
			if (ahead || clockWallTime(store) > horizon) {
				await store.rebaseUnsyncedOperations(
					own.map((entry) => entry.id),
					this.trueTime,
				)
				own = await store.getOperationRange(device.name, device.uploaded + 1, last)
			}
			for (const entry of own) {
				expect(entry.timestamp.wallTime, 'the server would refuse this upload').toBeLessThanOrEqual(
					horizon,
				)
				this.server.push(entry)
			}
			device.uploaded = last
			for (const [author, number] of device.seen) {
				if (author !== device.name) continue
				this.serverSeen.set(author, number)
			}
			for (; device.pulled < this.server.length; device.pulled++) {
				const entry = this.server[device.pulled] as Operation
				if (entry.nodeId !== device.name) await store.applyRemoteOperation(entry)
			}
			for (const [author, number] of this.serverSeen) {
				device.seen.set(author, Math.max(number, device.seen.get(author) ?? 0))
			}
		})
	}

	async compact(device: Device): Promise<void> {
		this.story.push(`${device.name} compacts its log`)
		await this.on(device, async () => {
			const vector = new Map(device.store.getVersionVector())
			vector.set(device.name, device.uploaded)
			await device.store.compact({ mode: 'after-ack', serverVector: vector })
		})
	}

	async check(): Promise<void> {
		for (let round = 0; round < 2; round++) {
			for (const device of this.devices) await this.sync(device)
		}
		const views = []
		for (const device of this.devices) {
			const rows = await device.store.collection('goods').where({}).exec()
			views.push(
				Object.fromEntries(
					rows.map((row) => [row.id, { name: row.name, place: row.place, quantity: row.quantity }]),
				),
			)
		}
		for (const view of views) expect(view).toEqual(views[0])
		const view = views[0] ?? {}
		expect(Object.keys(view).sort()).toEqual([...this.quantity.keys()].sort())
		for (const [id, quantity] of this.quantity) expect(view[id]?.quantity).toBe(quantity)
		for (const [key, writes] of this.writes) {
			const [id, field] = key.split('/') as [string, 'name' | 'place']
			const value = view[id]?.[field]
			const winner = writes.find((write) => write.value === value)
			expect(winner, `${key} holds a value somebody wrote`).toBeDefined()
			if (!winner) continue
			const replacedBy = writes.find(
				(write) => write !== winner && (write.seen.get(winner.device) ?? 0) >= winner.number,
			)
			expect(
				replacedBy?.value,
				`${key} ends on ${winner.value}, which a later write had seen and replaced`,
			).toBeUndefined()
		}
	}
}

/** Releases before the clock came back after a rebase have no way to ask. */
function clockWallTime(store: Store): number {
	return typeof store.getClockWallTime === 'function' ? store.getClockWallTime() : 0
}

describe('clocks that change across restarts', () => {
	let folder: string | null = null

	afterEach(() => {
		vi.restoreAllMocks()
		if (folder) rmSync(folder, { recursive: true, force: true })
		folder = null
	})

	test.each(seeds)('no change is lost (seed %i)', async (seed) => {
		folder = mkdtempSync(join(tmpdir(), 'kora-clocks-'))
		const world = new World(generator(seed), folder)
		try {
			const count = 1 + world.below(3)
			for (let i = 1; i <= count; i++) await world.addDevice(`d${i}`)
			for (let step = 0; step < 40; step++) {
				world.trueTime += world.pick([5, 1 * SECOND, 1 * MINUTE, 45 * MINUTE])
				const device = world.pick(world.devices)
				const roll = world.random()
				if (roll < 0.5) await world.write(device)
				else if (roll < 0.65) await world.restart(device)
				else if (roll < 0.8) world.stepClock(device)
				else if (roll < 0.95) await world.sync(device)
				else await world.compact(device)
			}
			await world.check()
		} catch (error) {
			throw new Error(
				`seed ${seed} failed: ${error instanceof Error ? error.message : String(error)}\n${world.story.join('\n')}`,
				{ cause: error },
			)
		} finally {
			for (const device of world.devices) await device.store.close().catch(() => undefined)
		}
	})
})

/**
 * Random histories of devices with wrong clocks, compared with a model that knows the real
 * time of every change:
 *
 * - of the changes to one field, the really latest one wins, on every device, wherever a
 *   device can know when its change was made (`Clock` below says when it can);
 * - where it cannot, a change still never beats one that replaced it, and never lies outside
 *   the time in which it can have been made;
 * - `createdAt` says when a record was really made;
 * - every change of a counter counts exactly once, though devices are killed at any moment.
 *
 * Clocks are up to five days wrong or stand in 1970, devices stay offline for days, sleep, are
 * restarted and killed, have their clocks set both ways, and are used by two people.
 *
 * A failure prints its seed. `KORA_TIMES_SEED=n` repeats one history,
 * `KORA_TIMES_HISTORIES=n` runs more of them.
 */
import 'fake-indexeddb/auto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { op } from '@korajs/core'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import { KoraSyncServer, MemoryServerStore } from '../../../packages/server/src/index'
import { ClockDevice, Person } from '../support/clock-device'
import {
	SERVER_WORLD,
	generator,
	installClocks,
	passAll,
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
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
/** What a stamp may differ from the real time of a change that can be known. */
const TOLERANCE = 2 * SECOND

/** One change, as the model sees it. */
interface Change {
	readonly value: number
	/** When it was really made. */
	readonly at: number
	/** Whether the device can know that; null until it reached the server. */
	known: boolean | null
	/** The time it was made in for certain, for a device that cannot know more. */
	readonly from: number
	to: number
}

/** A time during which a device's clock ran on undisturbed. */
interface Run {
	readonly changes: Change[]
	readonly began: number
	/** Whether a measurement was at hand when it began, and whether it still held. */
	readonly measured: boolean
	readonly right: boolean
	/** How far off the times of the run are by that measurement. */
	readonly reading: number
	/** How wrong the clock was at the end of the run. */
	offset: number
	/** The clock was set right after a sleep: nobody can tell the two apart. */
	blurred: boolean
}

/** What a device can know of the time, by what happened to its clock. */
class Clock {
	private runs: Run[] = []
	private slept = false
	/** The clock was set after a sleep: until the next contact, what is remembered may be wrong. */
	private misled = false
	/** How wrong the clock was when the server was last reached, and what a restart remembers. */
	private measured: number | null = null
	private noticed: number | null = null
	contact = Number.NEGATIVE_INFINITY

	constructor(private offset: number) {
		this.start()
	}

	private get run(): Run {
		return this.runs[this.runs.length - 1] as Run
	}

	/** The app starts: a clock that stands before the last contact is known to be wrong. */
	private start(): void {
		this.noticed = null
		this.begin(
			this.misled ||
				(this.measured !== null &&
					trueNow() + this.offset - this.measured >= this.contact - SECOND),
		)
	}

	private begin(measured = this.run.measured): void {
		this.runs.push({
			changes: [],
			began: trueNow(),
			measured,
			reading: this.offset - (this.noticed ?? this.measured ?? 0),
			right: !this.misled && measured && (this.noticed ?? this.measured) === this.offset,
			offset: this.offset,
			blurred: false,
		})
		this.slept = false
	}

	change(value: number): Change {
		if (this.slept) this.begin()
		// A clock that was seen being set back is remembered with the next write.
		if (this.noticed !== null) this.measured = this.noticed
		this.noticed = null
		const change: Change = {
			value,
			at: trueNow(),
			known: null,
			from: this.contact,
			to: Number.POSITIVE_INFINITY,
		}
		this.run.changes.push(change)
		return change
	}

	sleep(): void {
		this.slept = true
	}

	set(offset: number): void {
		const by = offset - this.offset
		this.offset = offset
		if (this.slept) {
			this.run.blurred = true
			this.misled = true
			this.begin()
			this.run.blurred = true
		} else if (by < 0) {
			// The monotonic clock tells: the run goes on.
			this.run.offset = offset
			if (this.run.measured && this.measured !== null) {
				this.noticed = (this.noticed ?? this.measured) + by
			}
		} else if (by > 0) {
			this.begin()
		}
	}

	restart(offset = this.offset): void {
		this.offset = offset
		this.start()
	}

	/** The device sent everything while it was connected: its clock was not measured again. */
	sent(): void {
		for (const change of this.runs.flatMap((run) => run.changes)) {
			change.known = true
			change.to = change.at
		}
		this.runs = [{ ...this.run, changes: [] }]
	}

	/**
	 * The device reached the server.
	 *
	 * @param sure - False when it was killed on the way there: whether it kept what it measured
	 *   cannot be told
	 */
	reached(sure: boolean): void {
		const now = trueNow()
		if (this.slept) this.begin()
		// An older run that seems to end after a later one began: the clock was changed in one of
		// them, and the device cannot tell in which.
		const contradicted = new Set<Run>()
		let end = Number.NEGATIVE_INFINITY
		for (const run of this.runs) {
			if (run.changes.length === 0) continue
			const by = (at: number): number => at + run.reading
			const began = run.changes[0]?.at ?? now
			if ((run.measured ? by(began) : began) < end) contradicted.add(run)
			if (run.measured && !run.right) end = Math.max(end, by(run.changes.at(-1)?.at ?? now))
		}
		let next = { offset: this.offset, known: true, began: now }
		for (const run of [...this.runs].reverse()) {
			if (run.changes.length === 0) continue
			const known =
				!run.blurred &&
				((sure && run === this.run) ||
					(!contradicted.has(run) &&
						(run.measured ? run.right : run.offset === next.offset && next.known)))
			for (const change of run.changes) {
				change.known = known
				change.to = next.known ? next.began : next.began + DAY * 1_000
			}
			next = { offset: run.offset, known, began: run.began }
		}
		// Nothing lies after the next run, known or not.
		end = now
		for (const run of [...this.runs].reverse()) {
			for (const change of run.changes) change.to = Math.min(change.to, end)
			if (run.changes.length > 0 && run.changes[0]?.known) end = run.began
		}
		this.runs = []
		this.measured = this.offset
		this.noticed = null
		this.contact = now
		this.misled = false
		this.begin(true)
	}
}

class Till {
	readonly clock: Clock
	private who = 0
	isOnline = false

	private constructor(
		readonly device: ClockDevice,
		private readonly person: Person,
	) {
		this.clock = new Clock(device.world.offset)
	}

	static async open(
		name: string,
		dir: string,
		server: KoraSyncServer,
		offset: number,
	): Promise<Till> {
		const person = new Person('p0')
		const device = new ClockDevice(name, dir, server, { offset, person, online: false })
		const till = new Till(device, person)
		await till.device.start()
		return till
	}

	async switchPerson(): Promise<void> {
		const node = (): string => this.device.run((app) => app.getStore().getNodeId())
		const before = node()
		this.who = 1 - this.who
		this.device.run(() => this.person.become(`p${this.who}`))
		await vi.waitFor(() => expect(node()).not.toBe(before), { timeout: 5_000, interval: 2 })
	}

	/** Reach the server and send everything, of everybody who uses the device. */
	async connect(crashAfter: number | null): Promise<void> {
		this.device.online(true)
		this.isOnline = true
		if (crashAfter !== null) {
			await new Promise((resolve) => setTimeout(resolve, crashAfter))
			await this.device.crash()
			this.clock.restart()
		}
		await this.device.synced(10_000)
		this.clock.reached(crashAfter === null)
		if ((this.device.status().heldNodes ?? []).length > 0) {
			await this.switchPerson()
			await vi.waitFor(() => expect(this.device.status().heldNodes ?? []).toEqual([]), {
				timeout: 10_000,
				interval: 5,
			})
			await this.device.synced(10_000)
		}
	}

	disconnect(): void {
		this.device.online(false)
		this.isOnline = false
	}
}

async function history(seed: number): Promise<void> {
	const random = generator(seed)
	const pick = (n: number): number => Math.floor(random() * n)
	const log: string[] = []
	const offset = (): number => {
		const kind = random()
		if (kind < 0.25) return 0
		if (kind < 0.3) return -trueNow() + pick(DAY)
		const size = [5 * SECOND, 2 * MINUTE, HOUR, DAY, 5 * DAY][pick(5)] as number
		return Math.round((random() * 2 - 1) * size)
	}
	resetClocks()
	const dir = mkdtempSync(join(tmpdir(), 'kora-times-'))
	const server = world.run(
		SERVER_WORLD,
		() => new KoraSyncServer({ store: new MemoryServerStore('times') }),
	)
	const tills: Till[] = []
	/** The changes of each item's price, which values were seen and replaced, and the stock. */
	const prices = new Map<string, Change[]>()
	const replaced = new Set<number>()
	const stock = new Map<string, number>()
	const sales = new Map<string, Change>()
	let next = 1

	const settle = async (why: string): Promise<void> => {
		for (const till of tills) if (!till.isOnline) await till.connect(null)
		const view = async (till: Till): Promise<string> =>
			JSON.stringify((await till.device.all('items')).map((r) => [r.id, r.price, r.stock]).sort()) +
			(await till.device.all('sales')).length
		await vi.waitFor(
			async () => {
				const views = await Promise.all(tills.map(view))
				for (const each of views) expect(each, why).toBe(views[0])
				for (const till of tills) await till.device.synced(1)
			},
			{ timeout: 10_000, interval: 10 },
		)
		for (const { device } of tills) {
			const rows = await device.all('items')
			expect(rows.map((row) => row.id).sort()).toEqual([...prices.keys()].sort())
			for (const row of rows) {
				expect(row.stock, `stock of ${row.id}`).toBe(stock.get(row.id))
				judge(row.price as number, prices.get(row.id) ?? [], replaced)
			}
			for (const sale of await device.all('sales')) {
				const made = sales.get(sale.id) as Change
				if (made.known) {
					const wrong = sale.createdAt - made.at
					expect(Math.abs(wrong), `sale ${made.value} is ${wrong} ms off`).toBeLessThan(TOLERANCE)
				} else {
					expect(sale.createdAt, `sale ${made.value}`).toBeGreaterThan(made.from - TOLERANCE)
					expect(sale.createdAt, `sale ${made.value}`).toBeLessThan(made.to + TOLERANCE)
				}
			}
		}
	}

	try {
		for (let i = 0; i < 3; i++) tills.push(await Till.open(`d${i}`, dir, server, offset()))
		const first = tills[0] as Till
		for (let i = 0; i < 2; i++) {
			const change = first.clock.change(next++)
			const row = await first.device.insert('items', { price: change.value, stock: 100 })
			prices.set(row.id, [change])
			stock.set(row.id, 100)
			passAll(5 * SECOND)
		}
		await settle('the start')
		const items = [...prices.keys()]
		for (const till of tills) if (random() < 0.8) till.disconnect()

		for (let step = 0; step < 45; step++) {
			// Changes a few seconds apart, or days.
			const pause = 5 * SECOND + pick([MINUTE, HOUR, DAY][pick(3)] as number)
			if (random() < 0.3) {
				sleepAll(pause)
				for (const till of tills) till.clock.sleep()
			} else {
				passAll(pause)
			}
			const till = tills[pick(tills.length)] as Till
			const { device } = till
			const say = (what: string): void => {
				log.push(`+${Math.round(pause / SECOND)}s ${device.name} ${what}`)
			}
			const action = random()
			if (action < 0.38) {
				const id = items[pick(items.length)] as string
				const seen = (await device.get('items', id))?.price as number
				const change = till.clock.change(next++)
				await device.update('items', id, { price: change.value })
				prices.get(id)?.push(change)
				replaced.add(seen)
				say(`price ${items.indexOf(id)}: ${seen} -> ${change.value}`)
			} else if (action < 0.46) {
				const id = items[pick(items.length)] as string
				till.clock.change(0)
				await device.update('items', id, { stock: op.increment(-1) })
				stock.set(id, (stock.get(id) ?? 0) - 1)
				say('stock -1')
			} else if (action < 0.54) {
				const change = till.clock.change(next++)
				sales.set((await device.insert('sales', { n: change.value })).id, change)
				say(`sale ${change.value}`)
			} else if (action < 0.66) {
				if (till.isOnline) till.disconnect()
				const to = offset()
				till.clock.set(to)
				device.world.offset = to
				// The app is awake and sees it.
				till.clock.change(0)
				await device.update('items', items[0] as string, { stock: op.increment(0) })
				say(`clock ${to}`)
			} else if (action < 0.76) {
				const to = random() < 0.5 ? offset() : device.world.offset
				till.disconnect()
				await device.stop()
				device.world.offset = to
				till.clock.restart(to)
				await device.start()
				say(`restart, clock ${to}`)
			} else if (action < 0.82) {
				await till.switchPerson()
				say('another person')
				if (till.isOnline) await device.synced(10_000)
			} else if (action < 0.94) {
				if (till.isOnline) {
					till.disconnect()
					say('offline')
				} else {
					const crash = random() < 0.4 ? pick(14) : null
					say(crash === null ? 'online' : `online, killed after ${crash} ms`)
					await till.connect(crash)
				}
			} else {
				log.push('settle')
				await settle(`step ${step}`)
				for (const each of tills) if (random() < 0.8) each.disconnect()
			}
			if (till.isOnline && action < 0.54) {
				await device.synced(10_000)
				till.clock.sent()
			}
		}
		await settle('the end')
	} catch (error) {
		throw new Error(
			`seed ${seed} (KORA_TIMES_SEED=${seed}): ${error instanceof Error ? error.message : String(error)}\n${log.join('\n')}`,
		)
	} finally {
		for (const { device } of tills) await device.stop().catch(() => undefined)
		await world.run(SERVER_WORLD, () => server.stop())
		rmSync(dir, { recursive: true, force: true })
	}
}

/** The latest change must have won, as far as the devices can know which one that is. */
function judge(price: number, changes: readonly Change[], replaced: ReadonlySet<number>): void {
	const told = changes
		.map((c) => `${c.value} at ${c.at}${c.known ? '' : ` (${c.from}..${c.to})`}`)
		.join(', ')
	const won = changes.find((change) => change.value === price)
	if (won === undefined) throw new Error(`price ${price} was never written: ${told}`)
	expect(replaced.has(price), `price ${price} was seen and replaced: ${told}`).toBe(false)
	const latest = changes
		.filter((change) => change.known)
		.reduce<Change | null>((max, each) => (max === null || each.at > max.at ? each : max), null)
	if (latest === null || won === latest) {
		// Nor may it beat one that certainly came after it.
		const after = changes.find((c) => !c.known && c.from - TOLERANCE > won.at && c.at > won.at)
		expect(after?.value, `price ${price} beat a later one: ${told}`).toBeUndefined()
		return
	}
	expect(won.known, `price ${price} beat the later ${latest.value}: ${told}`).toBe(false)
	expect(
		won.to + TOLERANCE,
		`price ${price} beat the later ${latest.value}: ${told}`,
	).toBeGreaterThan(latest.at)
}

describe('random histories against a model that knows the real time', () => {
	let restoreClocks = (): void => {}
	beforeAll(() => {
		restoreClocks = installClocks()
	})
	afterAll(() => restoreClocks())

	const only = process.env.KORA_TIMES_SEED
	const count = Number(process.env.KORA_TIMES_HISTORIES ?? 25)
	const seeds = only ? [Number(only)] : Array.from({ length: count }, (_, i) => i + 1)
	test.each(seeds)('seed %i', history, 90_000)
})

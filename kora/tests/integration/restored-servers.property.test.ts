/**
 * Random histories of a server that is put back from older copies of itself, and of devices
 * that are added again under another account and node at any moment of it:
 *
 * - every record and every price reaches the server and all devices;
 * - every change of a counter counts once at the server, or the device that made it says that
 *   it could not be sent;
 * - no device ever counts a change twice, also one that held it before the server lost it;
 * - a change that was first sent after the last restore, into a line that was dead, is not held
 *   back: no server that was replaced can have it.
 *
 * A failure prints its seed. `KORA_RESTORES_SEED=n` repeats one history,
 * `KORA_RESTORES_HISTORIES=n` runs more of them.
 */
import 'fake-indexeddb/auto'
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { op } from '@korajs/core'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import { KoraSyncServer, createSqliteServerStore } from '../../../packages/server/src/index'
import { ClockDevice, Person } from '../support/clock-device'
import {
	SERVER_WORLD,
	generator,
	installClocks,
	resetClocks,
	trueNow,
	world,
} from '../support/clock-world'

vi.mock('../../src/create-sync-transport', async () => {
	const { LineTransport } = await import('../support/clock-world')
	return { createSyncTransport: () => new LineTransport() }
})

const DAY = 24 * 60 * 60 * 1_000
/** Changes of the counter: each adds a power of 4, so the total says how often each counted. */
const MOST_CHANGES = 24

/** How often each change counts in a total. */
function counted(total: number): number[] {
	const digits: number[] = []
	for (let rest = total; rest > 0; rest = Math.floor(rest / 4)) digits.push(rest % 4)
	return digits
}

class Till {
	private accounts = 0

	private constructor(
		readonly device: ClockDevice,
		private readonly person: Person,
	) {}

	static async open(name: string, dir: string, server: KoraSyncServer, offset = 0): Promise<Till> {
		const person = new Person(`${name}-0`)
		const till = new Till(new ClockDevice(name, dir, server, { person, offset }), person)
		await till.device.start()
		return till
	}

	/** Another account, hence another node. */
	async addAgain(): Promise<void> {
		const node = (): string => this.device.run((app) => app.getStore().getNodeId())
		const before = node()
		this.accounts++
		this.device.run(() => this.person.become(`${this.device.name}-${this.accounts}`))
		await vi.waitFor(() => expect(node()).not.toBe(before), { timeout: 5_000, interval: 2 })
	}

	/** The earlier account's work becomes the new one's. */
	async handOver(): Promise<void> {
		await this.device.synced(10_000)
		await this.device.handOver()
	}
}

async function history(seed: number): Promise<void> {
	const random = generator(seed)
	const pick = (n: number): number => Math.floor(random() * n)
	const log: string[] = []
	resetClocks()
	const dir = mkdtempSync(join(tmpdir(), 'kora-restores-'))
	const tills: Till[] = []
	const file = (name: string): string => join(dir, `${name}.db`)
	let epoch = 0

	const boot = (takesBack: boolean): KoraSyncServer =>
		world.run(
			SERVER_WORLD,
			() =>
				new KoraSyncServer({
					store: createSqliteServerStore({ filename: file('server'), nodeId: 'server' }),
					maxOpsPerMinute: 1e9,
					maxOpsPerMinutePerUser: 1e9,
					historyEpoch: `epoch-${epoch}`,
					...(takesBack
						? { acceptResuppliedHistory: { until: new Date(trueNow() + 30 * DAY) } }
						: {}),
				}),
		)
	let server = boot(false)
	/** Stop the server, do something with its file, and start it again. */
	const replace = async (from: string, to: string, takesBack: boolean): Promise<void> => {
		const lines = tills.map(({ device }) => device.line.up)
		for (const { device } of tills) device.online(false)
		await new Promise((resolve) => setTimeout(resolve, 20))
		await world.run(SERVER_WORLD, () => server.stop())
		for (const end of ['', '-wal', '-shm']) {
			if (existsSync(file(to) + end)) rmSync(file(to) + end)
			if (existsSync(file(from) + end)) copyFileSync(file(from) + end, file(to) + end)
		}
		server = boot(takesBack)
		tills.forEach(({ device }, index) => {
			device.line.server = server
			device.online(lines[index] === true)
		})
	}

	const sales = new Set<string>()
	let changes = 0
	/** Changes first sent into a dead line, with the epoch of the server at its other end. */
	const intoDeadLine: Array<{ change: number; epoch: number }> = []
	let price = 1

	try {
		for (let i = 0; i < 3; i++) {
			const offset = random() < 0.6 ? 0 : Math.round((random() * 2 - 1) * 2 * 60 * 1_000)
			tills.push(await Till.open(`d${i}`, dir, server, offset))
		}
		const item = (await (tills[0] as Till).device.insert('items', { price: 1, stock: 0 })).id
		for (const { device } of tills) {
			await vi.waitFor(async () => expect(await device.get('items', item)).not.toBeNull())
			await device.synced()
		}
		let takesBack = false
		await replace('server', 'copy', takesBack)

		for (let step = 0; step < 45; step++) {
			const till = tills[pick(tills.length)] as Till
			const { device } = till
			const say = (what: string): void => {
				log.push(`${device.name} ${what}`)
			}
			const action = random()
			if (action < 0.15) {
				sales.add((await device.insert('sales', { n: step })).id)
				say('sale')
			} else if (action < 0.2) {
				if (changes === MOST_CHANGES) continue
				device.online(true)
				await device.synced(10_000)
				const change = changes++
				await device.sendIntoDeadLine(() =>
					device.update('items', item, { stock: op.increment(4 ** change) }),
				)
				intoDeadLine.push({ change, epoch })
				say(`stock change ${change} into a dead line`)
				if (random() < 0.7) {
					await till.addAgain()
					device.online(true)
					await till.handOver()
					say('added again, handed over')
				}
			} else if (action < 0.42) {
				if (changes === MOST_CHANGES) continue
				await device.update('items', item, { stock: op.increment(4 ** changes) })
				say(`stock change ${changes++}`)
			} else if (action < 0.52) {
				await device.update('items', item, { price: ++price })
				say(`price ${price}`)
			} else if (action < 0.67) {
				device.online(!device.line.up)
				say(device.line.up ? 'online' : 'offline')
			} else if (action < 0.75) {
				await till.addAgain()
				say('added again')
				if (device.line.up && random() < 0.6) {
					await till.handOver()
					say('handed over')
				}
			} else if (action < 0.8) {
				await device.restart()
				say('restart')
			} else if (action < 0.83) {
				await device.crash()
				say('killed')
			} else if (action < 0.88) {
				await replace('server', 'copy', takesBack)
				log.push('backup')
			} else if (action < 0.94) {
				epoch++
				takesBack = random() < 0.4
				await replace('copy', 'server', takesBack)
				log.push(`restored${takesBack ? ', takes everything back' : ''}`)
			} else {
				await new Promise((resolve) => setTimeout(resolve, pick(60)))
			}
		}

		log.push('the end')
		for (const { device } of tills) device.online(true)
		for (const till of tills) {
			await till.device.synced(10_000)
			// Also what an account handed over before: the server may have lost it since.
			if ((till.device.status().heldNodes ?? []).length > 0) await till.handOver()
		}
		for (const { device } of tills) await device.synced(10_000)
		const last = await Till.open('last', dir, server)
		tills.push(last)

		const view = async ({ device }: Till): Promise<unknown> => ({
			price: (await device.get('items', item))?.price,
			sales: (await device.all('sales')).map((row) => row.id).sort(),
		})
		await vi.waitFor(
			async () => {
				for (const { device } of tills) await device.synced(1)
				const views = await Promise.all(tills.map(view))
				for (const [index, each] of views.entries()) {
					expect(each, `d${index}`).toMatchObject({ sales: [...sales].sort() })
					expect(each, `d${index}`).toEqual(views[0])
				}
			},
			{ timeout: 10_000, interval: 10 },
		)

		const totals = await Promise.all(
			tills.map(async ({ device }) => counted((await device.get('items', item))?.stock as number)),
		)
		for (const [index, total] of totals.entries()) {
			expect(Math.max(0, ...total), `d${index} counts each once`).toBeLessThan(2)
		}
		const told = new Set<number>()
		for (const { device } of tills) {
			const mine = new Map((await device.operations()).map((one) => [one.id, one]))
			for (const event of device.events) {
				if (event.type !== 'sync:local-node') continue
				for (const { operationId } of event.unrecovered ?? []) {
					told.add(Math.log2(mine.get(operationId)?.atomicOps?.stock?.value as number) / 2)
				}
			}
		}
		const atServer = totals[totals.length - 1] ?? []
		const silent = Array.from({ length: changes }, (_, i) => i).filter(
			(i) => atServer[i] !== 1 && !told.has(i),
		)
		expect(silent, 'changes that are lost and nobody was told').toEqual([])
		const heldBack = intoDeadLine.filter((one) => one.epoch === epoch && atServer[one.change] !== 1)
		expect(heldBack, 'changes held back that no replaced server can have').toEqual([])
	} catch (error) {
		throw new Error(
			`seed ${seed} (KORA_RESTORES_SEED=${seed}): ${error instanceof Error ? error.message : String(error)}\n${log.join('\n')}`,
		)
	} finally {
		for (const { device } of tills) await device.stop().catch(() => undefined)
		await world.run(SERVER_WORLD, () => server.stop())
		rmSync(dir, { recursive: true, force: true })
	}
}

describe('random histories of a server put back and devices added again', () => {
	let restoreClocks = (): void => {}
	beforeAll(() => {
		restoreClocks = installClocks()
	})
	afterAll(() => restoreClocks())

	const only = process.env.KORA_RESTORES_SEED
	const count = Number(process.env.KORA_RESTORES_HISTORIES ?? 25)
	const seeds = only ? [Number(only)] : Array.from({ length: count }, (_, i) => i + 1)
	test.each(seeds)('seed %i', history, 90_000)
})

import { copyFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { defineSchema, t } from '@korajs/core'
import type { KoraEvent, Operation } from '@korajs/core'
import type { SyncStatusInfo } from '@korajs/sync'
import { expect, vi } from 'vitest'
import type { KoraSyncServer } from '../../../packages/server/src/index'
import { createApp } from '../../src/create-app'
import { type Line, type World, world } from './clock-world'

export const RETRY_MS = 15

export const shopSchema = defineSchema({
	version: 1,
	collections: {
		items: {
			fields: { price: t.number().default(0), stock: t.number().merge('counter').default(0) },
		},
		sales: { fields: { n: t.number() } },
	},
})

export interface Row {
	id: string
	createdAt: number
	[field: string]: unknown
}

interface Collection {
	insert(data: Record<string, unknown>): Promise<Row>
	update(id: string, data: Record<string, unknown>): Promise<Row>
	findById(id: string): Promise<Row | null>
	where(conditions: Record<string, unknown>): { exec(): Promise<Row[]> }
}
type App = ReturnType<typeof createApp>

/** Who is signed in on a device, without a sign-in server. */
export class Person {
	calls = 0
	private readonly listeners = new Set<() => void>()
	constructor(private name: string | null) {}

	/** Another person, or nobody. Call it in the device's world. */
	become(name: string | null): void {
		this.name = name
		this.announce()
	}
	/** An auth event that changes nothing. */
	announce(): void {
		for (const listener of this.listeners) listener()
	}
	readonly binding = {
		auth: async (): Promise<{ token: string }> => ({
			token: this.name ? `token-${this.name}` : '',
		}),
		resolveSyncState: async () => {
			this.calls++
			return this.name === null
				? { state: 'signed-out' as const, mayConnectAnonymously: false as const }
				: { state: 'authenticated' as const, userId: this.name, token: `token-${this.name}` }
		},
		subscribe: (listener: () => void): (() => void) => {
			this.listeners.add(listener)
			return () => this.listeners.delete(listener)
		},
	}
}

/** A device with its own clock and line, running an app over a database file. */
export class ClockDevice {
	world: World
	readonly events: KoraEvent[] = []
	private app: App | null = null
	private copies = 0

	constructor(
		readonly name: string,
		private readonly dir: string,
		server: KoraSyncServer,
		readonly options: { offset?: number; person?: Person; online?: boolean } = {},
	) {
		this.world = {
			offset: options.offset ?? 0,
			line: { up: options.online !== false, connects: 0, server, cut: () => {} },
		}
	}

	get line(): Line {
		if (!this.world.line) throw new Error('a device has a line')
		return this.world.line
	}

	/** Cut or mend the line. */
	online(up: boolean): void {
		this.line.up = up
		if (!up) this.line.cut()
	}

	/** The line dies unnoticed, and what `change` makes the device send is lost with it. */
	async sendIntoDeadLine(change: () => Promise<unknown>): Promise<void> {
		this.line.swallowed = 0
		this.line.dead = true
		await change()
		await vi.waitFor(() => expect(this.line.swallowed).toBeGreaterThan(0), {
			timeout: 5_000,
			interval: 2,
		})
		this.online(false)
		this.line.dead = false
	}

	run<T>(call: (app: App) => T): T {
		const app = this.app
		if (!app) throw new Error(`${this.name} is not running`)
		return world.run(this.world, () => call(app))
	}

	collection<T>(name: string, call: (collection: Collection) => Promise<T>): Promise<T> {
		return this.run((app) =>
			call((app as unknown as Record<string, Collection>)[name] as Collection),
		)
	}
	insert(name: string, data: Record<string, unknown>): Promise<Row> {
		return this.collection(name, (c) => c.insert(data))
	}
	update(name: string, id: string, data: Record<string, unknown>): Promise<Row> {
		return this.collection(name, (c) => c.update(id, data))
	}
	get(name: string, id: string): Promise<Row | null> {
		return this.collection(name, (c) => c.findById(id))
	}
	all(name: string): Promise<Row[]> {
		return this.collection(name, (c) => c.where({}).exec())
	}
	operations(): Promise<Operation[]> {
		return this.run((app) => app.getStore().getAllOperations())
	}

	private get file(): string {
		return join(this.dir, `${this.name}-${this.copies}.db`)
	}

	async start(): Promise<void> {
		await world.run(this.world, async () => {
			const app = createApp({
				schema: shopSchema,
				store: { adapter: 'better-sqlite3', name: this.file },
				sync: {
					url: 'ws://memory',
					autoConnect: true,
					reconnectInterval: RETRY_MS,
					maxReconnectInterval: RETRY_MS * 2,
					...(this.options.person ? { authClient: this.options.person.binding } : {}),
				},
			})
			this.app = app
			for (const type of [
				'sync:clock-rebase',
				'sync:operation-rejected',
				'sync:local-node',
				'sync:history-rebase',
			] as const) {
				app.events.on(type, (event) => this.events.push(event))
			}
			await app.ready
		})
	}

	async stop(): Promise<void> {
		const app = this.app
		this.app = null
		if (app) await world.run(this.world, () => app.close())
	}

	async restart(): Promise<void> {
		await this.stop()
		await this.start()
	}

	/** The battery is pulled: what the disk holds at this moment is all the next start finds. */
	async crash(): Promise<void> {
		const { up } = this.line
		const from = this.file
		this.copies++
		for (const end of ['', '-wal', '-journal']) {
			if (existsSync(from + end)) copyFileSync(from + end, this.file + end)
		}
		const dying = this.app
		const deadWorld = this.world
		this.online(false)
		this.world = { ...deadWorld, line: { ...this.line, up, cut: () => {} } }
		await this.start()
		if (dying) await world.run(deadWorld, () => dying.close())
	}

	/**
	 * What an app does with a device that was added again: the work of its earlier accounts
	 * becomes the signed-in person's, and the device connects again to send it.
	 */
	async handOver(): Promise<void> {
		await this.run(async (app) => {
			const store = app.getStore()
			const own = store.getNodeId()
			const nodes = await store.listLocalNodes()
			const principal = nodes.find((node) => node.nodeId === own)?.principal
			if (!principal) throw new Error(`nobody is signed in on ${this.name}`)
			for (const node of nodes) {
				if (node.nodeId === own || node.principal === principal) continue
				await store.dropLocalNode(node.nodeId)
				await store.retireLocalNode(node.nodeId, principal, 'app')
			}
			await app.sync?.disconnect()
			await app.sync?.connect()
		})
	}

	status(): SyncStatusInfo {
		return this.run((app) => {
			if (!app.sync) throw new Error('sync is configured')
			return app.sync.getStatus()
		})
	}

	async synced(timeout = 5_000): Promise<void> {
		await vi.waitFor(
			() => {
				const status = this.status()
				expect(`${status.status}/${status.pendingOperations}`).toBe('synced/0')
			},
			{ timeout, interval: 5 },
		)
	}
}

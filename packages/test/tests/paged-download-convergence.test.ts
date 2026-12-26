/**
 * Full downloads in pages, against everything that can happen meanwhile: random histories of
 * writes, deletes, moves between groups, grants, revokes, role changes, rule deploys, cut
 * connections and server restarts, with real devices. At the end every device must hold exactly
 * what the rules let its user read, whatever it went through, and on the way it must never call
 * itself complete too early, never be sent a page with a record it may not read, and never lose
 * a write of its own without saying so.
 *
 * A failure prints its seed. `KORA_CONVERGENCE_SEED=<n>` replays one history,
 * `KORA_CONVERGENCE_RUNS=<n>` runs more, and `KORA_CONVERGENCE_CLIENT=<repo>` takes the devices
 * from another built checkout (a released version), to test it against this server.
 * `KORA_CONVERGENCE_STORE=sqlite|postgres` picks the server's store (Postgres: KORA_PG_TEST_URL).
 */
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { anyone, defineSchema, member, memberOfKey, owner, t } from '@korajs/core'
import type { KoraEvent, Operation, SchemaDefinition } from '@korajs/core'
import { SimpleEventEmitter } from '@korajs/core/internal'
import {
	KoraSyncServer,
	MemoryServerStore,
	type ServerStore,
	TokenAuthProvider,
	createPostgresServerStore,
	createSqliteServerStore,
} from '@korajs/server'
import { createServerTransportPair } from '@korajs/server/internal'
import type { SyncMessage, SyncTransport } from '@korajs/sync'
import { describe, expect, test } from 'vitest'

const RUNS = Number(process.env.KORA_CONVERGENCE_RUNS ?? 40)
const FIRST_SEED = Number(process.env.KORA_CONVERGENCE_SEED ?? 1)
const CLIENT_FROM = process.env.KORA_CONVERGENCE_CLIENT
const STORE = process.env.KORA_CONVERGENCE_STORE ?? 'memory'
const ONE_SEED =
	process.env.KORA_CONVERGENCE_SEED !== undefined && !process.env.KORA_CONVERGENCE_RUNS

/** The rules, in the forms a deploy switches between. */
function makeSchema(commentsRole: 'view' | 'edit'): SchemaDefinition {
	return defineSchema({
		version: 1,
		access: {
			memberships: 'members',
			roles: ['view', 'edit', 'manage'],
			groups: { documents: { owner: 'ownerId', role: 'manage' } },
		},
		collections: {
			members: {
				fields: { userId: t.string(), group: t.string(), role: t.string() },
				access: { read: memberOfKey('group', 'manage') },
			},
			documents: {
				fields: { title: t.string(), ownerId: t.string().stamp('userId') },
				access: {
					read: member('id'),
					create: owner('ownerId'),
					update: member('id', 'edit'),
					delete: member('id', 'manage'),
				},
			},
			comments: {
				fields: { documentId: t.string(), body: t.string() },
				access: {
					read: member('documentId', commentsRole, { group: 'documents' }),
					create: member('documentId', 'view', { group: 'documents' }),
					update: member('documentId', 'view', { group: 'documents' }),
					delete: member('documentId', 'view', { group: 'documents' }),
				},
			},
			drafts: {
				fields: { documentId: t.string(), body: t.string() },
				access: {
					read: member('documentId', 'edit', { group: 'documents' }),
					create: member('documentId', 'edit', { group: 'documents' }),
					update: anyone({ writes: true }),
				},
			},
		},
	})
}

const ROLES = ['view', 'edit', 'manage'] as const
type Role = (typeof ROLES)[number]
type Row = Record<string, unknown> & { id: string }

interface ClientPackages {
	Store: typeof import('@korajs/store').Store
	BetterSqlite3Adapter: typeof import('@korajs/store/better-sqlite3').BetterSqlite3Adapter
	SyncEngine: typeof import('@korajs/sync').SyncEngine
	ApplyPipeline: typeof import('korajs/testing').ApplyPipeline
	MergeAwareSyncStore: typeof import('korajs/testing').MergeAwareSyncStore
	StoreQueueStorage: typeof import('korajs/testing').StoreQueueStorage
	StoreSyncStatePersistence: typeof import('korajs/testing').StoreSyncStatePersistence
}

async function clientPackages(): Promise<ClientPackages> {
	if (!CLIENT_FROM) {
		return {
			...(await import('@korajs/store')),
			...(await import('@korajs/store/better-sqlite3')),
			...(await import('@korajs/sync')),
			...(await import('korajs/testing')),
		}
	}
	const load = (path: string): Promise<Partial<ClientPackages>> =>
		import(/* @vite-ignore */ pathToFileURL(join(CLIENT_FROM, path)).href)
	return {
		...(await load('packages/store/dist/index.js')),
		...(await load('packages/store/dist/adapters/better-sqlite3.js')),
		...(await load('packages/sync/dist/index.js')),
		...(await load('kora/dist/testing.js')),
	} as ClientPackages
}

/** A small, fast, seeded generator (mulberry32). */
function random(seed: number): () => number {
	let state = seed >>> 0
	return () => {
		state = (state + 0x6d2b79f5) >>> 0
		let z = state
		z = Math.imul(z ^ (z >>> 15), z | 1)
		z ^= z + Math.imul(z ^ (z >>> 7), z | 61)
		return ((z ^ (z >>> 14)) >>> 0) / 4294967296
	}
}

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
async function until(done: () => boolean, what: string, ms = 10_000): Promise<void> {
	const deadline = Date.now() + ms
	while (!done()) {
		if (Date.now() > deadline) throw new Error(`Timed out: ${what}`)
		await new Promise((resolve) => setTimeout(resolve, 1))
	}
}

let pgSchemas = 0
/** Run one statement on the Postgres test database. */
async function administer(statement: string): Promise<void> {
	const serverRequire = createRequire(createRequire(import.meta.url).resolve('@korajs/server'))
	const { default: postgres } = serverRequire('postgres') as {
		default: (
			url: string,
			options: { max: number; onnotice: () => void },
		) => {
			unsafe(query: string): Promise<unknown>
			end(): Promise<void>
		}
	}
	const sql = postgres(process.env.KORA_PG_TEST_URL ?? '', { max: 1, onnotice: () => {} })
	try {
		await sql.unsafe(statement)
	} finally {
		await sql.end()
	}
}

/** An empty store of the kind under test. */
async function openStore(): Promise<ServerStore> {
	if (STORE === 'sqlite') return createSqliteServerStore({ filename: ':memory:' })
	if (STORE === 'postgres') {
		// Each history has a schema of its own, dropped with the store.
		const name = `paged_${process.pid}_${++pgSchemas}`
		await administer(`CREATE SCHEMA ${name}`)
		const url = new URL(process.env.KORA_PG_TEST_URL ?? '')
		url.searchParams.set('search_path', name)
		const store = await createPostgresServerStore({ connectionString: url.href })
		const close = store.close.bind(store)
		store.close = async () => {
			await close()
			await administer(`DROP SCHEMA ${name} CASCADE`)
		}
		return store
	}
	return new MemoryServerStore()
}

class World {
	readonly devices: Device[] = []
	schema = makeSchema('view')
	commentsRole: Role = 'view'
	server: KoraSyncServer
	/** What went wrong on the way. */
	readonly faults: string[] = []
	pages = 0
	resumes = 0

	constructor(
		readonly client: ClientPackages,
		readonly store: ServerStore,
		readonly settings: { deliveryBatchBytes: number; batchSize: number },
	) {
		this.server = this.serve()
	}

	private serve(): KoraSyncServer {
		return new KoraSyncServer({
			store: this.store,
			schemaVersion: 1,
			supportedSchemaVersions: { min: 1, max: 1 },
			auth: new TokenAuthProvider({ validate: async (token) => ({ userId: token }) }),
			deliveryPollIntervalMs: 20,
			fullDownloads: { maxConcurrent: 2 },
			maxOpsPerMinute: 1_000_000,
			logger: { log: () => {} },
			...this.settings,
		})
	}

	/** Stop the server and start another on the same data, perhaps with other rules. */
	async restart(commentsRole = this.commentsRole): Promise<void> {
		for (const device of this.devices) await device.disconnect()
		await this.server.stop()
		if (commentsRole !== this.commentsRole) {
			this.commentsRole = commentsRole
			this.schema = makeSchema(commentsRole as 'view' | 'edit')
			await this.store.setSchema(this.schema)
		}
		this.server = this.serve()
	}

	async rows(collection: string): Promise<Row[]> {
		return (await this.store.queryCollection(collection)) as Row[]
	}

	/** What `user` may read now, worked out from the stored rows and nothing else. */
	async readable(user: string): Promise<Record<string, Row[]>> {
		const documents = await this.rows('documents')
		const roles = new Map<string, number>()
		for (const document of documents) {
			if (document.ownerId === user) roles.set(document.id, ROLES.indexOf('manage'))
		}
		const live = new Set(documents.map((document) => document.id))
		const members = await this.rows('members')
		for (const row of members) {
			const id = String(row.group).slice('documents:'.length)
			if (row.userId !== user || !live.has(id)) continue
			roles.set(id, Math.max(roles.get(id) ?? -1, ROLES.indexOf(row.role as Role)))
		}
		const may = (id: unknown, role: Role): boolean =>
			(roles.get(String(id)) ?? -1) >= ROLES.indexOf(role)
		return {
			documents: documents.filter((row) => may(row.id, 'view')),
			comments: (await this.rows('comments')).filter((row) =>
				may(row.documentId, this.commentsRole),
			),
			drafts: (await this.rows('drafts')).filter((row) => may(row.documentId, 'edit')),
		}
	}

	async close(): Promise<void> {
		for (const device of this.devices) await device.close()
		await this.server.stop()
		await this.store.close()
	}
}

class Device {
	private readonly emitter = new SimpleEventEmitter()
	private readonly adapter
	readonly store
	private engine: InstanceType<ClientPackages['SyncEngine']> | null = null
	private transport: ReturnType<typeof createServerTransportPair>['client'] | null = null
	/** Local writes whose fate the device has not learned. */
	readonly refused = new Set<string>()

	constructor(
		private readonly world: World,
		readonly user: string,
		readonly name: string,
	) {
		const { Store, BetterSqlite3Adapter, ApplyPipeline } = world.client
		this.adapter = new BetterSqlite3Adapter(':memory:')
		this.store = new Store({ schema: world.schema, adapter: this.adapter, emitter: this.emitter })
		this.store.setLocalMutationHandler(
			new ApplyPipeline({ store: this.store, emitter: this.emitter }),
		)
		this.emitter.on('operation:created', (event: { operation: Operation }) => {
			if (this.connected()) this.engine?.pushOperation(event.operation).catch(() => {})
		})
		this.emitter.on(
			'sync:operation-rejected',
			(event: Extract<KoraEvent, { type: 'sync:operation-rejected' }>) => {
				this.refused.add(event.operationId)
			},
		)
	}

	async open(): Promise<void> {
		await this.store.open()
		await this.store.bindPrincipal(this.user)
	}

	connected(): boolean {
		return this.transport?.isConnected() === true
	}

	get status(): string {
		return this.engine?.getStatus().status ?? 'offline'
	}

	/** Connect; the line is cut after `cutAfter` batches from the server. */
	async connect(cutAfter = Number.POSITIVE_INFINITY): Promise<void> {
		await this.disconnect()
		const { SyncEngine, MergeAwareSyncStore, StoreQueueStorage, StoreSyncStatePersistence } =
			this.world.client
		const pair = createServerTransportPair()
		const { client } = pair
		let batches = 0
		const deliver = client._receiveFromServer.bind(client)
		client._receiveFromServer = (message: SyncMessage) => {
			this.inspect(message)
			deliver(message)
			if (message.type === 'operation-batch' && ++batches >= cutAfter) {
				setImmediate(() => void client.disconnect())
			}
		}
		const engine = new SyncEngine({
			transport: client as unknown as SyncTransport,
			store: new MergeAwareSyncStore(this.store, this.emitter),
			queueStorage: new StoreQueueStorage(this.adapter),
			syncState: new StoreSyncStatePersistence(this.store),
			config: { url: 'ws://test', schemaVersion: 1, auth: async () => ({ token: this.user }) },
			emitter: this.emitter,
		})
		this.engine = engine
		this.transport = client
		this.world.server.handleConnection(pair.server)
		await engine.start().catch(() => {})
	}

	/** Checks every message on its way to the device. */
	private inspect(message: SyncMessage): void {
		if (message.type !== 'operation-batch') return
		if (!message.accessRulesKey?.startsWith('kora:partial:page:')) return
		this.world.pages += 1
		if (message.isFinal) this.world.faults.push(`${this.name}: a page was marked final`)
		if (message.baseDeliverySequence !== message.maxDeliverySequence) {
			this.world.faults.push(`${this.name}: a page moved the watermark`)
		}
	}

	async disconnect(): Promise<void> {
		const engine = this.engine
		this.engine = null
		this.transport = null
		await engine?.stop().catch(() => {})
	}

	async rows(collection: string): Promise<Row[]> {
		return (await this.store.collection(collection).where({}).exec()) as Row[]
	}

	/** Stay connected until the device says it is up to date, reconnecting as an app would. */
	async catchUp(): Promise<void> {
		const deadline = Date.now() + 20_000
		for (;;) {
			if (!this.connected()) await this.connect()
			await until(
				() => this.status === 'synced' || !this.connected() || Date.now() > deadline,
				`${this.name} to catch up (${this.status})`,
				25_000,
			)
			if (this.status === 'synced') return
			if (Date.now() > deadline) throw new Error(`${this.name} does not get past ${this.status}`)
		}
	}

	async close(): Promise<void> {
		await this.disconnect()
		await this.store.close()
	}
}

const comparable = (collection: string, rows: Row[]): string[] =>
	rows
		.map((row) =>
			collection === 'documents'
				? `${row.id} ${String(row.title)}`
				: `${row.id} ${String(row.documentId)} ${String(row.body)}`,
		)
		.sort()

async function runHistory(seed: number, client: ClientPackages): Promise<World> {
	const next = random(seed)
	const int = (n: number): number => Math.floor(next() * n)
	const pick = <T>(list: readonly T[]): T | undefined => list[int(list.length)]
	const world = new World(client, await openStore(), {
		deliveryBatchBytes: 700 + int(6_000),
		batchSize: 2 + int(40),
	})
	const log: string[] = []
	const users = ['bob', 'cat']
	const own: { device: Device; collection: string; id: string }[] = []
	try {
		await world.store.setSchema(world.schema)
		let made = 0
		const text = (): string => `${++made}-${'x'.repeat(int(300))}`
		const apply = async (
			type: 'insert' | 'update' | 'delete',
			collection: string,
			recordId: string,
			data?: Record<string, unknown>,
		): Promise<void> => {
			await world.server
				.getKoraContext()
				.apply({ type, collection, recordId, ...(data ? { data } : {}) })
		}
		const documents = ['d1', 'd2', 'd3', 'd4']
		const group = (id: string): ['documents', string] => ['documents', id]
		for (const id of documents) {
			await apply('insert', 'documents', id, { title: text(), ownerId: 'ann' })
			for (let i = int(14); i > 0; i--) {
				await apply('insert', 'comments', `c${++made}`, { documentId: id, body: text() })
			}
			for (let i = int(5); i > 0; i--) {
				await apply('insert', 'drafts', `s${++made}`, { documentId: id, body: text() })
			}
		}
		for (const user of users) {
			for (const id of documents) {
				if (next() < 0.5) {
					await world.server.access.grant({
						userId: user,
						group: group(id),
						role: pick(ROLES) ?? 'view',
					})
				}
			}
		}
		for (const [index, user] of ['bob', 'bob', 'cat'].entries()) {
			const device = new Device(world, user, `${user}-${index}`)
			await device.open()
			world.devices.push(device)
		}

		const step = async (): Promise<void> => {
			const document = pick(documents) ?? 'd1'
			const user = pick(users) ?? 'bob'
			const device = pick(world.devices) as Device
			const dice = next()
			if (dice < 0.3) {
				const cut = next() < 0.75 ? 1 + int(12) : Number.POSITIVE_INFINITY
				log.push(`${device.name} connects, cut after ${cut}`)
				await device.connect(cut)
			} else if (dice < 0.36) {
				log.push(`${device.name} disconnects`)
				await device.disconnect()
			} else if (dice < 0.46) {
				const role = pick(ROLES) ?? 'view'
				log.push(`grant ${user} ${role} on ${document}`)
				await world.server.access.grant({ userId: user, group: group(document), role })
			} else if (dice < 0.55) {
				log.push(`revoke ${user} on ${document}`)
				await world.server.access.revoke({ userId: user, group: group(document) })
			} else if (dice < 0.65) {
				log.push(`new comment in ${document}`)
				await apply('insert', 'comments', `c${++made}`, { documentId: document, body: text() })
			} else if (dice < 0.86) {
				const collection = pick(['comments', 'comments', 'drafts']) ?? 'comments'
				const row = pick(await world.rows(collection))
				if (!row) return
				if (dice < 0.72) {
					log.push(`edit ${row.id}`)
					await apply('update', collection, row.id, { body: text() })
				} else if (dice < 0.8) {
					log.push(`move ${row.id} to ${document}`)
					await apply('update', collection, row.id, { documentId: document })
				} else {
					log.push(`delete ${row.id}`)
					await apply('delete', collection, row.id)
				}
			} else if (dice < 0.88) {
				const role = next() < 0.5 ? 'view' : 'edit'
				log.push(`server restarts, comments need ${role}`)
				await world.restart(role)
			} else if (dice < 0.9) {
				log.push('server restarts')
				await world.restart()
			} else if (dice < 0.92) {
				const exists = (await world.rows('documents')).some((row) => row.id === document)
				log.push(`${exists ? 'delete' : 'restore'} ${document}`)
				await apply(
					exists ? 'delete' : 'update',
					'documents',
					document,
					exists ? undefined : { title: text() },
				)
			} else {
				const readable = (await device.rows('documents')).map((row) => row.id)
				const target = pick(readable)
				if (!target) return
				log.push(`${device.name} writes a comment in ${target}`)
				const row = (await device.store
					.collection('comments')
					.insert({ documentId: target, body: text() })) as Row
				own.push({ device, collection: 'comments', id: row.id })
			}
		}
		for (let i = 0; i < 24; i++) {
			await step()
			for (let wait = int(6); wait > 0; wait--) await turn()
			for (const device of world.devices) {
				const key = await device.store.loadAccessRulesKey()
				if (device.status === 'synced' && key?.startsWith('kora:partial:') && !CLIENT_FROM) {
					world.faults.push(`${device.name} said synced with key ${key.slice(0, 20)}`)
				}
			}
		}

		// Everyone comes back and stays.
		await Promise.all(world.devices.map((device) => device.catchUp()))
		const settled = async (): Promise<string[]> => {
			const wrong: string[] = []
			for (const device of world.devices) {
				const may = await world.readable(device.user)
				for (const [collection, rows] of Object.entries(may)) {
					const expected = comparable(collection, rows)
					const got = comparable(collection, await device.rows(collection))
					const missing = expected.filter((row) => !got.includes(row))
					// A record the device made itself in a place it may write to but not read from
					// is its own data, and stays.
					const mine = own.filter((made) => made.device === device).map((made) => made.id)
					const extra = got.filter(
						(row) => !expected.includes(row) && !mine.some((id) => row.startsWith(`${id} `)),
					)
					if (missing.length + extra.length > 0) {
						wrong.push(
							`${device.name} ${collection}: missing [${missing.map((r) => r.slice(0, 40)).join('; ')}] extra [${extra.map((r) => r.slice(0, 40)).join('; ')}]`,
						)
					}
				}
			}
			return wrong
		}
		// A device's last writes reach the others through the running server.
		let wrong = await settled()
		for (const deadline = Date.now() + 5_000; wrong.length > 0 && Date.now() < deadline; ) {
			await new Promise((resolve) => setTimeout(resolve, 20))
			await Promise.all(world.devices.map((device) => device.catchUp()))
			wrong = await settled()
		}
		for (const { device, collection, id } of own) {
			const operations = await world.store.getRecordOperations(collection, id)
			if (operations.length === 0 && device.refused.size === 0) {
				wrong.push(`${device.name} lost its own ${collection}/${id}`)
			}
		}
		for (const device of world.devices) {
			const key = await device.store.loadAccessRulesKey()
			if (key !== null && !/^[0-9a-f]{32}$/.test(key)) wrong.push(`${device.name} ends with ${key}`)
		}
		const problems = [...world.faults, ...wrong]
		if (problems.length > 0) throw new Error(problems.join('\n'))
		return world
	} catch (error) {
		console.error(
			`Seed ${seed} failed (KORA_CONVERGENCE_SEED=${seed}). ${JSON.stringify(world.settings)}\n${log.join('\n')}`,
		)
		throw error
	} finally {
		await world.close()
	}
}

describe('paged downloads converge', () => {
	test(
		`${ONE_SEED ? 1 : RUNS} random histories from seed ${FIRST_SEED}`,
		async () => {
			const client = await clientPackages()
			let pages = 0
			const failed: string[] = []
			for (let seed = FIRST_SEED; seed < FIRST_SEED + (ONE_SEED ? 1 : RUNS); seed++) {
				try {
					pages += (await runHistory(seed, client)).pages
				} catch (error) {
					failed.push(
						`${seed}: ${error instanceof Error ? error.message.slice(0, 600) : String(error)}`,
					)
					if (failed.length >= 5) break
				}
			}
			expect(failed).toEqual([])
			// The histories must actually exercise what this test is for.
			if (!ONE_SEED) expect(pages).toBeGreaterThan(RUNS)
			if (RUNS > 100) console.info(`${RUNS} histories, ${pages} pages`)
		},
		Math.max(120_000, RUNS * 5_000),
	)
})

/**
 * A server under access rules and real devices that sync with it, for tests of what a device
 * holds: lines that are cut at any batch, servers that restart with other rules or are put back
 * from a copy, and what each user may read, worked out from the stored rows alone.
 *
 * `KORA_CONVERGENCE_CLIENT=<repo>` takes the devices from another built checkout (a released
 * version). `KORA_CONVERGENCE_STORE=sqlite|postgres` picks the server's store (Postgres:
 * KORA_PG_TEST_URL).
 */
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { anyone, defineSchema, member, memberOfKey, owner, t } from '@korajs/core'
import type { KoraEvent, Operation, SchemaDefinition } from '@korajs/core'
import { SimpleEventEmitter } from '@korajs/core/internal'
import {
	KoraSyncServer,
	type Logger,
	MemoryServerStore,
	type ServerStore,
	TokenAuthProvider,
	createPostgresServerStore,
	createSqliteServerStore,
} from '@korajs/server'
import { createServerTransportPair } from '@korajs/server/internal'
import type { SyncMessage, SyncTransport } from '@korajs/sync'

export const CLIENT_FROM = process.env.KORA_CONVERGENCE_CLIENT
export const STORE = process.env.KORA_CONVERGENCE_STORE ?? 'memory'

/**
 * The rules, in the forms a deploy switches between. With `related` the collections name each
 * other's records, and a device's database refuses a record that names one it does not have.
 */
export function makeSchema(commentsRole: 'view' | 'edit', related: boolean): SchemaDefinition {
	const names = (from: string, field: string, to: string) =>
		({ from, field, to, type: 'many-to-one', onDelete: 'no-action' }) as const
	return defineSchema({
		version: 1,
		...(related
			? {
					relations: {
						commentDocument: names('comments', 'documentId', 'documents'),
						commentReply: names('comments', 'replyTo', 'comments'),
						commentLabel: names('comments', 'labelId', 'labels'),
						commentKind: names('comments', 'kindId', 'kinds'),
						labelKind: names('labels', 'kindId', 'kinds'),
						kindKind: names('kinds', 'partOf', 'kinds'),
						draftDocument: names('drafts', 'documentId', 'documents'),
					},
				}
			: {}),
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
				fields: {
					documentId: t.string(),
					body: t.string(),
					replyTo: t.string().optional(),
					labelId: t.string().optional(),
					kindId: t.string().optional(),
				},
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
			// No access rules: it comes with the ordinary stream, after the pages.
			labels: { fields: { name: t.string(), kindId: t.string().optional() } },
			// Everyone reads it, so joining a group changes nothing about it.
			kinds: {
				fields: { name: t.string(), partOf: t.string().optional() },
				access: { read: anyone(), write: anyone({ writes: true }) },
			},
		},
	})
}

export const ROLES = ['view', 'edit', 'manage'] as const
export type Role = (typeof ROLES)[number]
export type Row = Record<string, unknown> & { id: string }

export interface ClientPackages {
	Store: typeof import('@korajs/store').Store
	BetterSqlite3Adapter: typeof import('@korajs/store/better-sqlite3').BetterSqlite3Adapter
	SyncEngine: typeof import('@korajs/sync').SyncEngine
	WebSocketTransport: typeof import('@korajs/sync').WebSocketTransport
	ApplyPipeline: typeof import('korajs/testing').ApplyPipeline
	MergeAwareSyncStore: typeof import('korajs/testing').MergeAwareSyncStore
	StoreQueueStorage: typeof import('korajs/testing').StoreQueueStorage
	StoreSyncStatePersistence: typeof import('korajs/testing').StoreSyncStatePersistence
}

export async function clientPackages(): Promise<ClientPackages> {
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
export function random(seed: number): () => number {
	let state = seed >>> 0
	return () => {
		state = (state + 0x6d2b79f5) >>> 0
		let z = state
		z = Math.imul(z ^ (z >>> 15), z | 1)
		z ^= z + Math.imul(z ^ (z >>> 7), z | 61)
		return ((z ^ (z >>> 14)) >>> 0) / 4294967296
	}
}

export const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
export async function until(done: () => boolean, what: string, ms = 10_000): Promise<void> {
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
export async function openStore(): Promise<ServerStore> {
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

/** A store in a file, which can be put back from a copy. */
export class FileStore {
	private readonly dir = mkdtempSync(join(tmpdir(), 'kora-paged-'))
	private readonly file = join(this.dir, 'server.db')
	private readonly copy = join(this.dir, 'copy.db')

	open(): ServerStore {
		return createSqliteServerStore({ filename: this.file })
	}

	/** Both only while the store is closed: then the file is all there is. */
	keepCopy(): void {
		copyFileSync(this.file, this.copy)
	}
	putBack(): void {
		for (const suffix of ['-wal', '-shm']) rmSync(`${this.file}${suffix}`, { force: true })
		copyFileSync(this.copy, this.file)
	}
	remove(): void {
		rmSync(this.dir, { recursive: true, force: true })
	}
}

export class World {
	readonly devices: Device[] = []
	schema: SchemaDefinition
	commentsRole: Role = 'view'
	server: KoraSyncServer
	/** What went wrong on the way. */
	readonly faults: string[] = []
	pages = 0

	constructor(
		readonly client: ClientPackages,
		public store: ServerStore,
		readonly settings: {
			deliveryBatchBytes: number
			batchSize: number
			deliveryPollIntervalMs?: number
			fullDownloads?: { maxConcurrent: number }
			appHeartbeatIntervalMs?: number
			deliveryMaxUnackedBytes?: number
			logger?: Logger
		},
		readonly related: boolean,
		private readonly file: FileStore | null = null,
	) {
		this.schema = makeSchema('view', related)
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
			this.schema = makeSchema(commentsRole as 'view' | 'edit', this.related)
			await this.store.setSchema(this.schema)
		}
		this.server = this.serve()
	}

	/** Stop the server and start one whose schema has no access rules at all. */
	async dropRules(): Promise<void> {
		for (const device of this.devices) await device.disconnect()
		await this.server.stop()
		const { access: _rules, ...schema } = this.schema
		const collections = Object.fromEntries(
			Object.entries(schema.collections).map(([name, { access: _own, ...rest }]) => [name, rest]),
		)
		this.schema = { ...schema, collections }
		await this.store.setSchema(this.schema)
		this.server = this.serve()
	}

	/** Stop, copy the database or put it back from the copy, and start again without saying so. */
	async stopAnd(work: 'keepCopy' | 'putBack'): Promise<void> {
		if (!this.file) throw new Error('This world has no file')
		for (const device of this.devices) await device.disconnect()
		await this.server.stop()
		await this.store.close()
		this.file[work]()
		this.store = this.file.open()
		await this.store.setSchema(this.schema)
		this.server = this.serve()
	}

	/** Another server on the same data: what is written there reaches this one when it looks. */
	another(): KoraSyncServer {
		return this.serve()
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
			labels: await this.rows('labels'),
			kinds: await this.rows('kinds'),
		}
	}

	async close(): Promise<void> {
		for (const device of this.devices) await device.close()
		await this.server.stop()
		await this.store.close()
		this.file?.remove()
	}
}

export class Device {
	private readonly emitter = new SimpleEventEmitter()
	private readonly adapter
	readonly store
	private engine: InstanceType<ClientPackages['SyncEngine']> | null = null
	private transport: { isConnected(): boolean } | null = null
	/** The app dies each time right after a batch is committed: nothing saved later is kept. */
	diesAfterCommit = false
	/** Every batch the server sent it, over all its connections. */
	readonly received: Extract<SyncMessage, { type: 'operation-batch' }>[] = []
	/** Batches that reach it on a connection; the rest are lost on the way. */
	hears = Number.POSITIVE_INFINITY
	/** Batches lost on the way, whichever it says. */
	loses: (message: Extract<SyncMessage, { type: 'operation-batch' }>) => boolean = () => false
	/** Asked about every message of the server; false: the line died before it, and is cut. */
	carries: (message: SyncMessage) => boolean = () => true
	/** Messages of any kind that are lost on the way, on a line that goes on. */
	drops: (message: SyncMessage) => boolean = () => false
	/** How long a message takes to reach it, in milliseconds. */
	delay = 0
	/** Its engine does not hear of writes (one is being replaced): the next one finds them in the log. */
	silent = false
	/** What it uploads is on its way, and reaches the server only when this is set back. */
	private held: (() => void)[] | null = null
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
			if (this.connected() && !this.silent)
				this.engine?.pushOperation(event.operation).catch(() => {})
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

	get watermark(): number {
		return this.engine?.getStatus().deliveryWatermark ?? 0
	}

	get status(): string {
		return this.engine?.getStatus().status ?? 'offline'
	}

	/** Connect; the line is cut after `cutAfter` batches from the server. */
	async connect(cutAfter = Number.POSITIVE_INFINITY): Promise<void> {
		await this.disconnect()
		const pair = createServerTransportPair()
		const { client } = pair
		let batches = 0
		const deliver = client._receiveFromServer.bind(client)
		let dead = false
		client._receiveFromServer = (message: SyncMessage) => {
			if (dead || !this.carries(message)) {
				if (!dead) setImmediate(() => void client.disconnect())
				dead = true
				return
			}
			if (this.drops(message)) return
			// Cut after 0: the answer to the handshake arrives, and nothing of what follows it.
			if (cutAfter === 0 && message.type === 'operation-batch') {
				void client.disconnect()
				return
			}
			if (message.type === 'operation-batch' && (batches >= this.hears || this.loses(message))) {
				return
			}
			this.inspect(message)
			if (this.delay > 0) setTimeout(() => deliver(message), this.delay)
			else deliver(message)
			if (message.type === 'operation-batch' && ++batches >= cutAfter) {
				setImmediate(() => void client.disconnect())
			}
		}
		if (this.held) this.held = []
		const send = client.send.bind(client)
		client.send = (message: SyncMessage) => {
			if (this.held && message.type === 'operation-batch') this.held.push(() => send(message))
			else send(message)
		}
		const engine = this.newEngine(client as unknown as SyncTransport)
		this.engine = engine
		this.transport = client
		this.world.server.handleConnection(pair.server)
		await engine.start().catch(() => {})
	}

	/** Connect over a real socket. */
	async connectTo(url: string): Promise<void> {
		await this.disconnect()
		const transport = new this.world.client.WebSocketTransport()
		const engine = this.newEngine(transport, url)
		this.engine = engine
		this.transport = transport
		await engine.start().catch(() => {})
	}

	private newEngine(
		transport: SyncTransport,
		url = 'ws://test',
	): InstanceType<ClientPackages['SyncEngine']> {
		const { SyncEngine, MergeAwareSyncStore, StoreQueueStorage, StoreSyncStatePersistence } =
			this.world.client
		const syncState = new StoreSyncStatePersistence(this.store)
		if (this.diesAfterCommit) syncState.saveDeliveryAnchor = async () => {}
		return new SyncEngine({
			transport,
			store: new MergeAwareSyncStore(this.store, this.emitter),
			queueStorage: new StoreQueueStorage(this.adapter),
			syncState,
			config: { url, schemaVersion: 1, auth: async () => ({ token: this.user }) },
			emitter: this.emitter,
		})
	}

	holdUploads(): void {
		this.held = []
	}

	releaseUploads(): void {
		const held = this.held ?? []
		this.held = null
		for (const send of held) send()
	}

	/** Checks every message on its way to the device. */
	private inspect(message: SyncMessage): void {
		if (message.type !== 'operation-batch') return
		this.received.push(message)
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

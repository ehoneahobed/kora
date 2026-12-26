/**
 * Full downloads in pages, against everything that can happen meanwhile: random histories of
 * writes, deletes, moves between groups, grants, revokes, role changes, rule deploys, cut
 * connections, server restarts and a server put back from an older copy, with real devices. At the end every device must hold exactly
 * what the rules let its user read, whatever it went through, and on the way it must never call
 * itself complete too early, never be sent a page with a record it may not read, and never lose
 * a write of its own without saying so.
 *
 * A failure prints its seed. `KORA_CONVERGENCE_SEED=<n>` replays one history,
 * `KORA_CONVERGENCE_RUNS=<n>` runs more, and `KORA_CONVERGENCE_CLIENT=<repo>` takes the devices
 * from another built checkout (a released version), to test it against this server.
 * `KORA_CONVERGENCE_STORE=sqlite|postgres` picks the server's store (Postgres: KORA_PG_TEST_URL).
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

/**
 * The rules, in the forms a deploy switches between. With `related` the collections name each
 * other's records, and a device's database refuses a record that names one it does not have.
 */
function makeSchema(commentsRole: 'view' | 'edit', related: boolean): SchemaDefinition {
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

const LEFT_OUT = 'rescope.records_left_out'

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

/** A store in a file, which can be put back from a copy. */
class FileStore {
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

class World {
	readonly devices: Device[] = []
	schema: SchemaDefinition
	commentsRole: Role = 'view'
	server: KoraSyncServer
	/** What went wrong on the way. */
	readonly faults: string[] = []
	pages = 0
	/** What the server says it kept back. */
	readonly leftOut: { count?: number; details?: Record<string, unknown> }[] = []

	constructor(
		readonly client: ClientPackages,
		public store: ServerStore,
		readonly settings: {
			deliveryBatchBytes: number
			batchSize: number
			deliveryPollIntervalMs?: number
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
			logger: { log: (entry) => void (entry.event === LEFT_OUT && this.leftOut.push(entry)) },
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

class Device {
	private readonly emitter = new SimpleEventEmitter()
	private readonly adapter
	readonly store
	private engine: InstanceType<ClientPackages['SyncEngine']> | null = null
	private transport: ReturnType<typeof createServerTransportPair>['client'] | null = null
	/** The app dies each time right after a batch is committed: nothing saved later is kept. */
	diesAfterCommit = false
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
			// Cut after 0: the answer to the handshake arrives, and nothing of what follows it.
			if (cutAfter === 0 && message.type === 'operation-batch') {
				void client.disconnect()
				return
			}
			this.inspect(message)
			deliver(message)
			if (message.type === 'operation-batch' && ++batches >= cutAfter) {
				setImmediate(() => void client.disconnect())
			}
		}
		const syncState = new StoreSyncStatePersistence(this.store)
		if (this.diesAfterCommit) syncState.saveDeliveryAnchor = async () => {}
		const engine = new SyncEngine({
			transport: client as unknown as SyncTransport,
			store: new MergeAwareSyncStore(this.store, this.emitter),
			queueStorage: new StoreQueueStorage(this.adapter),
			syncState,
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
				: `${row.id} ${String(row.documentId ?? '-')} ${String(row.body ?? row.name)}`,
		)
		.sort()

async function runHistory(seed: number, client: ClientPackages): Promise<World> {
	const next = random(seed)
	const int = (n: number): number => Math.floor(next() * n)
	const pick = <T>(list: readonly T[]): T | undefined => list[int(list.length)]
	const related = seed % 2 === 0
	const file = seed % 3 === 0 && STORE !== 'postgres' ? new FileStore() : null
	const world = new World(
		client,
		file ? file.open() : await openStore(),
		{ deliveryBatchBytes: 700 + int(6_000), batchSize: 2 + int(40) },
		related,
		file,
	)
	const log: string[] = []
	const users = ['bob', 'cat']
	const own: { device: Device; collection: string; id: string }[] = []
	try {
		await world.store.setSchema(world.schema)
		let made = 0
		/** Between taking the copy and putting it back: what is written now, the server forgets. */
		let copied = false
		const lost = new Set<string>()
		const text = (): string => `${++made}-${'x'.repeat(int(300))}`
		const apply = async (
			type: 'insert' | 'update' | 'delete',
			collection: string,
			recordId: string,
			data?: Record<string, unknown>,
		): Promise<void> => {
			if (copied) lost.add(`${collection}/${recordId}`)
			await world.server
				.getKoraContext()
				.apply({ type, collection, recordId, ...(data ? { data } : {}) })
		}
		const documents = ['d1', 'd2', 'd3', 'd4']
		/** Ids in no order, so that a record may come before or after the one it names. */
		const newId = (kind: string): string => `${kind}${int(1_000_000)}-${++made}`
		/** A kind, perhaps part of another new one. */
		const newKind = async (): Promise<string> => {
			const partOf = next() < 0.4 ? { partOf: await newKind() } : {}
			const id = newId('k')
			await apply('insert', 'kinds', id, { name: text(), ...partOf })
			return id
		}
		const newLabel = async (): Promise<string> => {
			const kind = next() < 0.4 ? { kindId: await newKind() } : {}
			const id = newId('l')
			await apply('insert', 'labels', id, { name: text(), ...kind })
			return id
		}
		const newComment = async (documentId: string): Promise<void> => {
			const names: Record<string, string> = {}
			if (related && next() < 0.5) {
				const other = pick(
					(await world.rows('comments')).filter((row) => row.documentId === documentId),
				)
				if (other) names.replyTo = other.id
			}
			if (related && next() < 0.4) names.labelId = await newLabel()
			if (related && next() < 0.2) names.kindId = await newKind()
			await apply('insert', 'comments', newId('c'), { documentId, body: text(), ...names })
		}
		/** Whether taking `id` out of its document leaves no record naming one that is not there. */
		const free = async (id: string): Promise<boolean> =>
			(await world.rows('comments')).every(
				(row) => row.replyTo !== id && (row.id !== id || !row.replyTo),
			)
		const group = (id: string): ['documents', string] => ['documents', id]
		for (const id of documents) {
			await apply('insert', 'documents', id, { title: text(), ownerId: 'ann' })
			for (let i = int(14); i > 0; i--) {
				await newComment(id)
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
				await newComment(document)
			} else if (dice < 0.86) {
				const collection = pick(['comments', 'comments', 'drafts']) ?? 'comments'
				const row = pick(await world.rows(collection))
				if (!row) return
				if (dice < 0.72) {
					const names: Record<string, string> = {}
					if (related && collection === 'comments' && next() < 0.5) {
						names.labelId = await newLabel()
						// A comment that answers nothing, so that no two ever answer each other.
						const other = pick(
							(await world.rows('comments')).filter(
								(r) => r.documentId === row.documentId && r.id !== row.id && !r.replyTo,
							),
						)
						if (other && (await free(row.id))) names.replyTo = other.id
					}
					log.push(`edit ${row.id} ${Object.values(names).join(' ')}`)
					await apply('update', collection, row.id, { body: text(), ...names })
				} else if (!(await free(row.id))) {
					return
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
				if (exists && related) {
					// Nothing may name a document that is gone: a new device could not store it.
					for (;;) {
						const inside = (await world.rows('comments')).filter((r) => r.documentId === document)
						if (inside.length === 0) break
						for (const row of inside) {
							if (inside.every((r) => r.replyTo !== row.id))
								await apply('delete', 'comments', row.id)
						}
					}
					for (const row of await world.rows('drafts')) {
						if (row.documentId === document) await apply('delete', 'drafts', row.id)
					}
				}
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
		const copyAt = file ? 2 + int(10) : -1
		const putBackAt = file ? copyAt + 1 + int(10) : -1
		for (let i = 0; i < 24; i++) {
			if (i === copyAt) {
				log.push('a copy of the server is kept')
				await world.stopAnd('keepCopy')
				copied = true
			}
			if (i === putBackAt) {
				log.push('the server is put back from the copy')
				await world.stopAnd('putBack')
				copied = false
			}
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
					// The server forgot these writes, and a device that saw them has not.
					const forgotten = (row: string): boolean =>
						lost.has(`${collection}/${row.slice(0, row.indexOf(' '))}`)
					const missing = expected.filter((row) => !got.includes(row) && !forgotten(row))
					// A record the device made itself in a place it may write to but not read from
					// is its own data, and stays.
					const mine = own.filter((made) => made.device === device).map((made) => made.id)
					const extra = got.filter(
						(row) =>
							!expected.includes(row) &&
							!forgotten(row) &&
							!mine.some((id) => row.startsWith(`${id} `)),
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

describe('a download whose records name each other', () => {
	/** A document of bob's or of ann's with labels and comments, in pages of a few records. */
	async function world(owner: string): Promise<{
		world: World
		apply: (
			type: 'insert' | 'delete',
			name: string,
			data?: Record<string, unknown>,
		) => Promise<void>
		join: () => Promise<Device>
	}> {
		const made = new World(
			await clientPackages(),
			await openStore(),
			{ deliveryBatchBytes: 1_500, batchSize: 50 },
			true,
		)
		await made.store.setSchema(made.schema)
		const apply = async (
			type: 'insert' | 'delete',
			name: string,
			data?: Record<string, unknown>,
		): Promise<void> => {
			const [collection = '', recordId = ''] = name.split('/')
			await made.server
				.getKoraContext()
				.apply({ type, collection, recordId, ...(data ? { data } : {}) })
		}
		await apply('insert', 'documents/d1', { title: 'one', ownerId: owner })
		return {
			world: made,
			apply,
			join: async () => {
				const device = new Device(made, 'bob', `bob-${made.devices.length}`)
				await device.open()
				made.devices.push(device)
				await device.catchUp()
				return device
			},
		}
	}
	const comment = (data: Record<string, unknown> = {}): Record<string, unknown> => ({
		documentId: 'd1',
		body: 'x'.repeat(200),
		...data,
	})
	const ids = async (device: Device): Promise<string[]> =>
		(await device.rows('comments')).map((row) => row.id).sort()

	test('a chain longer than a page, stored last parent first', async () => {
		const { world: made, apply, join } = await world('bob')
		// c30 is the first of the chain and the last in the store's order.
		for (let i = 30; i > 9; i--) {
			await apply('insert', `comments/c${i}`, comment(i < 30 ? { replyTo: `c${i + 1}` } : {}))
		}
		const device = await join()
		expect(await ids(device)).toHaveLength(21)
		expect(made.pages).toBeGreaterThan(5)
		expect(made.leftOut).toEqual([])
		await made.close()
	}, 60_000)

	test('a parent without access rules goes ahead of the pages', async () => {
		const { world: made, apply, join } = await world('ann')
		for (let i = 10; i < 30; i++) {
			await apply('insert', `labels/l${i}`, { name: 'a label' })
			await apply('insert', `comments/c${i}`, comment({ labelId: `l${i}` }))
		}
		await made.server.access.grant({ userId: 'bob', group: ['documents', 'd1'], role: 'view' })
		const device = await join()
		expect(await ids(device)).toHaveLength(20)
		await made.close()
	}, 60_000)

	test('a record that names a deleted one does not hold up the rest', async () => {
		const { world: made, apply, join } = await world('ann')
		await apply('insert', 'labels/gone', { name: 'a label' })
		await apply('insert', 'comments/c10', comment({ labelId: 'gone' }))
		await apply('insert', 'comments/c11', comment({ replyTo: 'c10' }))
		for (let i = 12; i < 30; i++) await apply('insert', `comments/c${i}`, comment())
		await apply('delete', 'labels/gone')
		await made.server.access.grant({ userId: 'bob', group: ['documents', 'd1'], role: 'view' })
		const device = await join()
		// Written before bob joined, so their history is not his, and the label cannot be sent.
		expect(await ids(device)).toEqual(Array.from({ length: 18 }, (_, i) => `c${i + 12}`))
		expect(made.leftOut.flatMap((entry) => entry.details?.records)).toEqual([
			'comments/c10',
			'comments/c11',
		])
		await made.close()
	}, 60_000)

	test('it is sent to a device that may still hold what it names, and left out if not', async () => {
		const { world: made, apply, join } = await world('ann')
		await apply('insert', 'labels/old', { name: 'a label' })
		const before = await join()
		await before.disconnect()
		await apply('insert', 'labels/new', { name: 'a label' })
		await apply('insert', 'comments/c10', comment({ labelId: 'old' }))
		await apply('insert', 'comments/c11', comment({ labelId: 'new' }))
		for (let i = 12; i < 30; i++) await apply('insert', `comments/c${i}`, comment())
		await apply('delete', 'labels/old')
		await apply('delete', 'labels/new')
		await made.server.access.grant({ userId: 'bob', group: ['documents', 'd1'], role: 'view' })
		await before.catchUp()
		// The first page with such records fails as a whole on the device's side.
		const held = await ids(before)
		expect(held.filter((id) => id > 'c11')).toHaveLength(18)
		expect(held).not.toContain('c11')
		expect(made.leftOut).not.toEqual([])
		await made.close()
	}, 60_000)

	/** Bob's comments in ann's document, each naming parents of another sort. */
	const parents = {
		'without access rules': { labelId: 'l1' },
		'whose rules admit everyone': { kindId: 'k1' },
		'in a chain through both': { labelId: 'l3' },
	}
	async function writeFamily(server: KoraSyncServer): Promise<void> {
		const insert = (collection: string, recordId: string, data: Record<string, unknown>) =>
			server.getKoraContext().apply({ type: 'insert', collection, recordId, data })
		// So many that the parents do not come with the batch the record is in.
		for (let i = 0; i < 20; i++) await insert('kinds', `other${i}`, { name: 'other' })
		await insert('labels', 'l1', { name: 'plain' })
		await insert('kinds', 'k1', { name: 'plain' })
		await insert('kinds', 'k2', { name: 'top' })
		await insert('kinds', 'k3', { name: 'middle', partOf: 'k2' })
		await insert('labels', 'l3', { name: 'end', kindId: 'k3' })
	}
	async function expectFamily(device: Device, child: string): Promise<void> {
		expect(await ids(device)).toEqual([child])
		expect((await device.rows('labels')).map((row) => row.id).sort()).toEqual(['l1', 'l3'])
		const kinds = (await device.rows('kinds')).map((row) => row.id)
		expect(kinds.filter((id) => id.startsWith('k')).sort()).toEqual(['k1', 'k2', 'k3'])
		expect(kinds.filter((id) => id.startsWith('other'))).toHaveLength(20)
	}

	for (const [what, names] of Object.entries(parents)) {
		// The join lies early in the log, the record and the parents it names late. A device that
		// reads the log again from the start gets the record at the join, as it is now.
		test(`a server put back from a copy: a parent ${what}`, async () => {
			const file = new FileStore()
			const made = new World(
				await clientPackages(),
				file.open(),
				{ deliveryBatchBytes: 1024 * 1024, batchSize: 5 },
				true,
				file,
			)
			await made.store.setSchema(made.schema)
			const insert = (collection: string, recordId: string, data: Record<string, unknown>) =>
				made.server.getKoraContext().apply({ type: 'insert', collection, recordId, data })
			// The join is not the first thing in the log: the device stops at a place above 0.
			for (let i = 0; i < 12; i++) await insert('kinds', `early${i}`, { name: 'early' })
			await insert('documents', 'd1', { title: 'one', ownerId: 'ann' })
			await made.server.access.grant({ userId: 'bob', group: ['documents', 'd1'], role: 'view' })
			const device = new Device(made, 'bob', 'bob')
			await device.open()
			made.devices.push(device)
			await device.catchUp()
			await made.stopAnd('keepCopy')
			// The device gets past the copy, so that it has to start over after it is put back.
			await insert('documents', 'd2', { title: 'forgotten', ownerId: 'ann' })
			await device.catchUp()
			await made.stopAnd('putBack')

			await writeFamily(made.server)
			await insert('comments', 'child', comment(names))
			await device.catchUp()
			await expectFamily(device, 'child')
			await made.close()
		}, 60_000)

		test(`a join in the middle of the stream: a parent ${what}`, async () => {
			const made = new World(
				await clientPackages(),
				await openStore(),
				// Long enough between two looks for all of it to be there at the next one.
				{ deliveryBatchBytes: 1024 * 1024, batchSize: 1, deliveryPollIntervalMs: 1_000 },
				true,
			)
			await made.store.setSchema(made.schema)
			const other = made.another()
			const insert = (collection: string, recordId: string, data: Record<string, unknown>) =>
				other.getKoraContext().apply({ type: 'insert', collection, recordId, data })
			await insert('documents', 'd1', { title: 'one', ownerId: 'ann' })
			const device = new Device(made, 'bob', 'bob')
			await device.open()
			made.devices.push(device)
			await device.catchUp()
			await other.access.grant({ userId: 'bob', group: ['documents', 'd1'], role: 'view' })
			await writeFamily(other)
			await insert('comments', 'child', comment(names))
			for (const end = Date.now() + 10_000; Date.now() < end; ) {
				if ((await device.rows('labels')).length === 2 && (await ids(device)).length === 1) break
				await new Promise((resolve) => setTimeout(resolve, 20))
			}
			await expectFamily(device, 'child')
			await other.stop()
			await made.close()
		}, 60_000)
	}

	for (const cut of [false, true]) {
		// It was bob's only group, and nothing in the log that was put back says he was ever in it.
		test(`a server put back from before the only join${cut ? ', and a device cut off at once' : ''}`, async () => {
			const file = new FileStore()
			const made = new World(
				await clientPackages(),
				file.open(),
				{ deliveryBatchBytes: 1024 * 1024, batchSize: 5 },
				true,
				file,
			)
			await made.store.setSchema(made.schema)
			const insert = (collection: string, recordId: string, data: Record<string, unknown>) =>
				made.server.getKoraContext().apply({ type: 'insert', collection, recordId, data })
			await insert('documents', 'd1', { title: 'one', ownerId: 'ann' })
			await insert('comments', 'c1', comment())
			const device = new Device(made, 'bob', 'bob')
			await device.open()
			made.devices.push(device)
			await device.catchUp()
			await made.stopAnd('keepCopy')
			await made.server.access.grant({ userId: 'bob', group: ['documents', 'd1'], role: 'view' })
			await device.catchUp()
			expect(await ids(device)).toEqual(['c1'])

			await made.stopAnd('putBack')
			// Written on past the place the device was at, so that only its anchor tells.
			for (let i = 0; i < 20; i++) await insert('kinds', `k${i}`, { name: 'later' })
			if (cut) {
				await device.connect(0)
				await until(() => !device.connected(), 'the line to be cut')
			}
			await device.catchUp()
			expect(await ids(device)).toEqual([])
			expect(await device.rows('documents')).toEqual([])
			await made.close()
		}, 60_000)
	}

	// Released clients save the proof of which log they follow after the batch, not with it.
	test.skipIf(CLIENT_FROM !== undefined)(
		'a server put back from before a removal, and an app that died right after storing it',
		async () => {
			const file = new FileStore()
			const made = new World(
				await clientPackages(),
				file.open(),
				{ deliveryBatchBytes: 1024 * 1024, batchSize: 50 },
				true,
				file,
			)
			await made.store.setSchema(made.schema)
			const insert = (collection: string, recordId: string, data: Record<string, unknown>) =>
				made.server.getKoraContext().apply({ type: 'insert', collection, recordId, data })
			const membership = { userId: 'bob', group: ['documents', 'd1'] as ['documents', string] }
			await insert('documents', 'd1', { title: 'one', ownerId: 'ann' })
			await insert('comments', 'c1', comment())
			await made.server.access.grant({ ...membership, role: 'view' })
			const device = new Device(made, 'bob', 'bob')
			await device.open()
			made.devices.push(device)
			await device.catchUp()
			expect(await ids(device)).toEqual(['c1'])
			await made.stopAnd('keepCopy')
			await made.server.access.revoke(membership)
			device.diesAfterCommit = true
			await device.catchUp()
			expect(await ids(device)).toEqual([])
			await made.stopAnd('putBack')
			device.diesAfterCommit = false

			// The removal never happened there, and the log goes on past the device's place.
			for (let i = 0; i < 20; i++) await insert('kinds', `k${i}`, { name: 'later' })
			await device.catchUp()
			expect(await ids(device)).toEqual(['c1'])
			await made.close()
		},
		60_000,
	)
})

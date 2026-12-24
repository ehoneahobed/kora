/**
 * A rolling deploy that changes a merge rule: for a while an instance on the old rules and one
 * on the new rules share the database. Live-view summaries decide whether a delete reaches a
 * device whose scope the record left or entered, so one built with the old rules must never
 * count for the new instance: the device would keep a deleted record for good.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineSchema, t } from '@korajs/core'
import type { Operation, SchemaDefinition } from '@korajs/core'
import type { OperationBatchMessage, SyncMessage } from '@korajs/sync'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { drizzle as drizzlePg } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, describe, expect, test, vi } from 'vitest'
import { PostgresServerStore } from '../store/postgres-server-store'
import type { ServerStore } from '../store/server-store'
import { SqliteServerStore } from '../store/sqlite-server-store'
import { createServerTransportPair } from '../transport/memory-server-transport'
import { ClientSession } from './client-session'

const PG_URL = process.env.KORA_PG_TEST_URL

/** `level` is last-writer-wins on the old instance and keeps the highest on the new one. */
const rules = (highest: boolean): SchemaDefinition =>
	defineSchema({
		version: 1,
		collections: {
			lessons: {
				fields: {
					title: t.string(),
					level: highest ? t.number().merge('max') : t.number(),
				},
			},
		},
	})

let sequence = 0
function op(
	id: string,
	type: Operation['type'],
	wallTime: number,
	data: Record<string, unknown> | null,
): Operation {
	sequence += 1
	return {
		id,
		nodeId: 'node-a',
		type,
		collection: 'lessons',
		recordId: 'r',
		data,
		previousData: null,
		timestamp: { wallTime, logical: 0, nodeId: 'node-a' },
		sequenceNumber: sequence,
		causalDeps: [],
		schemaVersion: 1,
	}
}

type Store = SqliteServerStore | PostgresServerStore
interface Shared {
	/** An instance of its own on the shared database. */
	instance: () => Store
	done: () => Promise<void>
}

const tmp = mkdtempSync(join(tmpdir(), 'kora-lv-plan-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))
let made = 0
const kinds: Array<[string, () => Promise<Shared>]> = [
	[
		'sqlite',
		async () => {
			made += 1
			const file = join(tmp, `db-${made}.sqlite`)
			return {
				instance: () => new SqliteServerStore(drizzle(new Database(file)), 's'),
				done: async () => {},
			}
		},
	],
]
if (PG_URL) {
	kinds.push([
		'postgres',
		async () => {
			made += 1
			const name = `kora_lv_plan_${process.pid}_${made}`
			const admin = postgres(PG_URL, { max: 1, onnotice: () => {} })
			await admin.unsafe(`CREATE SCHEMA ${name}`)
			const clients: Array<ReturnType<typeof postgres>> = []
			return {
				instance: () => {
					const client = postgres(PG_URL, {
						max: 4,
						connection: { search_path: name },
						onnotice: () => {},
					})
					clients.push(client)
					return new PostgresServerStore(drizzlePg(client), 's')
				},
				done: async () => {
					for (const client of clients) await client.end()
					await admin.unsafe(`DROP SCHEMA IF EXISTS ${name} CASCADE`)
					await admin.end()
				},
			}
		},
	])
}

const summary = async (store: ServerStore) =>
	(await store.getRecordLiveViews?.('lessons', ['r']))?.get('r')
const levels = async (store: ServerStore) =>
	(await summary(store))?.views.versions.map((version) => version.values.level)

/** What a device that may read level 5 only receives after `from`. */
async function received(store: ServerStore, from: number): Promise<string[]> {
	const { client, server } = createServerTransportPair()
	const messages: SyncMessage[] = []
	client.onMessage((message) => messages.push(message))
	const scopes = { lessons: { level: 5 } }
	const session = new ClientSession({
		sessionId: `s-${Math.random()}`,
		transport: server,
		store,
		auth: { authenticate: async () => ({ userId: 'u', scopes }) },
	})
	session.start()
	client.send({
		type: 'handshake',
		protocolVersion: 2,
		messageId: 'hs',
		nodeId: 'device',
		versionVector: {},
		schemaVersion: 1,
		authToken: 'token',
		lastDeliverySequence: from,
	} as never)
	const batches = () =>
		messages.filter((m): m is OperationBatchMessage => m.type === 'operation-batch')
	await vi.waitFor(() => expect(batches().some((batch) => batch.isFinal)).toBe(true), {
		timeout: 5_000,
	})
	return batches().flatMap((batch) => batch.operations.map((o) => o.type))
}

/** Hold an instance's own background rebuilds back until `resume`, so the other one goes first. */
function holdBackfill(store: Store): { resume: () => void } {
	const internals = store as unknown as { kickLiveViewBackfill: () => void }
	const kick = internals.kickLiveViewBackfill
	internals.kickLiveViewBackfill = () => {}
	return {
		resume: () => {
			internals.kickLiveViewBackfill = kick
			kick.call(store)
		},
	}
}

describe.each(kinds)(
	'live views while two instances fold by different rules (%s)',
	(_name, make) => {
		/**
		 * The record's level is 5 (the highest) by the new rules and 3 (the latest) by the old ones.
		 * The old instance has built its summary; the new one starts, and builds nothing yet.
		 */
		const start = async () => {
			const shared = await make()
			const old = shared.instance()
			await old.setSchema(rules(false))
			await old.registerLiveViewFields?.('lessons', ['level'])
			await old.applyRemoteOperation(op(`ins-${made}`, 'insert', 3000, { title: 'r', level: 3 }))
			await old.applyRemoteOperation(op(`upd-${made}`, 'update', 1000, { level: 5 }))
			await old.whenLiveViewsIdle()
			expect((await summary(old))?.current).toBe(true)
			const current = shared.instance()
			const held = holdBackfill(current)
			await current.setSchema(rules(true))
			const close = async () => {
				await old.close()
				await current.close()
				await shared.done()
			}
			return { old, current, resume: held.resume, close }
		}

		test("the old instance's rebuild does not count for the new one, and the device gets the delete", async () => {
			const { old, current, resume, close } = await start()
			old.requestLiveViewRebuild('lessons', 'r')
			await old.whenLiveViewsIdle()
			expect((await summary(current))?.current ?? false).toBe(false)
			// The old instance's pass over the collection did not mark the new one's as done.
			resume()
			await current.whenLiveViewsIdle()
			expect((await summary(current))?.current).toBe(true)
			expect(await levels(current)).toContainEqual(5)
			const seen = await current.getMaxDeliverySequence()
			await current.applyRemoteOperation(op(`del-${made}`, 'delete', 4000, null))
			expect(await received(current, seen)).toContain('delete')
			await close()
		})

		test('a write the old instance folds is not judged by its summary on the new one', async () => {
			const { old, current, resume, close } = await start()
			resume()
			await current.whenLiveViewsIdle()
			await old.applyRemoteOperation(op(`title-${made}`, 'update', 3500, { title: 'renamed' }))
			old.requestLiveViewRebuild('lessons', 'r')
			await old.whenLiveViewsIdle()
			expect((await summary(current))?.current).toBe(false)
			// What the sync server does on every delivery poll, and a session on an unknown summary.
			expect(await current.refoldOutdatedRecords()).toBe(1)
			current.requestLiveViewRebuild('lessons', 'r')
			await current.whenLiveViewsIdle()
			expect((await summary(current))?.current).toBe(true)
			expect(await levels(current)).toContainEqual(5)
			// The new instance's rules are the recorded ones: the old one may go by its summary.
			expect((await summary(old))?.current).toBe(true)
			await close()
		})
	},
)

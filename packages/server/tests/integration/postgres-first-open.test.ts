/**
 * The first open of a new Postgres store, by two instances at once (a deploy where the old and
 * the new version overlap), each with the smallest pool the store supports: two connections.
 *
 * `CREATE INDEX CONCURRENTLY` waits for every transaction that was running when it started. The
 * store ran it on its own pool while it set the schema up, and setup keeps a transaction open (it
 * holds the setup lock) while it works on the pool's other connection. With two connections the
 * index build could wait for the setup transaction while setup waited for the connection the
 * build was using: neither ever finished, and Postgres saw no deadlock to break.
 *
 * Each case uses a database of its own, so it is really empty. Requires KORA_PG_TEST_URL.
 */
import { defineSchema, t } from '@korajs/core'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import { PostgresServerStore } from '../../src/store/postgres-server-store'

const PG_URL = process.env.KORA_PG_TEST_URL

const schema = defineSchema({
	version: 1,
	collections: {
		notes: { fields: { title: t.string() }, indexes: ['title'] },
		tasks: { fields: { name: t.string(), done: t.boolean().default(false) } },
	},
})

const HUNG = Symbol('hung')

function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T | typeof HUNG> {
	let timer: ReturnType<typeof setTimeout> | undefined
	const deadline = new Promise<typeof HUNG>((resolve) => {
		timer = setTimeout(() => resolve(HUNG), ms)
	})
	return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

describe.skipIf(!PG_URL)('first open of a Postgres store with a pool of two', () => {
	const prefix = `kora_first_open_${process.pid}_${Math.random().toString(36).slice(2, 8)}`
	const databases: string[] = []
	const clients: postgres.Sql[] = []
	let admin: postgres.Sql

	beforeAll(() => {
		admin = postgres(PG_URL as string, { max: 1, onnotice: () => {} })
	})

	afterAll(async () => {
		await Promise.all(clients.map((client) => client.end({ timeout: 1 })))
		for (const name of databases) await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
		await admin.end()
	})

	async function newDatabase(): Promise<string> {
		const name = `${prefix}_${databases.length}`
		await admin.unsafe(`CREATE DATABASE ${name}`)
		databases.push(name)
		const url = new URL(PG_URL as string)
		url.pathname = `/${name}`
		return url.toString()
	}

	function connect(url: string, max = 2): postgres.Sql {
		const client = postgres(url, { max, onnotice: () => {} })
		clients.push(client)
		return client
	}

	const indexes = (client: postgres.Sql) =>
		client`SELECT c.relname AS name FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
			WHERE i.indisvalid AND c.relname IN ('idx_collection_delivery', 'idx_node_delivery')
			ORDER BY 1`

	test('a new database gets its delivery indexes with its tables, not from a concurrent build', async () => {
		const client = connect(await newDatabase())
		const store = new PostgresServerStore(drizzle(client))
		await store.whenReady()
		expect((await indexes(client)).map((row) => row.name)).toEqual([
			'idx_collection_delivery',
			'idx_node_delivery',
		])
		await store.close()
	})

	test('setting the schema never waits for an index build on the same pool', async () => {
		const url = await newDatabase()
		const first = new PostgresServerStore(drizzle(connect(url)))
		await first.setSchema(schema)
		await first.close()
		// A database from before these indexes existed: they are built concurrently.
		const other = connect(url, 1)
		await other`DROP INDEX idx_collection_delivery`
		await other`DROP INDEX idx_node_delivery`
		// A transaction with an old snapshot: a concurrent build waits until it ends.
		await other`BEGIN ISOLATION LEVEL REPEATABLE READ`
		await other`SELECT count(*) FROM operations`

		const client = connect(url)
		const store = new PostgresServerStore(drizzle(client))
		await store.whenReady()
		const opened = await withDeadline(
			store.setSchema(schema).then(() => 'opened' as const),
			10_000,
		)
		await other`ROLLBACK`
		expect(opened).toBe('opened')
		// Once nothing holds it back, the build still happens.
		await store.whenDeliveryIndexIdle()
		expect(await indexes(client)).toHaveLength(2)
		await store.close()
	})

	test('setting the schema again does not wait for the index build of the first time', async () => {
		const url = await newDatabase()
		const first = new PostgresServerStore(drizzle(connect(url)))
		await first.setSchema(schema)
		await first.close()
		const other = connect(url, 1)
		await other`DROP INDEX idx_collection_delivery`
		await other`BEGIN ISOLATION LEVEL REPEATABLE READ`
		await other`SELECT count(*) FROM operations`

		const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
		const client = connect(url)
		const store = new PostgresServerStore(drizzle(client))
		await store.setSchema(schema)
		const observer = connect(url, 1)
		const building = () =>
			vi.waitFor(async () => {
				const rows = await observer`SELECT 1 FROM pg_stat_activity
					WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'active'
					AND wait_event_type = 'Lock' AND query ILIKE '%index concurrently%delivery%'`
				expect(rows).toHaveLength(1)
			}, 10_000)
		// Twice: the second time what is interrupted is the removal of the unfinished index.
		const outcomes: unknown[] = []
		for (let round = 0; round < 2; round++) {
			await building()
			outcomes.push(await withDeadline(store.setSchema(schema), 5_000))
		}
		// A setup that is refused leaves the build going as well.
		await building()
		const seam = store.schemaSetupHooks
		seam.afterLock = async () => {
			throw new Error('refused')
		}
		outcomes.push(
			await withDeadline(
				store.setSchema(schema).catch((error: unknown) => (error as Error).message),
				5_000,
			),
		)
		seam.afterLock = undefined
		await other`ROLLBACK`
		expect(outcomes).toEqual([undefined, undefined, 'refused'])

		// The interrupted build starts over, and finishes once nothing holds it back.
		await store.whenDeliveryIndexIdle()
		expect(await indexes(client)).toHaveLength(2)
		expect(warned).not.toHaveBeenCalled()
		warned.mockRestore()
		await store.close()
	}, 40_000)

	test('two instances opening the same new database both come up, every time', async () => {
		for (let round = 0; round < 15; round++) {
			const url = await newDatabase()
			const open = async (): Promise<PostgresServerStore> => {
				const store = new PostgresServerStore(drizzle(connect(url)))
				// As createPostgresServerStore does: the tables first, the schema after.
				if (round % 2 === 0) await store.whenReady()
				await store.setSchema(schema)
				return store
			}
			const stores = await withDeadline(Promise.all([open(), open()]), 15_000)
			expect(stores).not.toBe(HUNG)
			if (stores === HUNG) return
			expect(await stores[0]?.getOperationCount()).toBe(0)
			await Promise.all(stores.map((store) => store.close()))
			await Promise.all(clients.splice(0).map((client) => client.end({ timeout: 1 })))
		}
	})
})

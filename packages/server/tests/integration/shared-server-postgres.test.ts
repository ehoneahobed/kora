/**
 * Several runtimes in one process, each on a Postgres database of its own, when one of those
 * databases misbehaves: its connections are ended (a failover, a revoked login), it refuses new
 * ones for a while, or it stops answering in the middle of a write. The other runtime must keep
 * syncing, nothing may escape as an uncaught exception or unhandled rejection, and the broken one
 * must serve again once its database does.
 *
 * Creates and drops its own databases. Requires KORA_PG_TEST_URL.
 */
import { defineSchema, t } from '@korajs/core'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { createSilentLogger } from '../../src/logging/structured-logger'
import { type SharedServer, createSharedServer } from '../../src/server/shared-server'
import { PostgresServerStore } from '../../src/store/postgres-server-store'
import { WireClient, request } from '../fixtures/shared-server-client'
import { createTestOperations } from '../fixtures/test-helpers'

const PG_URL = process.env.KORA_PG_TEST_URL
const RED = 'red.example.com'
const BLUE = 'blue.example.com'
const schema = defineSchema({
	version: 1,
	collections: { todos: { fields: { title: t.string() } } },
})

interface Tenant {
	readonly database: string
	client: postgres.Sql
	store: PostgresServerStore
}

describe.skipIf(!PG_URL)('a shared server on Postgres', () => {
	const prefix = `kora_shared_${process.pid}_${Math.random().toString(36).slice(2, 8)}`
	const crashes: unknown[] = []
	const crash = (error: unknown): void => void crashes.push(error)
	let admin: postgres.Sql
	let made = 0
	let red: Tenant
	let blue: Tenant
	let server: SharedServer
	let port: number
	let clients: WireClient[] = []

	const open = async (database: string): Promise<Tenant> => {
		const url = new URL(PG_URL as string)
		url.pathname = `/${database}`
		// The smallest pool a store works with, as a process with many tenants uses.
		const client = postgres(url.toString(), { max: 2, onnotice: () => {}, connect_timeout: 5 })
		const store = new PostgresServerStore(drizzle(client))
		await store.setSchema(schema)
		return { database, client, store }
	}
	const runtimeOf = (tenant: Tenant) => ({
		store: tenant.store,
		syncOptions: { deliveryPollIntervalMs: 20, relayRetransmitIntervalMs: 20 },
		httpRoutes: [
			{
				path: '/api/count',
				handle: async () => ({
					status: 200,
					body: String(await tenant.store.getOperationCount()),
				}),
			},
		],
	})
	const endConnections = (database: string) =>
		admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${database}`

	beforeAll(() => {
		process.on('unhandledRejection', crash)
		process.on('uncaughtException', crash)
		admin = postgres(PG_URL as string, { max: 2, onnotice: () => {} })
	})

	beforeEach(async () => {
		crashes.length = 0
		const names = [`${prefix}_${made++}`, `${prefix}_${made++}`] as const
		for (const name of names) await admin.unsafe(`CREATE DATABASE ${name}`)
		;[red, blue] = await Promise.all([open(names[0]), open(names[1])])
		const entry = (id: string, tenant: Tenant) => ({
			id,
			hosts: [`${id}.example.com`],
			staticDir: '/nonexistent',
			unavailable: { status: 503, code: 'PAUSED', retryAfterSeconds: 1 } as const,
			runtime: runtimeOf(tenant),
		})
		server = createSharedServer({
			port: 0,
			operationalAuth: { mode: 'disabled' },
			platform: { hosts: [], readinessPath: '/ready', ready: () => true },
			hosts: [entry('red', red), entry('blue', blue)],
			logger: createSilentLogger(),
		})
		port = Number(new URL(await server.start()).port)
	})

	afterEach(async () => {
		for (const client of clients) client.close()
		clients = []
		await server.stop({ timeoutMs: 1_000 })
		for (const tenant of [red, blue]) {
			await tenant.store.close().catch(() => undefined)
			await tenant.client.end({ timeout: 1 })
			await admin.unsafe(`DROP DATABASE ${tenant.database} WITH (FORCE)`)
		}
	})

	afterAll(async () => {
		process.off('unhandledRejection', crash)
		process.off('uncaughtException', crash)
		await admin.end()
	})

	const connect = async (host: string, node: string): Promise<WireClient> => {
		const client = await WireClient.connect(port, host, node)
		clients.push(client)
		return client
	}

	/** As a device does: reconnect and send again until the write is acknowledged. */
	async function sync(host: string, node: string, count: number): Promise<void> {
		const operations = createTestOperations(count, node)
		await vi.waitFor(
			async () => {
				const client = await connect(host, node)
				client.upload('all', operations)
				expect(await client.acknowledged('all')).not.toBeNull()
			},
			{ timeout: 20_000, interval: 50 },
		)
	}

	test('its connections ended again and again: the other never notices, and it recovers', async () => {
		await Promise.all([sync(RED, 'red-1', 1), sync(BLUE, 'blue-1', 1)])
		const steady = await connect(BLUE, 'blue-steady')
		for (let round = 1; round <= 10; round++) {
			const all = createTestOperations(round, 'blue-steady')
			const victim = await connect(RED, 'red-victim')
			victim.upload(`r${round}`, createTestOperations(round, 'red-victim').slice(-1))
			await endConnections(red.database)
			steady.upload(`b${round}`, all.slice(-1))
			expect(await steady.acknowledged(`b${round}`)).not.toBeNull()
			expect((await request(port, BLUE, '/api/count')).status).toBe(200)
		}
		await sync(RED, 'red-2', 3)
		expect(await blue.store.getOperationCount()).toBe(11)
		expect((await request(port, RED, '/api/count')).status).toBe(200)
		expect(crashes).toEqual([])
	})

	test('a database that takes no connections for a while fails its own requests only', async () => {
		await admin.unsafe(`ALTER DATABASE ${red.database} ALLOW_CONNECTIONS false`)
		await endConnections(red.database)
		const [down, up] = await Promise.all([
			request(port, RED, '/api/count'),
			request(port, BLUE, '/api/count'),
		])
		expect([down.status, up.status]).toEqual([500, 200])
		await sync(BLUE, 'blue-1', 2)
		const refused = await connect(RED, 'red-1')
		refused.upload('x', createTestOperations(1, 'red-1'))
		expect(await refused.acknowledged('x')).toBeNull()

		await admin.unsafe(`ALTER DATABASE ${red.database} ALLOW_CONNECTIONS true`)
		await sync(RED, 'red-1', 2)
		expect(await red.store.getOperationCount()).toBe(2)
		expect(crashes).toEqual([])
	})

	test('closing one whose database hangs is bounded, and it opens again on a new store', async () => {
		await sync(RED, 'red-1', 1)
		// Another session holds the log: every write waits, and never fails.
		const url = new URL(PG_URL as string)
		url.pathname = `/${red.database}`
		const blocker = postgres(url.toString(), { max: 1, onnotice: () => {} })
		await blocker`BEGIN`
		await blocker`LOCK TABLE operations IN ACCESS EXCLUSIVE MODE`
		const device = await connect(RED, 'red-2')
		device.upload('hangs', createTestOperations(1, 'red-2'))
		await vi.waitFor(async () => {
			const [row] = await admin<{ n: number }[]>`
				SELECT count(*)::int AS n FROM pg_stat_activity
				WHERE datname = ${red.database} AND wait_event_type = 'Lock'`
			expect(row?.n).toBeGreaterThan(0)
		})

		const handle = server.runtime('red')
		const result = await handle.drain({ timeoutMs: 100 })
		expect(result.drained).toBe(false)
		expect(result.remaining).toBeGreaterThan(0)
		await handle.close()
		expect(handle.state).toBe('unavailable')
		expect((await request(port, RED, '/api/count')).status).toBe(503)
		await sync(BLUE, 'blue-1', 1)

		// What its owner does next: end the pool, and open the tenant again on a new one.
		await red.client.end({ timeout: 0 })
		await endConnections(red.database)
		await blocker.end({ timeout: 0 }).catch(() => undefined)
		red = await open(red.database)
		await handle.open(runtimeOf(red))
		await sync(RED, 'red-2', 1)
		expect(await red.store.getOperationCount()).toBe(2)
		expect(crashes).toEqual([])
	}, 60_000)

	test('nothing of a closed runtime calls its store', async () => {
		const handle = server.runtime('red')
		await handle.close()
		const calls: PropertyKey[] = []
		const watched = new Proxy(red.store, {
			get(target, property) {
				const value: unknown = Reflect.get(target, property, target)
				if (typeof value !== 'function') return value
				return (...args: unknown[]) => {
					calls.push(property)
					return value.apply(target, args)
				}
			},
		})
		await handle.open({ ...runtimeOf(red), store: watched })
		await sync(RED, 'red-1', 1)
		await vi.waitFor(() => expect(calls).toContain('getMaxDeliverySequence'))
		await handle.drain({ timeoutMs: 5_000 })
		await handle.close()
		calls.length = 0
		// The other runtime polls every 20 ms as this one did, and syncs ten devices meanwhile.
		for (let count = 1; count <= 10; count++) await sync(BLUE, `blue-${count}`, 1)
		expect(calls).toEqual([])
		expect(crashes).toEqual([])
	})
})

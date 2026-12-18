/**
 * The server ends connections in the middle of transactions (`pg_terminate_backend`: a fence,
 * a password change retiring old logins, a managed database's maintenance or failover). The
 * store's writes on those connections must fail, never hang, and nothing may escape as an
 * uncaught exception or an unhandled rejection: either one takes the whole server process down.
 *
 * postgres.js 3.4.x failed both ways: `TypeError: Cannot read properties of null (reading
 * 'write')` thrown from `nextWrite` outside every handler, and every transaction waiting on
 * the ended client pending forever. 4.x rejects them. This test fails on 3.4.x.
 *
 * Requires a running Postgres (KORA_PG_TEST_URL); skipped otherwise.
 */
import { randomUUID } from 'node:crypto'
import { defineSchema, t } from '@korajs/core'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, describe, expect, test } from 'vitest'
import { PostgresServerStore } from '../../src/store/postgres-server-store'
import { dropTrackedPgSchemas, uniquePgSchemaName } from '../fixtures/pg-test-schemas'
import { makeOp } from '../repro/rt-fixture'

const PG_URL = process.env.KORA_PG_TEST_URL

const schema = defineSchema({
	version: 1,
	collections: { notes: { fields: { title: t.string() } } },
})

const WORKERS = 6
const KILL_ROUNDS = 20
const KILL_INTERVAL_MS = 250
/** How long one store call may take before it counts as hung. */
const CALL_DEADLINE_MS = 15_000
/**
 * How long the workers have to finish once the kills stop: a call started just before the last
 * kill may take its whole deadline, so the drain allows that and some slack.
 */
const DRAIN_DEADLINE_MS = CALL_DEADLINE_MS + 5_000

const HUNG = Symbol('hung')

function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T | typeof HUNG> {
	let timer: ReturnType<typeof setTimeout> | undefined
	const deadline = new Promise<typeof HUNG>((resolve) => {
		timer = setTimeout(() => resolve(HUNG), ms)
	})
	return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe.skipIf(!PG_URL)('postgres: connections ended mid-transaction (KORA_PG_TEST_URL)', () => {
	afterAll(async () => {
		await dropTrackedPgSchemas()
	})

	test('store writes and reads fail or succeed, never hang or crash the process', async () => {
		const pgSchema = uniquePgSchemaName('kora_test_terminate')
		const applicationName = `kora-terminate-${randomUUID()}`
		const admin = postgres(PG_URL as string, { max: 1, onnotice: () => {} })
		await admin.unsafe(`CREATE SCHEMA IF NOT EXISTS ${pgSchema}`)
		const client = postgres(PG_URL as string, {
			max: 2,
			onnotice: () => {},
			connection: { search_path: pgSchema, application_name: applicationName },
		})
		const store = new PostgresServerStore(drizzle(client), 'server-terminate')

		const escaped: string[] = []
		const onUncaught = (error: unknown): void => {
			escaped.push(`uncaughtException: ${String(error)}`)
		}
		const onUnhandled = (reason: unknown): void => {
			escaped.push(`unhandledRejection: ${String(reason)}`)
		}
		process.on('uncaughtException', onUncaught)
		process.on('unhandledRejection', onUnhandled)

		let stop = false
		let succeeded = 0
		let failed = 0
		let hung = 0
		const worker = async (index: number): Promise<void> => {
			for (let round = 0; !stop; round++) {
				// A fresh node per write: a write the kill interrupted is never retried, so no
				// node is left with a sequence gap the store would refuse to step over.
				const nodeId = `node-${index}-${round}`
				const op = makeOp(nodeId, 1, { data: { title: `note ${index}.${round}` } })
				const call =
					round % 3 === 2
						? store.queryCollection('notes').then(() => undefined)
						: store.applyRemoteOperation(op).then(() => undefined)
				try {
					if ((await withDeadline(call, CALL_DEADLINE_MS)) === HUNG) {
						hung++
						return
					}
					succeeded++
				} catch {
					failed++
				}
			}
		}

		try {
			await store.setSchema(schema)
			const workers = Array.from({ length: WORKERS }, (_, index) => worker(index))
			for (let round = 0; round < KILL_ROUNDS; round++) {
				await sleep(KILL_INTERVAL_MS)
				await admin`
					SELECT pg_terminate_backend(pid) FROM pg_stat_activity
					WHERE application_name = ${applicationName} AND pid <> pg_backend_pid()`
			}
			stop = true
			const drained = await withDeadline(Promise.all(workers), DRAIN_DEADLINE_MS)

			expect(escaped).toEqual([])
			expect(drained).not.toBe(HUNG)
			expect(hung).toBe(0)
			// The storm really hit transactions in flight, and writes got through between kills.
			expect(failed).toBeGreaterThan(0)
			expect(succeeded).toBeGreaterThan(0)

			// Once the kills stop, the pool reconnects and the store serves writes again.
			const after = makeOp('node-after', 1, { data: { title: 'after the storm' } })
			const applied = await withDeadline(store.applyRemoteOperation(after), CALL_DEADLINE_MS)
			expect(applied).not.toBe(HUNG)
			expect(escaped).toEqual([])
		} finally {
			stop = true
			process.off('uncaughtException', onUncaught)
			process.off('unhandledRejection', onUnhandled)
			await withDeadline(store.close(), 5_000).catch(() => undefined)
			await withDeadline(client.end({ timeout: 0 }), 5_000).catch(() => undefined)
			await admin.end({ timeout: 0 })
		}
	}, 120_000)
})

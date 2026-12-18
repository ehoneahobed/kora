/**
 * The server ends connections in the middle of transactions (`pg_terminate_backend`: a fence,
 * a password change retiring old logins, a managed database's maintenance or failover). The
 * user store's calls on those connections must fail, never hang, and nothing may escape as an
 * uncaught exception or an unhandled rejection: either one takes the whole process down.
 *
 * postgres.js 3.4.x failed both ways: `TypeError: Cannot read properties of null (reading
 * 'write')` thrown from `nextWrite` outside every handler, and every transaction waiting on
 * the ended client pending forever. 4.x rejects them. This test fails on 3.4.x.
 *
 * Requires a running Postgres (KORA_PG_TEST_URL); skipped otherwise.
 */
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { describe, expect, test, vi } from 'vitest'
import { PostgresUserStore } from '../../src/provider/built-in/postgres-user-store'

const PG_URL = process.env.KORA_PG_TEST_URL

const WORKERS = 6
const KILL_ROUNDS = 10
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

/**
 * A setup step on the pool, under the call deadline. A connection the last round ended can still
 * reject one call (`CONNECTION_CLOSED`) before the pool replaces it, so a rejection is retried.
 */
async function setup<T>(make: () => Promise<T>): Promise<T | typeof HUNG> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await withDeadline(make(), CALL_DEADLINE_MS)
		} catch (error) {
			if (attempt >= 3) throw error
		}
	}
}

/**
 * One kill, at a point that is certainly inside a transaction, with no sleeps: `locker` row-locks
 * a victim record (`lockRow`), the `victim` call then blocks inside its transaction on that row,
 * and once Postgres shows a connection of the pool blocked by the locker inside an explicit
 * transaction (one that began before the statement now waiting), every connection of the pool is
 * terminated and the lock released. The other workers keep running meanwhile. The lock is
 * released before the victim is awaited, so a victim that is not stuck on it is never held up.
 *
 * @returns How many terminated connections were inside a transaction (at least one), and how the
 *   victim call ended
 */
async function killMidTransaction(
	locker: postgres.Sql,
	admin: postgres.Sql,
	lockRow: string,
	victim: () => Promise<unknown>,
	applicationName: string,
): Promise<{ midTransaction: number; victim: 'settled' | typeof HUNG }> {
	let locked: () => void = () => {}
	let release: () => void = () => {}
	const isLocked = new Promise<void>((resolve) => {
		locked = resolve
	})
	const held = new Promise<void>((resolve) => {
		release = resolve
	})
	let lockerPid = 0
	const holding = locker.begin(async (tx) => {
		const [self] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
		lockerPid = self?.pid ?? 0
		await tx.unsafe(lockRow)
		locked()
		await held
	})
	let victimCall: Promise<unknown> = Promise.resolve()
	try {
		await Promise.race([isLocked, holding])
		victimCall = victim()
		await vi.waitFor(
			async () => {
				const [row] = await admin<{ n: number }[]>`
					SELECT count(*)::int AS n FROM pg_stat_activity
					WHERE application_name = ${applicationName} AND xact_start < query_start
						AND ${lockerPid}::int = ANY(pg_blocking_pids(pid))`
				expect(row?.n ?? 0).toBeGreaterThan(0)
			},
			{ timeout: 15_000, interval: 10 },
		)
		const [killed] = await admin<{ mid: number }[]>`
			SELECT count(*) FILTER (WHERE mid AND ended)::int AS mid
			FROM (
				SELECT xact_start < query_start AS mid, pg_terminate_backend(pid) AS ended
				FROM pg_stat_activity WHERE application_name = ${applicationName}
			) terminated`
		release()
		const outcome = await withDeadline(
			victimCall.then(
				() => 'settled' as const,
				() => 'settled' as const,
			),
			CALL_DEADLINE_MS,
		)
		return { midTransaction: killed?.mid ?? 0, victim: outcome }
	} finally {
		release()
		await holding
		victimCall.catch(() => undefined)
	}
}

describe.skipIf(!PG_URL)('PostgresUserStore: connections ended mid-transaction', () => {
	test('calls fail or succeed, never hang or crash the process', async () => {
		const pgSchema = `kora_auth_terminate_${process.pid}_${Math.random().toString(36).slice(2, 8)}`
		const applicationName = `kora-auth-terminate-${randomUUID()}`
		const admin = postgres(PG_URL as string, { max: 1, onnotice: () => {} })
		await admin.unsafe(`CREATE SCHEMA IF NOT EXISTS ${pgSchema}`)
		// Holds the barrier lock; on the schema, outside the pool whose connections are ended.
		const locker = postgres(PG_URL as string, {
			max: 1,
			onnotice: () => {},
			connection: { search_path: pgSchema },
		})
		const sql = postgres(PG_URL as string, {
			max: 2,
			onnotice: () => {},
			connection: { search_path: pgSchema, application_name: applicationName },
		})
		const store = new PostgresUserStore(sql as never)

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
		let failed = 0
		let hung = 0
		// Each round creates a user (plain insert), reads it back, then deletes it, whose
		// last step is a transaction over the user's devices and the user.
		const worker = async (index: number): Promise<void> => {
			for (let round = 0; !stop; round++) {
				const email = `user-${index}-${round}-${randomUUID()}@example.test`
				const call = (async () => {
					const user = await store.createUser({
						email,
						passwordHash: 'hash',
						salt: 'salt',
						name: `User ${index}.${round}`,
					})
					await store.findByEmail(email)
					await store.delete(user.id)
				})()
				try {
					if ((await withDeadline(call, CALL_DEADLINE_MS)) === HUNG) {
						hung++
						return
					}
				} catch {
					failed++
				}
			}
		}

		try {
			// Tables first, so the kills land on the workload rather than on table creation.
			await store.listAll()
			const workers = Array.from({ length: WORKERS }, (_, index) => worker(index))
			let midTransactionKills = 0
			for (let round = 0; round < KILL_ROUNDS; round++) {
				// The victim's delete is a transaction (its devices, then the user): it blocks on
				// the locked user row after its first statement.
				const victim = await setup(() =>
					store.createUser({
						email: `victim-${round}-${randomUUID()}@example.test`,
						passwordHash: 'hash',
						salt: 'salt',
						name: `Victim ${round}`,
					}),
				)
				if (victim === HUNG) {
					hung++
					break
				}
				const kill = await killMidTransaction(
					locker,
					admin,
					`SELECT 1 FROM auth_users WHERE id = '${victim.id}' FOR UPDATE`,
					() => store.delete(victim.id),
					applicationName,
				)
				midTransactionKills += kill.midTransaction
				if (kill.victim === HUNG) hung++
			}
			stop = true
			const drained = await withDeadline(Promise.all(workers), DRAIN_DEADLINE_MS)

			expect(escaped).toEqual([])
			expect(drained).not.toBe(HUNG)
			expect(hung).toBe(0)
			// Every round ended a connection inside a transaction, and those calls failed.
			expect(midTransactionKills).toBeGreaterThanOrEqual(KILL_ROUNDS)
			expect(failed).toBeGreaterThan(0)

			// Once the kills stop, the pool reconnects and the store serves calls again.
			const after = await withDeadline(
				store.createUser({
					email: `after-${randomUUID()}@example.test`,
					passwordHash: 'hash',
					salt: 'salt',
					name: 'After',
				}),
				CALL_DEADLINE_MS,
			)
			expect(after).not.toBe(HUNG)
			expect(escaped).toEqual([])
		} finally {
			stop = true
			process.off('uncaughtException', onUncaught)
			process.off('unhandledRejection', onUnhandled)
			await withDeadline(sql.end({ timeout: 0 }), 5_000).catch(() => undefined)
			await admin.unsafe(`DROP SCHEMA IF EXISTS ${pgSchema} CASCADE`).catch(() => undefined)
			await locker.end({ timeout: 0 })
			await admin.end({ timeout: 0 })
		}
	}, 120_000)
})

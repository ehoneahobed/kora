import { t } from '@korajs/core'

/**
 * An outbox: records an app must deliver to a system outside Kora (a tax authority, a payment
 * provider, a mailer), delivered at least once, with the answer kept.
 *
 * Each entry is an ordinary synced record, written in the same mutation as the record it is about,
 * so the two can't exist apart, and it survives being offline, a restart or a move. A sender
 * (createOutboxSender) runs where the app decides, on its server or on a device with no server, and
 * is the only writer of an entry's delivery fields:
 *
 *   queued → sending → accepted (response kept) | rejected (reason kept)
 *      ↑________|  a failed attempt goes back to queued, to be retried with backoff
 *
 * Run exactly one sender per outbox, on the authority that owns the data (a sync server, or a
 * device with no server). The lease recorded on each claim is a guard, not a lock: it keeps a
 * restarted sender off an entry the old process may still be sending, but it is a read then a
 * write, and replicas merge it last-writer-wins, so two senders running at once can both send.
 * Delivery is therefore at least once. Exactly once needs the other system to refuse a second
 * delivery of the entry's `key`, which every attempt carries; and once an entry may have reached
 * the other system, the sender asks `status` (when given) before sending it again.
 *
 * Settling is final across replicas: `settledAt` merges by maximum, and an entry with it set is
 * never sent again whatever its `state` says after a merge.
 *
 * Kora has no knowledge of any external system: `send` and `status` are the app's.
 */

/** Where an entry is in its delivery. */
export type OutboxState = 'queued' | 'sending' | 'accepted' | 'rejected'

/** How long a claim lasts by default (ms). */
export const DEFAULT_OUTBOX_LEASE_MS = 120_000
/** Most entries tried in one run by default. */
export const DEFAULT_OUTBOX_BATCH_SIZE = 50

/**
 * The fields an outbox collection needs. Add your own payload fields beside them. Only the sender
 * writes `state`, `attempts`, `nextAttemptAt`, the lease, `responseJson`, `lastError`, `sentAt`
 * and `settledAt`; the app writes `key`, `subjectId` and its payload, once, when it makes the entry.
 */
export const outboxFields = {
	/** Stable idempotency key: the same for every attempt at this entry. */
	key: t.string(),
	/** What the entry is about (for example a sale's id), so an app can find its entry. */
	subjectId: t.string(),
	state: t.enum(['queued', 'sending', 'accepted', 'rejected']).default('queued'),
	/** Attempts made so far (merges by maximum: a count never goes back). */
	attempts: t.number().default(0).merge('max'),
	/** When the entry may next be tried (ms). */
	nextAttemptAt: t.number().default(0),
	/** Who holds the entry while sending, and until when (the holder's clock, ms). */
	leaseHolder: t.string().optional(),
	leaseUntil: t.number().optional(),
	/** The other system's answer (JSON), once accepted. */
	responseJson: t.string().optional(),
	/** Why it was rejected, or why the last attempt failed. */
	lastError: t.string().optional(),
	/** When the last attempt was sent (not when a status check ran). */
	sentAt: t.number().optional(),
	/** When it was accepted or rejected: set once, merges by maximum, and makes the entry final. */
	settledAt: t.number().optional().merge('max'),
	createdAt: t.timestamp().auto(),
}

/** Indexes an outbox collection should declare. */
export const outboxIndexes = ['key', 'subjectId', 'state', 'nextAttemptAt'] as const

/** An outbox entry as the sender sees it, with the app's payload fields. */
export interface OutboxEntry {
	id: string
	key: string
	subjectId: string
	state: OutboxState
	attempts: number
	nextAttemptAt: number
	leaseHolder?: string | null
	leaseUntil?: number | null
	settledAt?: number | null
	createdAt?: number | null
	[field: string]: unknown
}

/** The outcome of one attempt (send) or of asking about an earlier one (status). */
export type OutboxResult =
	| { outcome: 'accepted'; response?: unknown }
	| { outcome: 'rejected'; reason: string }
	| { outcome: 'retry'; error: string }

/** What the sender needs from the outbox collection. */
export interface OutboxCollection {
	/** Entries in these states (any order). */
	list(states: readonly OutboxState[]): Promise<OutboxEntry[]>
	/** One entry as stored now (null: gone). Used to confirm a claim and a lease before settling. */
	get(id: string): Promise<OutboxEntry | null>
	update(id: string, data: Record<string, unknown>): Promise<unknown>
}

/** Options for {@link createOutboxSender}. */
export interface OutboxSenderOptions {
	entries: OutboxCollection
	/** Deliver one entry, passing its `key` to the other system. Throwing counts as `retry`. */
	send: (entry: OutboxEntry, signal: AbortSignal) => Promise<OutboxResult>
	/**
	 * Ask the other system what became of an entry that may already have reached it (after a
	 * crash, a timeout or a failed attempt). null: it never arrived, so send it.
	 */
	status?: (entry: OutboxEntry, signal: AbortSignal) => Promise<OutboxResult | null>
	/**
	 * This sender's name (for example the server's node id). A random suffix is added per instance,
	 * so a restarted process never takes over its predecessor's claims before their lease runs out.
	 */
	holder: string
	/** How long a claim lasts (ms). Default {@link DEFAULT_OUTBOX_LEASE_MS}. */
	leaseMs?: number
	/**
	 * Longest one `send` or `status` call may take (ms); then its `signal` is aborted and it counts
	 * as `retry`, and the next attempt waits at least this long (a request still in flight lands
	 * first). Pass the signal to your HTTP client. Default half the lease.
	 */
	callTimeoutMs?: number
	/** Wait before attempt n+1 after n failures (ms). Default {@link defaultOutboxBackoff}. */
	backoff?: (attempts: number) => number
	/** Most entries per run. Default {@link DEFAULT_OUTBOX_BATCH_SIZE}. */
	batchSize?: number
	/**
	 * Strict order: stop a run at the first entry not yet due (in backoff, or held), so no entry is
	 * delivered before an older one. Default false: entries are tried oldest first, and one in
	 * backoff does not hold back the rest. Order is by `createdAt`, the writer's clock.
	 */
	strictOrder?: boolean
	now?: () => number
	/** Called after each attempt with its outcome, for logs and metrics. */
	onResult?: (entry: OutboxEntry, result: OutboxResult) => void
	/** Called when a run, or one entry in it, fails on the store (it is retried on the next run). */
	onRunError?: (error: unknown, entry?: OutboxEntry) => void
}

/** What one run did. */
export interface OutboxRunSummary {
	attempted: number
	accepted: number
	rejected: number
	retrying: number
	/** Entries skipped because the store failed on them, or their lease was lost mid-send. */
	failed: number
}

/** A running sender. */
export interface OutboxSender {
	/** This instance's holder name, as recorded on its claims. */
	readonly holder: string
	/** Try every entry that is due, once. Overlapping calls share one run. */
	runOnce(): Promise<OutboxRunSummary>
	/** Run every `intervalMs` until stop(). One run at a time. */
	start(intervalMs: number): void
	stop(): Promise<void>
	/** When the oldest entry not yet settled was made (null: none). Alarm on it. */
	oldestUnsentAt(): Promise<number | null>
}

/** The default wait before the next attempt: 5 s, doubling, at most 15 minutes. */
export function defaultOutboxBackoff(attempts: number): number {
	return Math.min(5_000 * 2 ** Math.max(0, attempts - 1), 15 * 60_000)
}

const errorText = (error: unknown): string =>
	error instanceof Error ? error.message : String(error)

const isSettled = (entry: OutboxEntry): boolean => (entry.settledAt ?? 0) > 0

function responseJson(response: unknown): string | null {
	if (response === undefined) return null
	try {
		return JSON.stringify(response) ?? null
	} catch {
		return JSON.stringify({ unserializable: String(response) })
	}
}

class OutboxCallTimeout extends Error {}

function withTimeout<T>(
	run: (signal: AbortSignal) => Promise<T>,
	ms: number,
	what: string,
): Promise<T> {
	const controller = new AbortController()
	let timer: ReturnType<typeof setTimeout> | undefined
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			controller.abort()
			reject(new OutboxCallTimeout(`${what} took longer than ${ms} ms`))
		}, ms)
	})
	return Promise.race([run(controller.signal), timeout]).finally(() => clearTimeout(timer))
}

/**
 * Creates the sender for one outbox: it delivers due entries with `send` and records each answer.
 *
 * @example
 * ```typescript
 * const sender = createOutboxSender({
 *   entries: outboxCollectionFrom(app.invoice_outbox),
 *   holder: 'hub-1',
 *   send: async (entry) => ({ outcome: 'accepted', response: await authority.submit(entry.key) }),
 * })
 * sender.start(10_000)
 * ```
 */
export function createOutboxSender(options: OutboxSenderOptions): OutboxSender {
	const leaseMs = options.leaseMs ?? DEFAULT_OUTBOX_LEASE_MS
	const callTimeoutMs = options.callTimeoutMs ?? Math.floor(leaseMs / 2)
	const backoff = options.backoff ?? defaultOutboxBackoff
	const batchSize = options.batchSize ?? DEFAULT_OUTBOX_BATCH_SIZE
	const now = options.now ?? Date.now
	const holder = `${options.holder}#${Math.random().toString(36).slice(2, 10)}`
	let running: Promise<OutboxRunSummary> | null = null
	let timer: ReturnType<typeof setInterval> | null = null

	function due(entry: OutboxEntry, at: number): boolean {
		if (isSettled(entry)) return false
		if (entry.state === 'queued') return entry.nextAttemptAt <= at
		// `sending`: only once its lease has run out, whoever held it (an earlier instance included).
		return (entry.leaseUntil ?? 0) <= at
	}

	async function update(id: string, data: Record<string, unknown>): Promise<void> {
		try {
			await options.entries.update(id, data)
		} catch {
			// One more try: losing an answer the other system already gave is the costly failure.
			await options.entries.update(id, data)
		}
	}

	async function settle(
		entry: OutboxEntry,
		result: OutboxResult,
		summary: OutboxRunSummary,
		call: { sentAt: number | null; timedOut: boolean },
	): Promise<void> {
		const at = now()
		const lease = {
			leaseHolder: null,
			leaseUntil: null,
			...(call.sentAt === null ? {} : { sentAt: call.sentAt }),
		}
		if (result.outcome === 'accepted') {
			await update(entry.id, {
				state: 'accepted',
				settledAt: at,
				lastError: null,
				responseJson: responseJson(result.response),
				...lease,
			})
			summary.accepted++
		} else if (result.outcome === 'rejected') {
			await update(entry.id, {
				state: 'rejected',
				settledAt: at,
				lastError: result.reason,
				...lease,
			})
			summary.rejected++
		} else {
			await update(entry.id, {
				state: 'queued',
				// After a timeout the request may still be in flight: wait until it has surely landed.
				nextAttemptAt: at + Math.max(backoff(entry.attempts), call.timedOut ? callTimeoutMs : 0),
				lastError: result.error,
				...lease,
			})
			summary.retrying++
		}
		options.onResult?.(entry, result)
	}

	async function call(
		what: string,
		run: (signal: AbortSignal) => Promise<OutboxResult | null>,
		flags: { timedOut: boolean },
	): Promise<OutboxResult | null> {
		try {
			return await withTimeout(run, callTimeoutMs, what)
		} catch (error) {
			if (error instanceof OutboxCallTimeout) flags.timedOut = true
			return { outcome: 'retry', error: `${what}: ${errorText(error)}` }
		}
	}

	async function attempt(
		listed: OutboxEntry,
		summary: OutboxRunSummary,
	): Promise<OutboxResult['outcome'] | null> {
		// Any earlier attempt, or an entry left `sending`, may have reached the other system.
		const maybeSent = listed.attempts > 0 || listed.state === 'sending'
		const attempts = listed.attempts + 1
		await options.entries.update(listed.id, {
			state: 'sending',
			attempts,
			leaseHolder: holder,
			leaseUntil: now() + leaseMs,
		})
		// Confirm the claim is ours as stored (another writer on this database may have claimed it).
		const claimed = await options.entries.get(listed.id)
		if (!claimed || claimed.leaseHolder !== holder || isSettled(claimed)) return null
		const entry: OutboxEntry = { ...claimed, attempts }
		summary.attempted++
		let result: OutboxResult | null = null
		const flags = { sentAt: null as number | null, timedOut: false }
		if (maybeSent && options.status) {
			const status = options.status
			result = await call('status', (signal) => status(entry, signal), flags)
		}
		if (!result) {
			flags.sentAt = now()
			result = (await call('send', (signal) => options.send(entry, signal), flags)) ?? {
				outcome: 'retry',
				error: 'send returned nothing',
			}
		}
		// A lease lost mid-call (the call outlived it and another sender took over) is not ours to
		// settle; the answer is reported, and the other system's duplicate check covers the rest.
		const current = await options.entries.get(entry.id)
		if (!current || current.leaseHolder !== holder || isSettled(current)) {
			summary.failed++
			options.onResult?.(entry, result)
			return null
		}
		await settle(entry, result, summary, flags)
		return result.outcome
	}

	async function run(): Promise<OutboxRunSummary> {
		const summary: OutboxRunSummary = {
			attempted: 0,
			accepted: 0,
			rejected: 0,
			retrying: 0,
			failed: 0,
		}
		const at = now()
		const open = (await options.entries.list(['queued', 'sending']))
			.filter((entry) => !isSettled(entry))
			.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || (a.id < b.id ? -1 : 1))
		const pending: OutboxEntry[] = []
		for (const entry of open) {
			if (pending.length >= batchSize) break
			if (due(entry, at)) pending.push(entry)
			else if (options.strictOrder) break
		}
		// One at a time, in order: an authority usually wants documents in the order they were made.
		for (const entry of pending) {
			try {
				const outcome = await attempt(entry, summary)
				// Strict order: nothing after an entry that is still to be delivered.
				if (options.strictOrder && outcome !== 'accepted' && outcome !== 'rejected') break
			} catch (error) {
				// The store failed on this entry; the rest still go, and this one is retried next run.
				summary.failed++
				options.onRunError?.(error, entry)
				if (options.strictOrder) break
			}
		}
		return summary
	}

	function runOnce(): Promise<OutboxRunSummary> {
		if (!running) {
			running = run().finally(() => {
				running = null
			})
		}
		return running
	}

	return {
		holder,
		runOnce,
		start(intervalMs) {
			if (timer) return
			timer = setInterval(() => {
				runOnce().catch((error: unknown) => options.onRunError?.(error))
			}, intervalMs)
		},
		async stop() {
			if (timer) clearInterval(timer)
			timer = null
			if (running) await running.catch(() => undefined)
		},
		async oldestUnsentAt() {
			const open = (await options.entries.list(['queued', 'sending'])).filter(
				(entry) => !isSettled(entry),
			)
			const times = open
				.map((entry) => entry.createdAt)
				.filter((at): at is number => typeof at === 'number' && at > 0)
			return times.length === 0 ? null : Math.min(...times)
		},
	}
}

function toEntry(row: Record<string, unknown>): OutboxEntry {
	return {
		...row,
		id: String(row.id),
		key: String(row.key),
		subjectId: String(row.subjectId),
		state: row.state as OutboxState,
		attempts: Number(row.attempts ?? 0),
		nextAttemptAt: Number(row.nextAttemptAt ?? 0),
		leaseHolder: (row.leaseHolder as string | null | undefined) ?? null,
		leaseUntil: row.leaseUntil == null ? null : Number(row.leaseUntil),
		settledAt: row.settledAt == null ? null : Number(row.settledAt),
		createdAt: row.createdAt == null ? null : Number(row.createdAt),
	}
}

/** The parts of a Kora collection (`app.<collection>`, or a store's) the sender uses. */
export interface OutboxSourceCollection {
	where(filter: Record<string, unknown>): { exec(): Promise<unknown> }
	findById(id: string): Promise<unknown>
	update(id: string, data: never): Promise<unknown>
}

/** An outbox collection from a Kora collection (`app.<collection>`, or a store's collection). */
export function outboxCollectionFrom(collection: OutboxSourceCollection): OutboxCollection {
	return {
		async list(states) {
			const rows = (await collection.where({ state: { $in: [...states] } }).exec()) as Array<
				Record<string, unknown>
			>
			return rows.map(toEntry)
		},
		async get(id) {
			const row = (await collection.findById(id)) as Record<string, unknown> | null
			return row ? toEntry(row) : null
		},
		update: (id, data) => collection.update(id, data as never),
	}
}

import { t } from '@korajs/core'

/**
 * An outbox: records an app must deliver to a system outside Kora (a tax authority, a payment
 * provider, a mailer), delivered at least once, with the answer kept.
 *
 * Each entry is an ordinary synced record, written in the same mutation as the record it is about,
 * so the two can't exist apart, and it survives being offline, a restart or a move. A sender
 * (createOutboxSender) runs where the app decides, on its server or on a device with no server, and
 * is the only writer of an entry's state:
 *
 *   queued → sending → accepted (response kept) | rejected (reason kept)
 *      ↑________|  a failed attempt goes back to queued, to be retried with backoff
 *
 * Run exactly one sender per outbox: on the authority that owns the data (a hub, or a cell holding
 * the tenant's lease). Each claim is also recorded on the entry with a lease, so a sender that
 * restarts, or a second one started by mistake, leaves an entry another holds alone until its lease
 * runs out. An entry found `sending` past its lease may or may not have reached the other system:
 * the sender asks `status` (when given) before sending it again, and every attempt carries the
 * entry's stable `key` so the other system can refuse a duplicate.
 *
 * Kora has no knowledge of any external system: `send` and `status` are the app's.
 */

export type OutboxState = 'queued' | 'sending' | 'accepted' | 'rejected'

/** The fields an outbox collection needs. Add your own payload fields beside them. */
export const outboxFields = {
	/** Stable idempotency key: the same for every attempt at this entry. */
	key: t.string(),
	/** What the entry is about (for example a sale's id), so an app can find its entry. */
	subjectId: t.string(),
	state: t.enum(['queued', 'sending', 'accepted', 'rejected']).default('queued'),
	attempts: t.number().default(0),
	/** When the entry may next be tried (ms). */
	nextAttemptAt: t.number().default(0),
	/** Who holds the entry while sending, and until when. */
	leaseHolder: t.string().optional(),
	leaseUntil: t.number().optional(),
	/** The other system's answer (JSON), once accepted. */
	responseJson: t.string().optional(),
	/** Why it was rejected, or why the last attempt failed. */
	lastError: t.string().optional(),
	sentAt: t.number().optional(),
	settledAt: t.number().optional(),
	createdAt: t.timestamp().auto(),
}

/** Indexes an outbox collection should declare. */
export const outboxIndexes = ['key', 'subjectId', 'state', 'nextAttemptAt'] as const

export interface OutboxEntry {
	id: string
	key: string
	subjectId: string
	state: OutboxState
	attempts: number
	nextAttemptAt: number
	leaseHolder?: string | null
	leaseUntil?: number | null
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
	update(id: string, data: Record<string, unknown>): Promise<unknown>
}

export interface OutboxSenderOptions {
	entries: OutboxCollection
	/** Deliver one entry. Throwing counts as `retry`. */
	send: (entry: OutboxEntry) => Promise<OutboxResult>
	/** Ask the other system what became of an entry that may have been sent (null: unknown, send it). */
	status?: (entry: OutboxEntry) => Promise<OutboxResult | null>
	/** This sender's name, recorded on entries it holds (for example the server's node id). */
	holder: string
	/** How long a claim lasts (ms). Default 2 minutes. */
	leaseMs?: number
	/** Wait before attempt n+1 after n failures (ms). Default: 5 s doubling to 15 min. */
	backoff?: (attempts: number) => number
	/** Most entries per run. Default 50. */
	batchSize?: number
	now?: () => number
	/** Called after each settled or failed attempt, for logs and metrics. */
	onResult?: (entry: OutboxEntry, result: OutboxResult) => void
	/** Called when a scheduled run fails as a whole (for example the store is closed). */
	onRunError?: (error: unknown) => void
}

export interface OutboxRunSummary {
	attempted: number
	accepted: number
	rejected: number
	retrying: number
}

export interface OutboxSender {
	/** Try every entry that is due, once. */
	runOnce(): Promise<OutboxRunSummary>
	/** Run every `intervalMs` until stop(). One run at a time. */
	start(intervalMs: number): void
	stop(): Promise<void>
	/** When the oldest entry not yet settled was made (null: none). Alarm on it. */
	oldestUnsentAt(): Promise<number | null>
}

export function defaultOutboxBackoff(attempts: number): number {
	return Math.min(5_000 * 2 ** Math.max(0, attempts - 1), 15 * 60_000)
}

const errorText = (error: unknown): string =>
	error instanceof Error ? error.message : String(error)

export function createOutboxSender(options: OutboxSenderOptions): OutboxSender {
	const leaseMs = options.leaseMs ?? 120_000
	const backoff = options.backoff ?? defaultOutboxBackoff
	const batchSize = options.batchSize ?? 50
	const now = options.now ?? Date.now
	let running: Promise<OutboxRunSummary> | null = null
	let timer: ReturnType<typeof setInterval> | null = null

	function due(entry: OutboxEntry, at: number): boolean {
		if (entry.state === 'queued') return entry.nextAttemptAt <= at
		// `sending`: ours from a run that stopped part way, or anyone's whose lease ran out.
		return entry.leaseHolder === options.holder || (entry.leaseUntil ?? 0) <= at
	}

	async function settle(
		entry: OutboxEntry,
		result: OutboxResult,
		summary: OutboxRunSummary,
	): Promise<void> {
		const at = now()
		const attempts = entry.attempts + 1
		if (result.outcome === 'accepted') {
			summary.accepted++
			await options.entries.update(entry.id, {
				state: 'accepted',
				attempts,
				settledAt: at,
				leaseHolder: null,
				leaseUntil: null,
				lastError: null,
				responseJson: result.response === undefined ? null : JSON.stringify(result.response),
			})
		} else if (result.outcome === 'rejected') {
			summary.rejected++
			await options.entries.update(entry.id, {
				state: 'rejected',
				attempts,
				settledAt: at,
				leaseHolder: null,
				leaseUntil: null,
				lastError: result.reason,
			})
		} else {
			summary.retrying++
			await options.entries.update(entry.id, {
				state: 'queued',
				attempts,
				nextAttemptAt: at + backoff(attempts),
				leaseHolder: null,
				leaseUntil: null,
				lastError: result.error,
			})
		}
		options.onResult?.(entry, result)
	}

	async function attempt(entry: OutboxEntry, summary: OutboxRunSummary): Promise<void> {
		const wasSending = entry.state === 'sending'
		// Claim it before anything leaves: a lease other senders respect.
		await options.entries.update(entry.id, {
			state: 'sending',
			leaseHolder: options.holder,
			leaseUntil: now() + leaseMs,
			sentAt: now(),
		})
		summary.attempted++
		let result: OutboxResult | null = null
		if (wasSending && options.status) {
			try {
				result = await options.status(entry)
			} catch (error) {
				result = { outcome: 'retry', error: `status check failed: ${errorText(error)}` }
			}
		}
		if (!result) {
			try {
				result = await options.send(entry)
			} catch (error) {
				result = { outcome: 'retry', error: errorText(error) }
			}
		}
		await settle(entry, result, summary)
	}

	async function run(): Promise<OutboxRunSummary> {
		const summary: OutboxRunSummary = { attempted: 0, accepted: 0, rejected: 0, retrying: 0 }
		const at = now()
		const pending = (await options.entries.list(['queued', 'sending']))
			.filter((entry) => due(entry, at))
			.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || (a.id < b.id ? -1 : 1))
			.slice(0, batchSize)
		// In order, one at a time: an authority usually wants documents in the order they were made.
		for (const entry of pending) await attempt(entry, summary)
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
		runOnce,
		start(intervalMs) {
			if (timer) return
			timer = setInterval(() => {
				// A failed run (the store unreachable) is retried on the next tick; entries are untouched.
				runOnce().catch((error: unknown) => options.onRunError?.(error))
			}, intervalMs)
		},
		async stop() {
			if (timer) clearInterval(timer)
			timer = null
			if (running) await running.catch(() => undefined)
		},
		async oldestUnsentAt() {
			const open = await options.entries.list(['queued', 'sending'])
			return open.reduce<number | null>((oldest, entry) => {
				const created = entry.createdAt ?? null
				return created !== null && (oldest === null || created < oldest) ? created : oldest
			}, null)
		},
	}
}

/** An outbox collection from a Kora collection (`app.collections.<name>`, or a server's `kora`). */
export function outboxCollectionFrom(collection: {
	where(filter: Record<string, unknown>): { exec(): Promise<unknown> }
	update(id: string, data: never): Promise<unknown>
}): OutboxCollection {
	return {
		async list(states) {
			const rows = (await collection.where({ state: { $in: [...states] } }).exec()) as Array<
				Record<string, unknown>
			>
			return rows.map((row) => ({
				...row,
				id: String(row.id),
				key: String(row.key),
				subjectId: String(row.subjectId),
				state: row.state as OutboxState,
				attempts: Number(row.attempts ?? 0),
				nextAttemptAt: Number(row.nextAttemptAt ?? 0),
				leaseHolder: (row.leaseHolder as string | null | undefined) ?? null,
				leaseUntil: row.leaseUntil == null ? null : Number(row.leaseUntil),
				createdAt: row.createdAt == null ? null : Number(row.createdAt),
			}))
		},
		update: (id, data) => collection.update(id, data as never),
	}
}

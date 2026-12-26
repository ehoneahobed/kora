import type { Operation } from '@korajs/core'
import { monotonicNow } from '@korajs/core/internal'
import { SERVER_MAX_TIMESTAMP_FUTURE_MS } from '../session/operation-validation'
import { type ServerStore, storeIdentity } from '../store/server-store'
import {
	INVALID_TIMESTAMP_CODE,
	type IngestValidationResult,
	validateIngestedOperation,
} from './ingest-validation'

/** How long a refusal trusts what was read of the log (another instance may have added to it). */
const REREAD_AFTER_MS = 60_000

/** A write that follows a full logical counter carries into the next millisecond. */
const LOGICAL_CARRY_MS = 1

interface NewestHeld {
	/** Wall time of the newest stamp in the log, when it was read. */
	wallTime: Promise<number>
	readAt: number
	/** The latest this server's clock has read: an earlier reading means it was set back. */
	clock: number
}

const newestHeld = new WeakMap<ServerStore, NewestHeld>()

/**
 * The newest timestamp the log holds, when it lies further ahead of this server's clock than
 * the server accepts new ones: the clock ran ahead once and was put right since. Null
 * otherwise, which is the normal case.
 *
 * Such a stamp is in the log for good, and only a later one can replace the value it carries.
 * So timestamps up to it go on being accepted. That lets nobody reach further into the future
 * than the log already does.
 *
 * Reads the log once per store, again when the clock was set back, and with `refused` at most
 * once a minute.
 *
 * @param store - The server store
 * @param options - `refused`: a timestamp is about to be refused for what is known now
 * @returns The wall time, or null when nothing lies ahead (or the store can't tell)
 */
export async function timestampsAheadThrough(
	store: ServerStore,
	options: { refused?: boolean } = {},
): Promise<number | null> {
	if (!store.getNewestTimestamp) return null
	const key = storeIdentity(store)
	const now = Date.now()
	let known = newestHeld.get(key)
	const outdated =
		known === undefined ||
		now < known.clock - LOGICAL_CARRY_MS ||
		(options.refused === true && monotonicNow() - known.readAt > REREAD_AFTER_MS)
	if (known === undefined || outdated) {
		const wallTime = store.getNewestTimestamp().then((stamp) => stamp?.wallTime ?? 0)
		known = { wallTime, readAt: monotonicNow(), clock: now }
		newestHeld.set(key, known)
	} else {
		known.clock = Math.max(known.clock, now)
	}
	try {
		const wallTime = await known.wallTime
		return wallTime > now + SERVER_MAX_TIMESTAMP_FUTURE_MS ? wallTime : null
	} catch (error) {
		// Not remembered: the next caller reads again.
		if (newestHeld.get(key) === known) newestHeld.delete(key)
		throw error
	}
}

/**
 * {@link validateIngestedOperation} for a store: also valid is a timestamp no later than one
 * the log already holds ({@link timestampsAheadThrough}).
 */
export async function validateForStore(
	store: ServerStore,
	op: Operation,
): Promise<IngestValidationResult> {
	const result = validateIngestedOperation(op)
	if (result.valid || result.code !== INVALID_TIMESTAMP_CODE) return result
	const ahead = await timestampsAheadThrough(store, { refused: true })
	return ahead === null
		? result
		: validateIngestedOperation(op, ahead + LOGICAL_CARRY_MS - SERVER_MAX_TIMESTAMP_FUTURE_MS)
}

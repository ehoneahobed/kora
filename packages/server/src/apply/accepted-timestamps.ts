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

/**
 * Room for the writes that follow the newest stamp. Clocks stand still there and only count, and
 * a full counter carries into the next millisecond: this lasts for 100 million writes.
 */
const ROOM_MS = 1_000

/** A clock read this much earlier than before was set back. */
const SET_BACK_MS = 1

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
 * So timestamps up to it, and a second more for what follows it, go on being accepted. That
 * lets nobody reach noticeably further into the future than the log already does.
 *
 * Reads the log once per store, again when the clock was set back, and with `refused` at most
 * once a minute.
 *
 * @param store - The server store
 * @param options - `refused`: a timestamp is about to be refused for what is known now
 * @returns The latest wall time accepted, or null when nothing lies ahead (or the store can't tell)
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
		now < known.clock - SET_BACK_MS ||
		(options.refused === true && monotonicNow() - known.readAt > REREAD_AFTER_MS)
	if (known === undefined || outdated) {
		// It was accepted by a clock that ran ahead, so the log says it was received after now.
		const wallTime = store.getNewestTimestamp(now).then((stamp) => stamp?.wallTime ?? 0)
		known = { wallTime, readAt: monotonicNow(), clock: now }
		newestHeld.set(key, known)
	} else {
		known.clock = Math.max(known.clock, now)
	}
	try {
		const wallTime = await known.wallTime
		return wallTime > now + SERVER_MAX_TIMESTAMP_FUTURE_MS ? wallTime + ROOM_MS : null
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
		: validateIngestedOperation(op, ahead - SERVER_MAX_TIMESTAMP_FUTURE_MS)
}

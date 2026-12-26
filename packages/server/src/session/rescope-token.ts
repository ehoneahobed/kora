import { createHash } from 'node:crypto'
import { CATCHING_UP_RULES_KEY_PREFIX, PAGING_RULES_KEY_PREFIX } from '@korajs/sync/internal'
import type { MembershipInterval } from '../access/membership-index'

/**
 * How far a re-scope unit sent in pages got, as the device reports it.
 *
 * The device stores it as its rules key with every page it applies and names it at its next
 * handshake (see `rescope-key.ts` in `@korajs/sync`), so the server keeps nothing: any instance,
 * also after a restart, goes on from the last page the device stored. It is the device's own
 * claim. A forged one can only make its sender miss records: what is sent is always compiled
 * from the rules and memberships in force, never from this.
 */
export interface RescopeProgress {
	/** Everything the unit was planned from (see {@link rescopeDigest}). */
	readonly digest: string
	/** The real key the device gets once it holds everything up to `through`. */
	readonly rulesKey: string
	/** The device's watermark when the unit started: the unit applies to its state there. */
	readonly base: number
	/**
	 * Every operation up to this one was stored when the unit was planned, so its entries hold
	 * it. Later ones come with the ordinary stream.
	 */
	readonly through: number
	/** The unit re-sends everything the rules admit, not only what was gained since `base`. */
	readonly full: boolean
	/** The unit started an operator's forced full resync. */
	readonly forced: boolean
	/** The last record stored; null when only the narrowing was; `'done'` after the last page. */
	readonly cursor: RescopeCursor | null | 'done'
}

/** A record of the walk through a unit's collections. */
export interface RescopeCursor {
	readonly collection: string
	readonly recordId: string
}

/** Longest key read back. Record ids are short; anything longer was not written here. */
const MAX_TOKEN_CHARS = 4096

/** Write progress as the provisional rules key a device keeps. */
export function encodeRescopeProgress(progress: RescopeProgress): string {
	const { digest, rulesKey, base, through, full, forced, cursor } = progress
	const body = {
		d: digest,
		k: rulesKey,
		b: base,
		t: through,
		...(full ? { f: 1 } : {}),
		...(forced ? { r: 1 } : {}),
		...(cursor !== null && cursor !== 'done' ? { c: [cursor.collection, cursor.recordId] } : {}),
	}
	const prefix = cursor === 'done' ? CATCHING_UP_RULES_KEY_PREFIX : PAGING_RULES_KEY_PREFIX
	return `${prefix}${Buffer.from(JSON.stringify(body)).toString('base64url')}`
}

/** Read progress back, or null for a real key, a restart, or anything not written here. */
export function decodeRescopeProgress(key: string | null): RescopeProgress | null {
	if (key === null || key.length > MAX_TOKEN_CHARS) return null
	const done = key.startsWith(CATCHING_UP_RULES_KEY_PREFIX)
	if (!done && !key.startsWith(PAGING_RULES_KEY_PREFIX)) return null
	const encoded = key.slice((done ? CATCHING_UP_RULES_KEY_PREFIX : PAGING_RULES_KEY_PREFIX).length)
	let body: unknown
	try {
		body = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
	} catch {
		return null
	}
	if (body === null || typeof body !== 'object') return null
	const { d, k, b, t, f, r, c } = body as Record<string, unknown>
	if (typeof d !== 'string' || typeof k !== 'string') return null
	if (!isPosition(b) || !isPosition(t)) return null
	let cursor: RescopeProgress['cursor'] = done ? 'done' : null
	if (!done && c !== undefined) {
		if (!Array.isArray(c) || typeof c[0] !== 'string' || typeof c[1] !== 'string') return null
		cursor = { collection: c[0], recordId: c[1] }
	}
	return { digest: d, rulesKey: k, base: b, through: t, full: f === 1, forced: r === 1, cursor }
}

function isPosition(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** What a unit is planned from: when any of it changes, its pages no longer fit together. */
export interface RescopePlanInputs {
	/** The rules, index generation and capability grants (`accessSessionRulesKey`). */
	readonly rulesKey: string
	/** The device's view: a device keeps one key for all of them. */
	readonly viewKey: string
	readonly userId: string | null
	readonly historyEpoch: string | null
	/**
	 * The newest operation at `through`. In a log put back from a copy and written on, another one
	 * is there, and what the pages held may never have happened.
	 */
	readonly log: string | null
	readonly schemaVersion: number
	/** The collections in the order they are walked: a cursor means nothing in another one. */
	readonly order: readonly string[]
	readonly base: number
	readonly through: number
	readonly full: boolean
	/** The memberships the device held at `base`. */
	readonly held: readonly MembershipInterval[]
	/**
	 * The memberships in force that were there at `through`. One that began later is left out on
	 * purpose: it comes with the ordinary stream, and joining a group must not throw away a
	 * download that is half way.
	 */
	readonly current: readonly MembershipInterval[]
}

/** A short digest of a unit's plan. */
export function rescopeDigest(inputs: RescopePlanInputs): string {
	const memberships = (intervals: readonly MembershipInterval[]): string[] =>
		intervals
			.map((i) =>
				JSON.stringify([
					i.group,
					i.source,
					i.recordId,
					i.role,
					i.expiresAt,
					i.joinedSeq,
					i.roleSeq,
				]),
			)
			.sort()
	return createHash('sha256')
		.update(
			JSON.stringify([
				inputs.rulesKey,
				inputs.viewKey,
				inputs.userId,
				inputs.historyEpoch,
				inputs.log,
				inputs.schemaVersion,
				inputs.order,
				inputs.base,
				inputs.through,
				inputs.full,
				memberships(inputs.held),
				memberships(inputs.current),
			]),
		)
		.digest('base64url')
		.slice(0, 22)
}

/**
 * Provisional access-rules keys.
 *
 * A device keeps the key of the read rules it was last re-scoped under and names it at every
 * handshake (`accessRulesKey`). While a full download goes out in pages, the device holds only
 * part of what the rules grant it, so the server gives it a PROVISIONAL key instead: opaque to
 * the device, never equal to a real key, and naming how far the download got. A device that
 * stops half way therefore never claims to be complete, and the server can go on from the last
 * page the device stored, also after a restart. Every client that keeps rules keys follows this
 * without knowing it (1.0.0-beta.15 and later); a newer client also reads the prefix, to say
 * that it is still downloading.
 */

/** Prefix of every provisional key. A real key is 32 hexadecimal digits. */
export const PROVISIONAL_RULES_KEY_PREFIX = 'kora:partial:'

/** Prefix while pages are still to come: the rest of the key names the last one stored. */
export const PAGING_RULES_KEY_PREFIX = `${PROVISIONAL_RULES_KEY_PREFIX}page:`

/**
 * Prefix once every page is stored but the ordinary stream has not yet passed the point the
 * pages were read at, so changes made meanwhile are still to come.
 */
export const CATCHING_UP_RULES_KEY_PREFIX = `${PROVISIONAL_RULES_KEY_PREFIX}tail:`

/** What the device holds cannot be continued from: the next handshake re-scopes it in full. */
export const RESTART_RULES_KEY = `${PROVISIONAL_RULES_KEY_PREFIX}restart`

/**
 * An `accessNarrowing` entry for no collection at all. It narrows nothing, but a batch that
 * carries a narrowing withdraws the device's "complete" marks, and is stored in the live
 * database rather than in a scratch copy that a cut connection would throw away.
 */
export const NO_COLLECTION_NARROWING = 'kora:none'

/** True while a device's rules key says that its download is not complete. */
export function isProvisionalRulesKey(key: string | null | undefined): boolean {
	return typeof key === 'string' && key.startsWith(PROVISIONAL_RULES_KEY_PREFIX)
}

/** True while pages of a full download are still to come. */
export function isPagingRulesKey(key: string | null | undefined): boolean {
	return typeof key === 'string' && key.startsWith(PAGING_RULES_KEY_PREFIX)
}

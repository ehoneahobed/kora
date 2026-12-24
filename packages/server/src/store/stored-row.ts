import { isStorableIdentifier } from '../apply/ingest-validation'
import type { MaterializedRecord, ServerStore } from './server-store'

/**
 * A record as stored, including a soft-deleted one, for an authorization or visibility
 * decision. Null means it is not there: never written, in a collection the schema lacks,
 * or under an id no store can hold. A read that fails is not an answer: it throws, so a
 * write is never refused for good because the database was briefly unavailable.
 */
export async function readStoredRow(
	store: ServerStore,
	collection: string,
	recordId: string,
): Promise<MaterializedRecord | null> {
	const collections = store.getSchema()?.collections
	if (!collections || !Object.prototype.hasOwnProperty.call(collections, collection)) return null
	// Asking PostgreSQL for such an id is an error every time, not a passing failure.
	if (!isStorableIdentifier(recordId)) return null
	const rows = await store.queryCollection(collection, {
		where: { id: recordId },
		includeDeleted: true,
		limit: 1,
	})
	return rows[0] ?? null
}

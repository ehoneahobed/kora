import { quoteIdent } from '@korajs/core'
import { deserializeOperationWithCollection, serializeOperation } from '../serialization/serializer'
import type { OperationRow, StorageAdapter } from '../types'

/** How a queue entry names its operation. */
interface QueuedPayload {
	node_id?: unknown
	sequence_number?: unknown
	_collection?: unknown
}

/**
 * Make the durable outbound queue name only operations the log holds.
 *
 * Earlier releases re-stamped operations in the log first and renamed them in the queue after:
 * an app that stopped in between came back to entries whose operations no longer exist. Sent,
 * they are refused, or stored a second time beside their re-stamped copy, and devices differ
 * for good. The log is right: an entry becomes the operation that has its node and sequence
 * number now, and goes when there is none.
 *
 * @param adapter - The open database
 * @param collections - The schema's collections; entries of others are left alone
 * @returns How many entries were changed or removed
 */
export async function repairQueue(
	adapter: StorageAdapter,
	collections: readonly string[],
): Promise<number> {
	const queued = await adapter.query<{ n: number }>(
		'SELECT EXISTS(SELECT 1 FROM _kora_sync_queue) AS n',
	)
	if (Number(queued[0]?.n ?? 0) === 0) return 0
	let repaired = 0
	await adapter.transaction(async (tx) => {
		for (const collection of collections) {
			const table = quoteIdent(`_kora_ops_${collection}`)
			// By the collection in the entry's text: reading every entry would cost each open.
			const lost = await tx.query<{ id: string; payload: string }>(
				`SELECT id, payload FROM _kora_sync_queue q
				 WHERE instr(payload, ?) > 0 AND NOT EXISTS (SELECT 1 FROM ${table} o WHERE o.id = q.id)`,
				[`"_collection":${JSON.stringify(collection)}`],
			)
			for (const { id, payload } of lost) {
				const entry = parsePayload(payload)
				// The text of a record can hold the same words.
				if (entry?._collection !== collection) continue
				const rows = await tx.query<OperationRow>(
					`SELECT * FROM ${table} WHERE node_id = ? AND sequence_number = ?`,
					[entry.node_id, entry.sequence_number],
				)
				await tx.execute('DELETE FROM _kora_sync_queue WHERE id = ?', [id])
				const row = rows[0]
				if (row) {
					const operation = deserializeOperationWithCollection(row, collection)
					await tx.execute('INSERT OR IGNORE INTO _kora_sync_queue (id, payload) VALUES (?, ?)', [
						operation.id,
						JSON.stringify({ ...serializeOperation(operation), _collection: collection }),
					])
				}
				repaired++
			}
		}
	})
	return repaired
}

function parsePayload(payload: string): QueuedPayload | null {
	try {
		return JSON.parse(payload) as QueuedPayload
	} catch {
		// Not readable here either: the queue reports it when it loads.
		return null
	}
}

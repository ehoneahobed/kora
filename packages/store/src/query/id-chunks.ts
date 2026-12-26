/** Ids one statement names. SQLite limits the parameters of one (999 in old builds, 32,766 now). */
const IDS_PER_STATEMENT = 500

/**
 * Split ids into parts that each fit one `IN (...)` list. A device that was offline for long, or
 * a query over many records, names more than one statement can hold.
 *
 * @param ids - Any number of ids
 * @returns The ids in order, in parts; none for an empty list
 */
export function idChunks<T>(ids: readonly T[]): T[][] {
	const parts: T[][] = []
	for (let start = 0; start < ids.length; start += IDS_PER_STATEMENT) {
		parts.push(ids.slice(start, start + IDS_PER_STATEMENT))
	}
	return parts
}

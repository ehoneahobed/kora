// Internal exports — shared within @kora packages but NOT part of the public API.
// Other @kora packages can import from '@korajs/store/internal' if needed.

export {
	serializeOperation,
	deserializeOperation,
	deserializeOperationWithCollection,
	serializeRecord,
	deserializeRecord,
} from './serialization/serializer'

export { idChunks } from './query/id-chunks'
export {
	buildSelectQuery,
	buildCountQuery,
	buildInsertQuery,
	buildUpdateQuery,
	buildLwwUpdateQuery,
	buildSoftDeleteQuery,
	buildLwwSoftDeleteQuery,
	buildWhereClause,
} from './query/sql-builder'
export {
	serializeRowVersion,
	rowVersionFromRecord,
	isIncomingNewerThanRow,
} from './lww/row-version'
export type { SqlQuery } from './query/sql-builder'

export type {
	OperationRow,
	RawCollectionRow,
	MetaRow,
	VersionVectorRow,
	Subscription,
} from './types'

export { executeInsert, executeInsertMany } from './mutations/execute-insert'
export { executeUpdate } from './mutations/execute-update'
export { executeDelete } from './mutations/execute-delete'
export type { ExecuteDeleteOptions } from './mutations/execute-delete'
export type { LocalMutationContext } from './mutations/types'

export { hasUnsyncedOwnOperations } from './sync/local-sync-records'
export type { DatabaseQuery } from './sync/local-sync-records'

export {
	PHASE_NAMES,
	PhaseTimers,
	activePhaseTimers,
	installPhaseTimers,
	summarizePhases,
	summarizeSamples,
} from './instrumentation/phase-timers'
export type {
	PhaseName,
	PhaseRecord,
	PhaseWriteKind,
} from './instrumentation/phase-timers'

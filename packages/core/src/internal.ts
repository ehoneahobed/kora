// Internal exports — shared within @kora packages but NOT part of the public API.
// Other @kora packages can import from '@korajs/core/internal' if needed.

export { canonicalize, computeOperationId } from './operations/content-hash'
export { monotonicNow } from './clock/monotonic-now'
export { addressBucket } from './identifiers/address-bucket'
export { SimpleEventEmitter } from './events/event-emitter'
export {
	type WriteObserver,
	currentWriteObserver,
	notifyWriteObserver,
	runWithWriteObserver,
} from './writes/write-observer'
export { preReadyWritesAllowed, runAllowingPreReadyWrites } from './writes/pre-ready-writes'
export { validateOperationParams } from './operations/operation'
export { topologicalSort } from './version-vector/topological-sort'
export {
	collectionIndexName,
	enumCheckConstraint,
	FORMAT_CEILING_DIRECTIVE,
	legacyCollectionIndexName,
	SCHEMA_CEILING_DIRECTIVE,
	sqlDefaultLiteral,
	sqlStringLiteral,
} from './schema/sql-gen'
export {
	isKoraInternalColumn,
	isKoraSqliteEnumCheck,
	isPostgresEnumCheckDefinition,
	parseEnumCheckDefinition,
	parseSqliteCheckConstraints,
	planPostgresConstraintRelaxation,
	planSqliteConstraintRelaxation,
	readSqliteTableCatalog,
	sqliteCheckConstraintDefinition,
	sqliteCheckReferencesColumn,
	sqliteConstraintRelaxationStatements,
	sqliteTableNeedsRelaxation,
} from './schema/constraint-relaxation'
export type {
	EnumCheckShape,
	SqliteCheckConstraint,
	SqliteColumnInfo,
	SqliteForeignKeyInfo,
	SqliteQueryFn,
	SqliteTableCatalog,
} from './schema/constraint-relaxation'
export { compareStamps, stampOf } from './fold/stamp'
export { planField } from './fold/field-kind'
export { redactFoldState, type RichtextRedaction } from './fold/entry-state'
export type { FieldPlan } from './fold/field-kind'
export {
	type CollectionScope,
	type ScopeConjunction,
	type ScopeDisjunction,
	MAX_SCOPE_BRANCHES,
	SCOPE_OR_KEY,
	isScopeDisjunction,
	isPlainRecord,
	isUnrestrictedScope,
	matchesFieldPredicate,
	narrowCollectionScope,
	recordMatchesCollectionScope,
	scopeBranches,
	scopeFieldNames,
} from './scopes/scope-predicate'
export {
	type AccessDecision,
	type AccessDenialCode,
	type AccessEvaluationContext,
	type AccessWrite,
	type MembershipRecord,
	NO_MEMBERSHIPS,
	authorizeAccessWrite,
	compileAccessGrant,
	compileReadScope,
	createMembershipView,
	evaluateAccessRule,
	roleAtLeast,
} from './access/evaluate'
export { compiledBranchCount, MAX_ACCESS_ROLES } from './access/define-access'
export { GROUP_KEY_SEPARATOR, groupKey, isAccessRule, parseGroupKey } from './access/rules'
export {
	type PatchRefusalReason,
	type PatchVerdict,
	type QueryEvalDescriptor,
	type QueryEvalDirection,
	type QueryEvalOrderBy,
	MAX_PATCHABLE_IN_LIST,
	PATCH_REFUSAL_REASONS,
	checkPatchable,
	compare as compareQueryRecords,
	isPatchable,
	matches as matchesQuery,
} from './query/query-eval'
export {
	predictLocalUpdate,
	type LocalUpdateDecline,
	type LocalUpdateInput,
	type LocalUpdatePrediction,
} from './fold/local-update'

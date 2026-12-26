// Internal exports — shared within @kora packages but NOT part of the public API.
// Other @kora packages can import from '@korajs/sync/internal' if needed.

export { MemoryTransport, createMemoryTransportPair } from './transport/memory-transport'
export { MemoryQueueStorage } from './engine/memory-queue-storage'
export { MAX_DELIVERY_TRANSACTION_OPERATIONS } from './engine/sync-engine'
export {
	buildScopeSnapshot,
	matchesScopePredicate,
	recordMatchesScopePredicates,
} from './scopes/scope-snapshot'
export { scopeViewKey } from './scopes/scope-view-key'
export {
	CATCHING_UP_RULES_KEY_PREFIX,
	NO_COLLECTION_NARROWING,
	PAGING_RULES_KEY_PREFIX,
	RESTART_RULES_KEY,
	isPagingRulesKey,
	isProvisionalRulesKey,
} from './protocol/rescope-key'
export {
	operationIdMatches,
	restoreUndefinedFromPrevious,
	verifyInboundOperation,
	type InboundVerification,
} from './engine/verify-inbound'

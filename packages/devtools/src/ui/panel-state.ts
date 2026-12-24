import type { KoraEvent, Operation } from '@korajs/core'
import type { TimestampedEvent } from '../types'

export interface TimelineItem {
	id: number
	type: KoraEvent['type']
	label: string
	color: string
	receivedAt: number
	dependsOn: string[]
}

export interface ConflictItem {
	id: number
	timestamp: number
	collection: string
	field: string
	strategy: string
	tier: 1 | 2 | 3
	inputA: unknown
	inputB: unknown
	output: unknown
	constraintViolated: string | null
}

export interface OperationItem {
	id: number
	timestamp: number
	operationId: string
	collection: string
	recordId: string
	opType: Operation['type']
	data: Record<string, unknown> | null
	causalDeps: string[]
	nodeId: string
	sequenceNumber: number
}

export interface NetworkStatusModel {
	connected: boolean
	quality: string | null
	pendingAcks: number
	lastSyncAt: number | null
	sentOps: number
	receivedOps: number
	versionVector: Array<{ nodeId: string; sequenceNumber: number }>
}

export interface DevtoolsPanelModel {
	timeline: TimelineItem[]
	conflicts: ConflictItem[]
	operations: OperationItem[]
	network: NetworkStatusModel
}

export function buildPanelModel(events: readonly TimestampedEvent[]): DevtoolsPanelModel {
	const timeline = events.map((entry) => ({
		id: entry.id,
		type: entry.event.type,
		label: timelineLabel(entry.event),
		color: timelineColor(entry.event.type),
		receivedAt: entry.receivedAt,
		dependsOn: extractCausalDependencies(entry.event),
	}))

	const conflicts = events.flatMap((entry) => {
		if (
			entry.event.type !== 'merge:completed' &&
			entry.event.type !== 'merge:conflict' &&
			entry.event.type !== 'constraint:violated'
		) {
			return []
		}

		const trace = entry.event.trace
		return [
			{
				id: entry.id,
				timestamp: entry.receivedAt,
				collection: trace.operationA.collection,
				field: trace.field,
				strategy: trace.strategy,
				tier: trace.tier,
				inputA: trace.inputA,
				inputB: trace.inputB,
				output: trace.output,
				constraintViolated: trace.constraintViolated,
			},
		]
	})

	const operations = events
		.map((entry) => {
			const operation = extractOperation(entry.event)
			if (!operation) return null

			return {
				id: entry.id,
				timestamp: entry.receivedAt,
				operationId: operation.id,
				collection: operation.collection,
				recordId: operation.recordId,
				opType: operation.type,
				data: operation.data,
				causalDeps: operation.causalDeps,
				nodeId: operation.nodeId,
				sequenceNumber: operation.sequenceNumber,
			}
		})
		.filter((item): item is OperationItem => item !== null)

	const network = buildNetworkStatus(events, operations)

	return {
		timeline,
		conflicts,
		operations,
		network,
	}
}

function buildNetworkStatus(
	events: readonly TimestampedEvent[],
	operations: readonly OperationItem[],
): NetworkStatusModel {
	let connected = false
	let quality: string | null = null
	let pendingAcks = 0
	let lastSyncAt: number | null = null
	let sentOps = 0
	let receivedOps = 0

	for (const entry of events) {
		switch (entry.event.type) {
			case 'sync:connected':
				connected = true
				lastSyncAt = entry.receivedAt
				break
			case 'sync:disconnected':
				connected = false
				break
			case 'connection:quality':
				quality = entry.event.quality
				break
			case 'sync:sent':
				sentOps += entry.event.operations.length
				pendingAcks += entry.event.operations.length
				lastSyncAt = entry.receivedAt
				break
			case 'sync:received':
				receivedOps += entry.event.operations.length
				lastSyncAt = entry.receivedAt
				break
			case 'sync:acknowledged':
				pendingAcks = Math.max(0, pendingAcks - 1)
				lastSyncAt = entry.receivedAt
				break
		}
	}

	const vector = new Map<string, number>()
	for (const operation of operations) {
		const current = vector.get(operation.nodeId) ?? 0
		if (operation.sequenceNumber > current) {
			vector.set(operation.nodeId, operation.sequenceNumber)
		}
	}

	return {
		connected,
		quality,
		pendingAcks,
		lastSyncAt,
		sentOps,
		receivedOps,
		versionVector: [...vector.entries()]
			.map(([nodeId, sequenceNumber]) => ({ nodeId, sequenceNumber }))
			.sort((left, right) => left.nodeId.localeCompare(right.nodeId)),
	}
}

function timelineLabel(event: KoraEvent): string {
	switch (event.type) {
		case 'operation:created':
		case 'operation:applied':
			return `${event.operation.type} ${event.operation.collection}/${event.operation.recordId}`
		case 'merge:started':
			return `merge start ${event.operationA.collection}`
		case 'merge:completed':
			return `merge complete ${event.trace.field}`
		case 'merge:conflict':
			return `merge conflict ${event.trace.field}`
		case 'constraint:violated':
			return `constraint ${event.constraint}`
		case 'sync:connected':
			return `sync connected ${event.nodeId}`
		case 'sync:disconnected':
			return 'sync disconnected'
		case 'sync:auth-failed':
			return 'sync auth failed'
		case 'sync:suspended':
			return `sync suspended (${event.reason})`
		case 'encryption:status':
			return `encryption ${event.status.state}${event.status.code ? ` (${event.status.code})` : ''}`
		case 'sync:clock-skew':
			return `clock skew ${Math.round(event.skewMs / 1000)}s (${event.severity})`
		case 'sync:node-id-rotated':
			return `node id rotated (${event.reenqueuedCount} ops re-queued)`
		case 'sync:local-node':
			return `local node ${event.nodeId} ${event.action}`
		case 'sync:clock-rebase':
			return `clock rebase ${event.rebasedCount} ops (${Math.round(event.maxSkewMs / 1000)}s ahead)`
		case 'sync:history-rebase':
			if (event.phase === 'started') return 'server history replaced: rebasing'
			return event.phase === 'completed'
				? `lost history sent back: ${event.resupplied} ops (${event.refused} refused, ${event.unrecoveredCount} not recoverable)`
				: `lost history postponed: ${event.postponed} ops`
		case 'sync:schema-mismatch':
			return `schema mismatch client ${event.clientSchemaVersion} server ${event.serverSchemaVersion}`
		case 'sync:forged-duplicate':
			return `forged duplicate refused ${event.operationId} (node ${event.nodeId})`
		case 'server:commit-hook-failed':
			return `commit hook failed (${event.operationIds.length} ops): ${event.message}`
		case 'server:tombstone-delivery-undetermined':
			return `tombstone delivery ${event.action} (${event.reason}) ${event.collection}/${event.recordId}`
		case 'sync:apply-failed':
			return `sync apply failed ${event.operationId}`
		case 'sync:apply-blocked':
			return `sync apply blocked ${event.failure.collection}/${event.failure.recordId}`
		case 'sync:staging-started':
			return 'sync staging started'
		case 'sync:staging-merged':
			return `sync staging merged ${event.operations} operations`
		case 'sync:staging-discarded':
			return `sync staging discarded (${event.reason})`
		case 'sync:apply-retrying':
			return `sync apply retry ${event.failure.collection}/${event.failure.recordId}`
		case 'sync:apply-recovered':
			return `sync apply recovered ${event.failure.collection}/${event.failure.recordId}`
		case 'sync:apply-abandoned':
			return `sync apply abandoned ${event.failure.collection}/${event.failure.recordId}`
		case 'sync:operation-rejected':
			return `sync op rejected ${event.collection}/${event.recordId} (${event.code})`
		case 'sync:operations-acknowledged':
			return `sync ops stored ${event.operationIds.length}`
		case 'sync:operations-rewritten':
			return `sync ops re-authored ${Object.keys(event.idMapping).length} (${event.reason})`
		case 'sync:sent':
			return `sync sent ${event.batchSize}`
		case 'sync:received':
			return `sync received ${event.batchSize}`
		case 'sync:acknowledged':
			return `sync ack ${event.sequenceNumber}`
		case 'sync:scope-retracted':
			return `scope retracted ${event.collection}/${event.recordId}`
		case 'query:subscribed':
			return `query subscribed ${event.collection}`
		case 'query:invalidated':
			return `query invalidated ${event.queryId}`
		case 'query:executed':
			return `query executed ${event.queryId}`
		case 'query:error':
			return `query error ${event.collection} (${event.phase}): ${event.message}`
		case 'query:patched':
			return `query patched ${event.collection}: ${event.resultCount} rows in ${event.durationMs.toFixed(1)}ms (before commit)`
		case 'store:write-pending':
			// A transaction (`kind: 'transaction'`) is one row for all of its writes (S6a).
			return event.predicted
				? `write shown before commit: ${event.kind} ${(event.collections ?? [event.collection]).join(', ')} (${event.recordIds.length})`
				: `write not shown early: ${event.kind} ${(event.collections ?? [event.collection]).join(', ')} (${event.reason ?? 'not predicted'})`
		case 'store:write-settled':
			return `${event.collections ? 'transaction' : 'write'} ${event.outcome}: ${(event.collections ?? [event.collection]).join(', ')} after ${Math.round(event.pendingMs)}ms pending`
		case 'store:overlay-diverged':
			return `instant update diverged in ${event.collection}: ${event.fields.join(', ')}`
		case 'store:overlay-disabled':
			return `instant updates disabled for ${event.collection} after ${event.divergences} divergences`
		case 'storage:persistence':
			return `storage persistence ${event.state}: ${event.persisted ? 'persisted' : 'best-effort'}`
		case 'connection:quality':
			return `connection ${event.quality}`
		case 'sync:diagnostics':
			return `sync diagnostics ${event.diagnostics.quality}`
		case 'sync:bandwidth':
			return `bandwidth ${event.direction} ${event.bytesPerSecond}B/s`
		case 'sync:initial-sync-progress':
			return `initial sync ${Math.round(event.progress * 100)}%`
		case 'sync:delivery-gap':
			return `delivery gap expected ${event.expectedBase} received ${event.receivedBase}`
		case 'sync:delivery-stalled':
			return `delivery unacknowledged ${event.watermark} → ${event.outstandingMaxDeliverySequence} (${event.repeatCount} repeats)`
		case 'sync:durability-degraded':
			return `local durability degraded after ${event.failedAttempts} failed barriers: ${event.message}`
		case 'sync:durability-restored':
			return 'local durability restored'
		case 'awareness:updated':
			return `awareness ${event.states.size} peers`
		case 'state-machine:transition':
			return `transition ${event.collection} ${event.from} → ${event.to}`
		case 'state-machine:rejected':
			return `transition rejected ${event.collection} ${event.from} → ${event.to}`
		case 'journal:write-failed':
			return `${event.permanent ? 'journal write failed' : 'journal write will retry'} ${event.collection}: ${event.message}`
		case 'journal:discarded':
			return `journal discarded ${event.count} unsent write${event.count === 1 ? '' : 's'} (database deleted)`
		case 'journal:delete-blocked':
			return `journal not deleted (${event.attempts} attempts): ${event.message}`
		case 'journal:write-expired':
			return `journal expired ${event.count} failed write${event.count === 1 ? '' : 's'} (${event.entries.map((entry) => entry.collection).join(', ')})`
		case 'journal:memory-only':
			return `journal memory-only ${event.collection} (${event.reason}), ${event.pending} pending`
		case 'store:persistence-error':
			return `store persistence error ${event.message}`
		case 'store:write-durability':
			return `store write durability ${event.state}: ${event.message}`
		case 'store:quota-exceeded':
			return 'store quota exceeded'
		case 'store:log-integrity':
			return `log integrity: ${event.repaired} repaired, ${event.quarantined} quarantined`
		case 'store:rematerialized':
			return `re-materialized ${event.records} records (${event.mode}), ${event.changedRows} changed`
		case 'store:storage-fallback':
			return `store fallback ${event.from} → ${event.to}`
		case 'store:opfs-unavailable':
			return `store OPFS unavailable (${event.reason}), running in memory`
		case 'store:durability-lost':
			return `store durability lost (${event.reason} during ${event.phase}), writes refused`
		case 'store:db-name-collision':
			return `store db-name collision ${event.dbName}`
		case 'store:storage-blocked':
			return `store ${event.resource} ${event.state === 'waiting' ? 'blocked by another holder' : 'unblocked'}`
		case 'store:storage-migrated':
			return `store migrated ${event.from} → ${event.to}`
		case 'store:storage-evicted':
			return `store storage lost: ${event.lostWrites.count} unsynced write(s) gone`
		case 'offline:meta-changed':
			return `offline readiness metadata ${event.kind}`
		case 'store:schema-ahead':
			return `store refused: database at schema v${event.storedVersion}, code at v${event.codeVersion}`
		case 'store:format-ahead':
			return `store refused: storage format ${event.storedFormat}, code at format ${event.codeFormat}`
		case 'store:build-gate-waiting':
			return `version gate waiting for ${event.waitingFor.length} tab(s) (${event.reason})`
		case 'store:build-unidentified':
			return `build unidentified, schema fingerprint ${event.fingerprint}`
		case 'store:legacy-build-detected':
			return 'tab of a pre-gate build detected'
		case 'store:tab-exclusive':
			return `database held by another tab${event.heldBy ? ` (build ${event.heldBy.build})` : ''}`
		case 'store:tab-coordination-unavailable':
			return 'tab coordination unavailable (no Web Locks)'
		case 'app:build-superseded':
			return `superseded by build ${event.newerBuild} (this tab: ${event.currentBuild})`
		case 'app:before-build-reload':
			return 'reloading into the new build'
		case 'blob:request-retried':
			return `blob chunk ${event.hash.slice(0, 12)} re-sent (attempt ${event.attempt}, ${event.reason})`
		case 'blob:request-failed':
			return `blob chunk ${event.hash.slice(0, 12)} failed ${event.code} after ${event.attempts} attempts (${event.reason})`
		case 'blob:handler-error':
			return `blob ${event.phase === 'ready' ? 'ready' : (event.messageType ?? 'message')} handler threw: ${event.message}`
		case 'replay:completed':
			return `replay ${event.operationsApplied} ops`
	}
}

function timelineColor(type: KoraEvent['type']): string {
	if (type.startsWith('operation:')) return '#22c55e'
	if (type.startsWith('sync:')) return '#a855f7'
	if (type.startsWith('merge:') || type.startsWith('constraint:')) return '#f59e0b'
	if (type.startsWith('query:')) return '#0ea5e9'
	return '#64748b'
}

function extractCausalDependencies(event: KoraEvent): string[] {
	const operation = extractOperation(event)
	return operation?.causalDeps ?? []
}

function extractOperation(event: KoraEvent): Operation | null {
	switch (event.type) {
		case 'operation:created':
		case 'operation:applied':
			return event.operation
		case 'query:invalidated':
			return event.trigger
		default:
			return null
	}
}

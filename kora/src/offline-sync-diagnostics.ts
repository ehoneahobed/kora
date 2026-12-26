import type { SyncDiagnostics } from '@korajs/sync'
import { OFFLINE_SYNC_STATUS } from '@korajs/sync/lite'
import type { KoraConfig } from './types'

/**
 * The diagnostics of an app whose sync engine does not exist (yet): disconnected, nothing
 * pending. Shared by the shell (before the runtime loads) and `app.sync`.
 */
export function offlineSyncDiagnostics(config: KoraConfig): SyncDiagnostics {
	return {
		state: 'disconnected' as const,
		status: OFFLINE_SYNC_STATUS,
		nodeId: '',
		url: config.sync?.url ?? '',
		schemaVersion: config.schema.version,
		lastSyncedAt: null,
		lastSuccessfulPush: null,
		lastSuccessfulPull: null,
		conflicts: 0,
		pendingOperations: 0,
		hasInFlightBatch: false,
		reconnecting: false,
		deliveryWatermark: 0,
		deliveryGapRepeatCount: 0,
		timestamp: Date.now(),
	}
}

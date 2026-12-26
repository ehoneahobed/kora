import type { KoraEventEmitter } from '@korajs/core'
import { ConnectionMonitor, ReconnectionManager, type SyncEngine } from '@korajs/sync'
import { AuthSyncCoordinator } from './auth-sync-coordinator'
import type { InitializeAppResult } from './initialize-app'
import { type SyncStatusBridge, createSyncStatusBridge } from './sync-status-bridge'
import type { KoraConfig } from './types'
import { wireUnassignedWritesPolicy } from './unassigned-writes'

/** Mutable sync runtime state owned by {@link createApp}. */
export interface SyncRuntimeState {
	syncEngine: SyncEngine | null
	syncStatusBridge: SyncStatusBridge | null
	authSyncCoordinator: AuthSyncCoordinator | null
	reconnectionManager: ReconnectionManager | null
	connectionMonitor: ConnectionMonitor | null
	qualityInterval: ReturnType<typeof setInterval> | null
	intentionalDisconnect: boolean
	/**
	 * Something asked for a connection (auto-connect, the app, a sign-in). Until then a
	 * disconnected engine is simply not started yet, and nothing retries.
	 */
	syncWanted?: boolean
	/** Removes the browser `online` listener registered in {@link wireSyncLifecycleAfterReady}. */
	removeOnlineListener: (() => void) | null
	/**
	 * Set when a tab of a newer build superseded this one (version gate): sync stays stopped
	 * and `connect()` / `reconnect()` refuse with `BuildSupersededError`.
	 */
	supersededBy?: import('@korajs/store').BuildSupersededInfo | null
	/**
	 * Start, reconnect and retry attempts the app API started (`connect()`, `reconnect()`,
	 * `retryNow()`, `assignHeld()`): the version gate's sync step waits for them.
	 */
	syncAttempts?: Set<Promise<unknown>>
}

/**
 * Run a sync attempt the version gate's sync step must wait for. After the attempt, a tab
 * superseded meanwhile stops sync again (the engine is destroyed by then; this is a no-op
 * kept for engines that are not).
 */
export function trackSyncAttempt<T>(
	state: SyncRuntimeState,
	attempt: () => Promise<T>,
): Promise<T> {
	const attempts = state.syncAttempts ?? new Set<Promise<unknown>>()
	state.syncAttempts = attempts
	const running = attempt()
	attempts.add(running)
	const settle = (): void => {
		attempts.delete(running)
	}
	running.then(settle, settle)
	return running
}

/**
 * Wires sync status bridge, auth reconnect coordinator, reconnection, and quality monitoring
 * after {@link initializeApp} completes.
 */
export function wireSyncLifecycleAfterReady(
	config: KoraConfig,
	emitter: KoraEventEmitter,
	state: SyncRuntimeState,
	init: InitializeAppResult,
): void {
	state.syncEngine = init.syncEngine

	if (!config.sync) {
		return
	}

	let superviseRetries: (() => void) | null = null

	state.syncStatusBridge = createSyncStatusBridge(emitter, () => state.syncEngine)
	state.syncStatusBridge.refresh()

	if (state.syncEngine && init.authBinding?.subscribe) {
		// A tab superseded by a newer build never reconnects, not even for an auth change.
		state.authSyncCoordinator = new AuthSyncCoordinator(
			() => (state.supersededBy ? null : state.syncEngine),
			init.authBinding,
			() => superviseRetries?.(),
			// disconnect() is the app's decision: signing in or a fresh token does not undo it.
			() => !state.intentionalDisconnect,
		)
		init.authBinding.subscribe(() => {
			state.authSyncCoordinator?.scheduleReconnect()
		})
	}

	if (!state.syncEngine) {
		return
	}

	const syncEngine = state.syncEngine
	if (state.supersededBy) {
		// Superseded while the app was still initializing (the version gate's sync step found
		// no engine yet): this engine never starts.
		state.intentionalDisconnect = true
		void syncEngine.stop().catch(() => undefined)
		return
	}
	wireUnassignedWritesPolicy(
		config,
		emitter,
		() => state.syncEngine,
		() => state.intentionalDisconnect,
	)
	// The backoff resets only after a session has stayed up (streaming) for a while,
	// and a session that drops sooner keeps backing off (SYNC-8).
	syncEngine.onStateChange((engineState) => {
		if (engineState === 'streaming') state.reconnectionManager?.reportConnected()
		else if (engineState === 'disconnected') state.reconnectionManager?.reportDisconnected()
	})
	state.connectionMonitor = new ConnectionMonitor()
	state.reconnectionManager = new ReconnectionManager({
		initialDelay: config.sync.reconnectInterval,
		maxDelay: config.sync.maxReconnectInterval,
	})

	// A staged stream holds its delivery events until the merge commits: the engine reports that
	// traffic here, or the connection would read as offline for the whole replication.
	syncEngine.onActivity(() => state.connectionMonitor?.recordActivity())
	emitter.on('sync:sent', () => state.connectionMonitor?.recordActivity())
	emitter.on('sync:received', () => state.connectionMonitor?.recordActivity())
	emitter.on('sync:acknowledged', () => state.connectionMonitor?.recordActivity())

	emitter.on('sync:connected', () => {
		if (state.qualityInterval !== null) {
			clearInterval(state.qualityInterval)
		}
		state.qualityInterval = setInterval(() => {
			if (state.connectionMonitor) {
				emitter.emit({
					type: 'connection:quality',
					quality: state.connectionMonitor.getQuality(),
				})
			}
		}, 5000)
	})

	emitter.on('sync:disconnected', () => {
		state.connectionMonitor?.reset()
		if (state.qualityInterval !== null) {
			clearInterval(state.qualityInterval)
			state.qualityInterval = null
		}
	})

	const browserGlobal = globalThis as typeof globalThis & {
		addEventListener?: (type: string, listener: () => void) => void
		removeEventListener?: (type: string, listener: () => void) => void
	}
	if (typeof browserGlobal.addEventListener === 'function') {
		const onOnline = (): void => {
			if (state.intentionalDisconnect || config.sync?.autoReconnect === false) {
				return
			}
			state.reconnectionManager?.reset()
			state.reconnectionManager?.wake()
			void syncEngine.retryNow().catch(() => {
				// The line is not back after all: the supervisor retries.
			})
		}
		browserGlobal.addEventListener('online', onOnline)
		state.removeOnlineListener = (): void => {
			browserGlobal.removeEventListener?.('online', onOnline)
		}
	}

	emitter.on('sync:schema-mismatch', () => {
		state.reconnectionManager?.stop()
		state.intentionalDisconnect = true
	})

	if (config.sync.autoReconnect !== false) {
		superviseRetries = superviseReconnection(state, syncEngine, () => {
			// Only an auth event can end this wait, and the binding will report it.
			const coordinator = state.authSyncCoordinator
			if (!coordinator) return false
			return coordinator.awaitsCredentials() || syncEngine.getStatus().status === 'auth-required'
		})
	}

	if (config.sync.autoConnect === true) {
		state.syncWanted = true
		void syncEngine.start().catch(() => {
			// Errors surface via sync:disconnected / sync events; avoid unhandled rejection.
		})
	}
}

/**
 * Keeps one promise: while sync is wanted, the engine is connected, on its way there, or a
 * retry is scheduled. It looks at the engine's state whenever that changes and whenever an
 * attempt ends, instead of waiting for a `sync:disconnected` event: an attempt can fail
 * before there was a connection to lose, and then no event comes.
 *
 * Exceptions, where trying again cannot help until somebody acts: the app disconnected, the
 * schema versions do not match, the encryption keyring is locked, or the person must sign
 * in. Each has its own way back (`connect()`, `unlock()`, an auth event).
 *
 * @returns Look again now; for a condition the engine does not report.
 */
function superviseReconnection(
	state: SyncRuntimeState,
	engine: SyncEngine,
	awaitsCredentials: () => boolean,
): () => void {
	const down = (): boolean => {
		const current = engine.getState()
		return current === 'disconnected' || current === 'error'
	}
	const mayRetry = (): boolean =>
		state.syncWanted === true &&
		!state.intentionalDisconnect &&
		!state.supersededBy &&
		!engine.isSchemaBlocked() &&
		!engine.isEncryptionLocked() &&
		!engine.isAuthRejected() &&
		!awaitsCredentials()

	const attempt = async (): Promise<boolean> => {
		if (!mayRetry()) return true
		// Never restart a session that something else already started.
		if (down()) {
			try {
				await engine.start()
			} catch {
				return false
			}
			if (!mayRetry()) return true
		}
		// Success means the session reached streaming, not that the handshake was sent: a
		// server that accepts and then drops sessions must not reset the backoff (SYNC-8).
		return waitForStreaming(engine)
	}

	const check = (): void => {
		const manager = state.reconnectionManager
		if (!manager || !down() || !mayRetry()) return
		// The end of the transition brings us back here.
		if (engine.isTransitioning() || state.authSyncCoordinator?.isRunning()) return
		// The server asked this device to reconnect for a new scope: that is not a failure, so
		// the attempt counter starts over instead of backing off.
		if (engine.takeReconnectWithoutBackoff()) manager.reset()
		// A drop while an attempt is in flight makes that attempt count as failed, so the
		// running loop retries instead of exiting (NEW-SYNC-2).
		if (manager.requestRetry()) return

		engine.setReconnecting(true)
		void manager.start(attempt).then(() => {
			// A run stopped and replaced meanwhile has nothing more to say.
			if (manager.isRunning()) return
			engine.setReconnecting(false)
			check()
		})
	}

	engine.onStateChange((next) => {
		if (next === 'connecting') state.syncWanted = true
		check()
	})
	engine.onAttemptSettled(check)
	return check
}

/**
 * Resolve true once the engine reaches `streaming`, false as soon as it falls back to
 * `disconnected` or `error` first. A slow initial sync (minutes on 2G) is not a
 * failure: it resolves when that sync completes or the connection drops.
 */
function waitForStreaming(syncEngine: SyncEngine): Promise<boolean> {
	return new Promise<boolean>((resolve) => {
		const current = syncEngine.getState()
		if (current === 'streaming') {
			resolve(true)
			return
		}
		if (current === 'disconnected' || current === 'error') {
			resolve(false)
			return
		}
		const unsubscribe = syncEngine.onStateChange((next) => {
			if (next === 'streaming' || next === 'disconnected' || next === 'error') {
				unsubscribe()
				resolve(next === 'streaming')
			}
		})
	})
}

/**
 * Stops timers and managers during {@link KoraApp.close}.
 */
export function teardownSyncLifecycle(state: SyncRuntimeState): void {
	if (state.qualityInterval !== null) {
		clearInterval(state.qualityInterval)
		state.qualityInterval = null
	}
	state.reconnectionManager?.stop()
	state.syncStatusBridge?.destroy()
	state.syncStatusBridge = null
	state.authSyncCoordinator?.destroy()
	state.authSyncCoordinator = null
	state.removeOnlineListener?.()
	state.removeOnlineListener = null
}

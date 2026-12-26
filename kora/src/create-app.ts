import {
	KoraError,
	OFFLINE_STATUS_OPENING,
	OFFLINE_STATUS_SERVER_RENDER,
	OFFLINE_STATUS_UNKNOWN,
	type SchemaInput,
} from '@korajs/core/lite'
import {
	AppNotReadyError,
	AppOpenFailedError,
	SimpleEventEmitter,
	currentWriteObserver,
	runWithWriteObserver,
} from '@korajs/core/lite'
import type { Store } from '@korajs/store'
import { QueryStoreCache } from '@korajs/store/lite'
import type { SyncStatusInfo } from '@korajs/sync'
import { OFFLINE_SYNC_STATUS } from '@korajs/sync/lite'
import { createCollectionAccessor } from './collection-accessor'
import { CONFIG_VALIDATOR_SLOT, type ConfigValidatorSlot } from './config-validator-slot'
import { namespacedDbName } from './db-name'
import { applyDescriptor } from './deferred-query'
import { type EarlyRead, createEarlyRead } from './early-read'
import { LateSubscriptions, onlyChanges } from './late-subscriptions'
import { offlineSyncDiagnostics } from './offline-sync-diagnostics'
import { PreReadyWriteQueue } from './pre-ready-writes'
import { hasCompletedReplica } from './replica-marker'
import { ServerRenderingAppError, isServerRenderingInert } from './ssr'
import type { InternalStorageWritesApi } from './storage-accessor'
import type {
	EncryptionControl,
	KoraApp,
	KoraConfig,
	OfflineApi,
	StorageApi,
	StoreInfo,
	SyncControl,
	TypedKoraApp,
	TypedKoraConfig,
} from './types'
import { wireSyncEventForwarding } from './wire-sync-event-forwarding'
import { publishWritesSignal } from './writes-signal'

/**
 * Creates a new Kora application instance.
 *
 * Returns the app's shell at once: collection accessors, `ready`, events and the sync,
 * offline, storage and encryption controls. The runtime behind them (the local store, the
 * sync engine, SQLite, offline readiness) is a separate chunk that loads with a dynamic
 * `import()` right after the first paint, so it is not part of the JavaScript the first
 * paint waits for. Everything the shell offers before then either works from the schema
 * alone (collections, deferred queries, queued hook writes) or reports the state of an
 * app that is not open yet, and everything behind `await app.ready` is as it always was.
 *
 * Collection accessors are always available through `app.collections`. Non-reserved names
 * also retain the convenient direct form (for example, `app.todos`). A collection named
 * after a framework property (`ready`, `events`, `sync`, `storage`, ... see
 * `RESERVED_APP_PROPERTIES`) is only reachable as `app.collections.<name>`; createApp
 * warns about it in development.
 *
 * Reading `app.ready` starts loading the runtime at once (a framework provider does it
 * after its first render); so does anything else that needs it. During a server render (no
 * `window`, see {@link KoraConfig.ssr}) the app is inert: it loads nothing, opens no
 * storage and starts no sync, and `app.ready` rejects with `ServerRenderingAppError`
 * (handled, so it never surfaces as an unhandled rejection).
 */
export function createApp<const S extends SchemaInput>(config: TypedKoraConfig<S>): TypedKoraApp<S>
export function createApp(config: KoraConfig): KoraApp
export function createApp<const S extends SchemaInput>(
	config: TypedKoraConfig<S> | KoraConfig,
): TypedKoraApp<S> | KoraApp {
	// Development: a bad option throws here. Production: the runtime validates and rejects `ready`.
	;(globalThis as ConfigValidatorSlot)[CONFIG_VALIDATOR_SLOT]?.(config as never)

	const emitter = new SimpleEventEmitter()
	if (config.onSyncEvent) {
		wireSyncEventForwarding(emitter, config.onSyncEvent)
	}

	// DX-6: a module-scope createApp evaluated by a server renderer must not open a
	// database (or start sync) in the server process.
	const inert = isServerRenderingInert(config)
	const baseName = config.store?.name ?? 'kora-db'
	const queryStoreCache = new QueryStoreCache(baseName)
	const authClient = config.sync?.authClient
	const queue = new PreReadyWriteQueue({
		dbName: baseName,
		...(authClient?.resolveUserId || authClient?.resolveSyncState
			? {
					// `loading` is not "signed out": an entry must not be attributed to nobody while the
					// session is still being restored.
					resolveOwner: async () => {
						if (authClient.resolveSyncState) {
							const state = await authClient.resolveSyncState()
							if (state.state === 'loading') return { loading: true as const }
							return state.state === 'authenticated' ? state.userId : null
						}
						return authClient.resolveUserId?.()
					},
				}
			: {}),
		...(inert ? { journal: null, locks: null } : {}),
		// The journal keeps arguments as given, before the store's at-rest transform (secret
		// fields) or end-to-end encryption could run, so those collections stay in memory only.
		journalBlock: (collection) => {
			if (config.sync?.encryption?.enabled === true) return 'encryption'
			const fields = Object.values(config.schema?.collections?.[collection]?.fields ?? {})
			return fields.some((field) => field.kind === 'secret') ? 'secret-field' : null
		},
		namespacedByUser: config.store?.namespaceByAuthUser === true,
		openedFor: () =>
			config.store?.namespaceByAuthUser === true && runtime
				? runtime.storeInfo().authUserId
				: undefined,
		emit: (event) => emitter.emit(event),
	})

	// The runtime app, once its chunk has loaded and created it; `opened` flips when its
	// `ready` resolved, which is also when the writes queued before are applied.
	let runtime: KoraApp | null = null
	// Read-only set before the runtime exists (applied when it is created).
	let pendingReadOnly: string | null = null
	let opened = false
	let closed = false
	let started: Promise<void> | null = null
	let stopAuthWatch: (() => void) | null = null
	let stopQueueWatch: (() => void) | null = null
	let stopJournalPolicy: (() => void) | null = null
	let stopReplicaWatch: (() => void) | null = null
	const earlyQueries = new Set<import('@korajs/store').QueryDescriptor>()
	let releaseEarlyQueries: (() => void) | null = null
	/**
	 * Withdraw the sync subsets registered for subscriptions that waited for the store, once
	 * every one of them holds its own: the sync view never loses a subset in between, which
	 * would change it twice and reconnect a handshake that is already under way.
	 */
	const maybeReleaseEarlyQueries = (): void => {
		if (!opened || earlyQueries.size > 0 || !releaseEarlyQueries) return
		const release = releaseEarlyQueries
		releaseEarlyQueries = null
		// A closed app has no sync view left to change.
		if (!closed) release()
	}
	let publicReady: Promise<void> | null = null
	// Settles when the runtime opened (or failed to). Waiting on it does not ask for the
	// runtime; the first-paint scheduler, a provider or a call that needs it does.
	let settleOpen: { resolve: () => void; reject: (error: unknown) => void } = {
		resolve: () => {},
		reject: () => {},
	}
	const runtimeOpen = new Promise<void>((resolve, reject) => {
		settleOpen = { resolve, reject }
	})
	// The error reaches callers through `app.ready` and the calls that await the runtime.
	let openFailed = false
	runtimeOpen.catch(() => {})
	const inertFailure: Promise<void> | null = inert ? inertReady() : null
	inertFailure?.catch(() => {})
	// `connect()` before the runtime exists is remembered: the socket opens while the store does.
	let connectRequested = config.sync?.autoConnect === true
	const notices: LateSubscriptions[] = []

	// A dropped request or a stale chunk after a deploy fails the dynamic import. A browser keeps
	// the failure for that URL, so importing it again cannot succeed: the one recovery is a fresh
	// page load (guarded to once, like `vite:preloadError` handlers), which fetches it again. When
	// that already happened, or there is no page to reload, `ready` ends with a typed error.
	let abortReload: (() => void) | null = null
	const runtimeLoadFailed = (error: unknown): KoraError =>
		new KoraError(
			'The Kora runtime could not be loaded. Reload the page; if it keeps failing, the app was redeployed and this tab holds files from the old build.',
			'RUNTIME_LOAD_FAILED',
			{ cause: error instanceof Error ? error.message : String(error) },
		)
	const loadRuntimeModule = async (): Promise<typeof import('./runtime-app')> => {
		try {
			return await import('./runtime-app')
		} catch (error) {
			if (closed) throw runtimeLoadFailed(error)
			// Offline, the chunk failed because there is no network, not because the deploy changed,
			// and a reload cannot fetch it: it would only replace the page the person is using with
			// one that cannot load its data. Wait for the connection, then reload once as usual.
			// `ready` stays pending meanwhile; writes made before it are journaled and applied when
			// the store opens.
			if (isOffline()) {
				return new Promise<never>((_, reject) => {
					const onOnline = (): void => {
						window.removeEventListener('online', onOnline)
						if (closed) return
						if (reloadOnceForChunk('runtime')) {
							// The page is going away; closing meanwhile still ends the pending load.
							abortReload = () => reject(new KoraError('The app was closed.', 'APP_CLOSED'))
						} else {
							reject(runtimeLoadFailed(error))
						}
					}
					window.addEventListener('online', onOnline)
					abortReload = () => {
						window.removeEventListener('online', onOnline)
						reject(new KoraError('The app was closed.', 'APP_CLOSED'))
					}
				})
			}
			if (reloadOnceForChunk('runtime')) {
				// The page is going away; `ready` stays pending until it does (or the app is closed).
				return new Promise<never>((_, reject) => {
					abortReload = () => reject(new KoraError('The app was closed.', 'APP_CLOSED'))
				})
			}
			throw runtimeLoadFailed(error)
		}
	}

	const start = (): Promise<void> => {
		if (inertFailure) return inertFailure
		if (started) return started
		const attempt = (async () => {
			if (closed) throw new KoraError('The app was closed before it opened.', 'APP_CLOSED')
			// Production builds do not validate at `createApp` (the validator is not registered):
			// the same checks run here, from their own chunk, and a bad option ends `ready` with
			// the error naming it. Development already threw it at the call. The two chunks load
			// at the same time (one after the other cost a second round trip on every start).
			const needsValidation = !(globalThis as ConfigValidatorSlot)[CONFIG_VALIDATOR_SLOT]
			const validation = needsValidation ? import('./validate-config') : null
			// Settled on its own so a failed validator chunk is reported after the runtime's own
			// failure handling, not as an unhandled rejection.
			validation?.catch(() => undefined)
			const { createRuntimeApp } = await loadRuntimeModule()
			if (validation) {
				const { validateCreateAppConfig } = await validation
				validateCreateAppConfig(config)
			}
			if (closed) throw new KoraError('The app was closed before it opened.', 'APP_CLOSED')
			// A read-through read still waiting for its answer goes first: the store's chunks
			// would share a slow link with it (S0 P7). Writes made meanwhile are journaled.
			if (reading) await (await reading.answers.catch(() => null))?.readsIdle(READ_YIELD_MAX_MS)
			if (closed) throw new KoraError('The app was closed before it opened.', 'APP_CLOSED')
			// Read the write journal while the store opens, so recovery before `ready` is free
			// when it is empty.
			queue.scan()
			runtime = createRuntimeApp(config, emitter, {
				queryStoreCache,
				warmTransport: () => connectRequested,
				applyPreReadyWrites: (store) => queue.apply(store),
				earlyQueries: {
					descriptors: () => [...earlyQueries],
					hold: (release) => {
						releaseEarlyQueries = release
					},
				},
			})
			runtime.setReadOnly(pendingReadOnly)
			for (const subscriptions of notices) subscriptions.flush()
			await runtime.ready
			opened = true
			// Answers shown before the open become seeds as soon as the store can take them, whoever
			// asked for it to open (a subscription waiting for its first answer seeds them itself).
			void seedHeldAnswers()
			if (config.sync?.firstVisit?.readThrough === true && runtime) {
				const openedApp = runtime
				const control = openedApp.sync
				void import('./replica-marker-watch')
					.then((m) => {
						if (closed) return
						stopReplicaWatch = m.watchCompletedReplica({
							dbName: openedApp.storeInfo().databaseName,
							loadMarks: () => openedApp.getStore().loadOfflineMarks(),
							...(control
								? { subscribeStatus: (listener) => control.subscribeStatus(listener) }
								: {}),
						})
					})
					// Advisory: without the record the next visit reads through, as a first visit does.
					.catch(() => {})
			}
			if (config.sync?.unassignedWrites === 'assign-to-first-user') {
				void import('./pre-ready-recovery')
					.then((m) => {
						if (!closed) stopJournalPolicy = m.assignJournalOnConnect(emitter, queue)
					})
					.catch((error: unknown) => {
						console.error('[kora] Could not load the unassigned-writes policy:', error)
					})
			}
			// A user who signs out or is replaced takes the failed writes kept for them along, and
			// entries still waiting for their owner learn it. The first answer is the baseline.
			if (authClient?.resolveUserId) {
				const note = (): void => {
					void authClient.resolveUserId?.().then(
						(user) => queue.noteSignedInUser(user ?? null),
						() => {},
					)
				}
				if (authClient.subscribe) stopAuthWatch = authClient.subscribe(note)
				note()
			}
			// What a listener reads has just changed from the placeholder to the real value
			// (sync status, offline status, encryption status), and nothing else will tell a
			// subscriber that already read the placeholder: tell it once.
			for (const subscriptions of notices) subscriptions.flush(true)
			maybeReleaseEarlyQueries()
		})()
		started = attempt
		attempt.then(settleOpen.resolve, (error: unknown) => {
			// The queued writes learn the store did not open; whoever reads `ready` sees the error.
			void queue.fail(error)
			openFailed = true
			settleOpen.reject(error)
			// A badge that read the opening placeholder learns the store will not open.
			for (const subscriptions of notices) subscriptions.flush(true)
		})
		return attempt
	}

	// Settled when the first read-through answer reached the screen, or after the wait.
	let answerSeen: () => void = () => {}
	const firstAnswer = new Promise<void>((resolve) => {
		answerSeen = resolve
	})

	/** Start loading the runtime after the browser had a chance to paint. */
	if (!inert) {
		if (typeof window !== 'undefined' && typeof document !== 'undefined') {
			afterFirstPaint(() => {
				// With read-through the first screen is answered over the network: loading the
				// runtime (a few hundred KiB) in parallel would delay that answer on a slow link
				// (S0 P9), so it starts once the answer is in. Anything that needs the store
				// sooner starts it itself (whenOpen), and a screen that asks nothing waits at
				// most FIRST_ANSWER_WAIT_MS.
				if (closed) return
				void firstAnswer.then(() => (closed ? undefined : start().catch(() => {})))
			})
		} else {
			// No paint to wait for (a Node program, a worker): open at once, like before.
			void start().catch(() => {})
		}
	}

	const whenOpen = (): Promise<void> => {
		// Someone needs the store now (ready, a write): the wait for the first answer ends.
		answerSeen()
		const opening = start()
		opening.catch(() => {})
		return opening
	}
	// Whether the store holds the whole sync scope. A local-only app always does; a syncing app
	// does once its first data is in (the same moment the first-data signal announces).
	let localComplete = config.sync === undefined
	let completeListeners: Array<(complete: boolean) => void> = []
	const markLocalComplete = (): void => {
		localComplete = true
		for (const listener of completeListeners) listener(true)
		completeListeners = []
	}
	const getStore = (): Store | null => (opened && runtime ? runtime.getStore() : null)
	const reading = !inert ? loadPreReadyAnswers(config) : null
	const answers = reading?.answers ?? null
	// Only a browser has a link worth sparing: elsewhere (a Node program, a worker) the store
	// opens at once and nothing waits for an answer.
	if (answers === null || typeof window === 'undefined' || typeof document === 'undefined') {
		answerSeen()
	} else {
		setTimeout(answerSeen, FIRST_ANSWER_WAIT_MS)
		// A device that will not read through has no answer to wait for.
		answers.then(
			(loaded) => {
				if (loaded === null) answerSeen()
			},
			() => answerSeen(),
		)
	}
	// Answers delivered from memory, waiting to become seeds. They are seeded before any
	// subscription attaches to the store, so its first result is the answer on screen (5.5).
	let anyHeld = false
	const seedHeldAnswers = async (): Promise<void> => {
		const store = getStore()
		if (store === null || !anyHeld || answers === null) return
		// The seeding code travels with the answers, not with the first paint.
		const loaded = await answers.catch(() => null)
		await loaded?.seedHeld(store, (code, message) =>
			emitter.emit({
				type: 'store:persistence-error',
				dbName: config.store?.name ?? 'kora-db',
				message,
				code,
			}),
		)
	}
	const host = {
		getStore,
		queue,
		readOnlyReason: (): string | null => (runtime ? runtime.readOnlyReason() : pendingReadOnly),
		// A subscription asks for the store at once; with read-through it waits for the first
		// answer (or the wait's end) so the runtime does not compete with it for the link.
		whenReady: (): Promise<void> => firstAnswer.then(whenOpen).then(seedHeldAnswers),
		preReady(
			descriptor: import('@korajs/store').QueryDescriptor,
			deliver: (records: import('@korajs/store').CollectionRecord[]) => void,
		) {
			if (answers === null) return null
			// Sent now, before the answers chunk arrives; its client takes the response over.
			reading?.early.ask(descriptor)
			let detach: (() => void) | undefined
			let gone = false
			void answers.then((loaded) => {
				if (gone || loaded === null) return
				detach = loaded.attach(descriptor, deliver, {
					queue,
					isOpen: () => opened,
					held() {
						anyHeld = true
						// Past the open the subscription already has the store's result, but the
						// seeds still fill in what the store has not received yet.
						if (opened) void seedHeldAnswers()
					},
					// The first screen is answered: the runtime may load now.
					answered: answerSeen,
				})
			})
			return () => {
				gone = true
				detach?.()
			}
		},
		watchComplete(report: (complete: boolean) => void): () => void {
			report(localComplete)
			if (!localComplete) completeListeners.push(report)
			return () => {
				completeListeners = completeListeners.filter((other) => other !== report)
			}
		},
		trackEarly(descriptor: import('@korajs/store').QueryDescriptor) {
			earlyQueries.add(descriptor)
			return () => {
				earlyQueries.delete(descriptor)
				maybeReleaseEarlyQueries()
			}
		},
		resolve(descriptor: import('@korajs/store').QueryDescriptor) {
			const store = getStore()
			if (!store) return null
			return applyDescriptor(
				store.collection(descriptor.collection).where(descriptor.where),
				descriptor,
			)
		},
	}

	const collections: Record<string, ReturnType<typeof createCollectionAccessor>> = Object.create(
		null,
	)
	for (const collectionName of Object.keys(config.schema?.collections ?? {})) {
		Object.defineProperty(collections, collectionName, {
			get() {
				return createCollectionAccessor(collectionName, host)
			},
			enumerable: true,
			configurable: false,
		})
	}
	Object.freeze(collections)

	/** `await ready` for a call that needs the runtime now, then the runtime app. */
	const rt = async (): Promise<KoraApp> => {
		await firstAnswer
		await whenOpen()
		if (!runtime)
			throw new AppOpenFailedError('The Kora runtime is not available: the store did not open.')
		return runtime
	}

	/**
	 * Run `call` on the runtime app. Once the store is open it runs in the caller's own turn,
	 * so the write observer a mutation hook installed is still current; before that, the
	 * observer is captured and restored around the delayed call.
	 */
	const withRuntime = <T>(call: (app: KoraApp) => Promise<T>): Promise<T> => {
		if (opened && runtime) return call(runtime)
		const observer = currentWriteObserver()
		return rt().then((app) => runWithWriteObserver(observer, () => call(app)))
	}

	const isJournalNode = (nodeId: string): boolean => nodeId.startsWith('journal:')
	const sync = config.sync ? createSyncFacade() : null
	const encryption = createEncryptionFacade()
	// Before the runtime exists: a server render holds nothing, a store still opening is making
	// progress, and one that failed to open is not ready (the `ready` error says why).
	const currentOfflineStatus = (): typeof OFFLINE_STATUS_UNKNOWN =>
		runtime
			? runtime.offline.status()
			: inert
				? OFFLINE_STATUS_SERVER_RENDER
				: openFailed
					? OFFLINE_STATUS_UNKNOWN
					: OFFLINE_STATUS_OPENING

	const offline = createOfflineFacade()
	const storage = createStorageFacade()

	function createSyncFacade(): SyncControl {
		const statusListeners = new LateSubscriptions()
		notices.push(statusListeners)
		// Writes made before the store opened show up as pending while they wait in memory, and as
		// held writes when they wait for their owner (the held-writes contract: assignHeld /
		// discardHeld / heldNodes). The merged object is reused until something changes.
		let memo: {
			base: SyncStatusInfo
			size: number
			held: readonly unknown[]
			out: SyncStatusInfo
		} | null = null
		const withJournal = (base: SyncStatusInfo): SyncStatusInfo => {
			const size = queue.size
			const held = queue.heldNodes
			if (size === 0 && held.length === 0) return base
			if (memo && memo.base === base && memo.size === size && memo.held === held) return memo.out
			const heldCount = held.reduce((total, node) => total + node.operationCount, 0)
			const out = Object.freeze({
				...base,
				pendingOperations: base.pendingOperations + size,
				heldOperations: (base.heldOperations ?? 0) + heldCount,
				heldNodes: [...(base.heldNodes ?? []), ...held],
			}) as SyncStatusInfo
			memo = { base, size, held, out }
			return out
		}
		const status = (): SyncStatusInfo =>
			withJournal(opened && runtime?.sync ? runtime.sync.status : OFFLINE_SYNC_STATUS)
		stopQueueWatch = queue.onChange(() => statusListeners.flush(true))
		// The calls that start and stop sync wait for the runtime in different ways. They must
		// still reach it in the order they were made, or a connect() right after a disconnect()
		// would overtake it and the app would stay offline.
		let lastTurn: Promise<unknown> = Promise.resolve()
		const inOrder = (
			whenReady: Promise<unknown>,
			call: (control: SyncControl) => Promise<void>,
		): Promise<void> => {
			const turn = Promise.all([whenReady, lastTurn])
			lastTurn = turn.catch(() => undefined)
			return turn.then(() => call(runtime?.sync ?? throwNoSync()))
		}
		const control: SyncControl = {
			get status() {
				return status()
			},
			getStatus: () =>
				withJournal(opened && runtime?.sync ? runtime.sync.getStatus() : OFFLINE_SYNC_STATUS),
			subscribeStatus: (listener) => {
				const changes = onlyChanges(listener)
				return statusListeners.add(
					() => changes(status()),
					() =>
						opened && runtime?.sync
							? runtime.sync.subscribeStatus((next) => changes(withJournal(next)))
							: null,
				)
			},
			async connect() {
				connectRequested = true
				// Waits for the runtime without asking for it: it loads after the first paint, and
				// the socket opens while its store does.
				await inOrder(inertFailure ?? runtimeOpen, (sync) => sync.connect())
			},
			async disconnect() {
				connectRequested = false
				await inOrder(rt(), (sync) => sync.disconnect())
			},
			async reconnect() {
				await inOrder(rt(), (sync) => sync.reconnect())
			},
			async setQuerySubsets(subsets) {
				await (await rt()).sync?.setQuerySubsets(subsets)
			},
			async waitForSettled(options) {
				const app = await rt()
				if (!app.sync) throwNoSync()
				return app.sync.waitForSettled(options)
			},
			async retryNow() {
				await inOrder(rt(), (sync) => sync.retryNow())
			},
			clearSchemaBlock() {
				runtime?.sync?.clearSchemaBlock()
			},
			exportDiagnostics() {
				if (runtime?.sync) return runtime.sync.exportDiagnostics()
				return offlineSyncDiagnostics(config)
			},
			async getRejectedOperations() {
				return (await (await rt()).sync?.getRejectedOperations()) ?? []
			},
			async clearRejectedOperations(operationIds) {
				await (await rt()).sync?.clearRejectedOperations(operationIds)
			},
			async getHeldOperations() {
				const engineHeld = (await (await rt()).sync?.getHeldOperations()) ?? []
				return [...engineHeld, ...queue.heldNodes.map((node) => ({ ...node }))]
			},
			async assignHeld(nodeId, to) {
				const app = await rt()
				if (!app.sync) throwNoSync()
				if (isJournalNode(nodeId)) return queue.assignHeld(nodeId, to)
				await app.sync.assignHeld(nodeId, to)
			},
			async discardHeld(nodeId) {
				const app = await rt()
				if (!app.sync) throwNoSync()
				if (isJournalNode(nodeId)) return queue.discardHeld(nodeId)
				return app.sync.discardHeld(nodeId)
			},
		}
		return control
	}

	function createEncryptionFacade(): EncryptionControl | null {
		const enabled = config.sync?.encryption?.enabled === true
		if (!enabled) return null
		const listeners = new LateSubscriptions()
		notices.push(listeners)
		const keyringName = config.sync?.encryption?.keyring ?? 'default'
		const lockedStatus: ReturnType<EncryptionControl['getStatus']> = {
			state: 'locked',
			keyring: keyringName,
			keyVersion: null,
			keyId: null,
			availableVersions: [],
			cache: 'none',
			message: 'The app is still opening.',
		}
		const via = async <T>(call: (control: EncryptionControl) => Promise<T>): Promise<T> => {
			const app = await rt()
			if (!app.encryption) throw new KoraError('Encryption is not enabled.', 'ENCRYPTION_DISABLED')
			return call(app.encryption)
		}
		return {
			getStatus: () => runtime?.encryption?.getStatus() ?? lockedStatus,
			onStatusChange: (listener) => {
				const changes = onlyChanges(listener)
				return listeners.add(
					() => changes(runtime?.encryption?.getStatus() ?? lockedStatus),
					() => runtime?.encryption?.onStatusChange(changes) ?? null,
				)
			},
			unlock: (passphrase) => via((control) => control.unlock(passphrase)),
			lock: () => via((control) => control.lock()),
			rotateKey: () => via((control) => control.rotateKey()),
			changePassphrase: (newPassphrase, options) =>
				via((control) => control.changePassphrase(newPassphrase, options)),
			enableRecovery: () => via((control) => control.enableRecovery()),
			recover: (recoveryKey, newPassphrase) =>
				via((control) => control.recover(recoveryKey, newPassphrase)),
			startNewKeyring: () => via((control) => control.startNewKeyring()),
		}
	}

	function createOfflineFacade(): OfflineApi {
		const listeners = new LateSubscriptions()
		notices.push(listeners)
		return {
			status: currentOfflineStatus,
			subscribe: (listener) => {
				const changes = onlyChanges(listener)
				return listeners.add(
					() => changes(currentOfflineStatus()),
					() => runtime?.offline.subscribe(changes) ?? null,
				)
			},
			async acknowledgeEviction() {
				await (await rt()).offline.acknowledgeEviction()
			},
			async keep(query, options) {
				return (await rt()).offline.keep(query, options)
			},
			async release(handle) {
				await (await rt()).offline.release(handle)
			},
			async hold(query, options) {
				return (await rt()).offline.hold(query, options)
			},
			list: () => runtime?.offline.list() ?? [],
		}
	}

	function createStorageFacade(): StorageApi {
		const writeListeners = new LateSubscriptions()
		const rollbackListeners = new LateSubscriptions()
		notices.push(writeListeners, rollbackListeners)
		const internalWrites = (): InternalStorageWritesApi | null =>
			(runtime?.storage.writes as InternalStorageWritesApi | undefined) ?? null
		const writes: InternalStorageWritesApi = {
			status: () => runtime?.storage.writes.status() ?? { state: 'durable' },
			subscribe: (callback) =>
				writeListeners.add(null, () => runtime?.storage.writes.subscribe(callback) ?? null),
			// The instant-updates extras (see InternalStorageWritesApi) read through to the
			// runtime once it exists; before it there is nothing pending to roll back.
			get pending(): number {
				return internalWrites()?.pending ?? 0
			},
			onRollback: (callback) =>
				rollbackListeners.add(null, () => internalWrites()?.onRollback(callback) ?? null),
		}
		return {
			writes,
			get evicted() {
				return runtime?.storage.evicted ?? null
			},
			persistence: {
				status: () =>
					runtime?.storage.persistence.status() ?? {
						state: 'unknown',
						persisted: false,
						requested: false,
					},
				// Straight through once the runtime exists, so the request starts in the caller's turn.
				request: () =>
					runtime
						? runtime.storage.persistence.request()
						: rt().then((app) => app.storage.persistence.request()),
			},
			listDatabases: async () => (await rt()).storage.listDatabases(),
			deleteDatabase: async (name, options) => {
				const deleted = await (await rt()).storage.deleteDatabase(name, options)
				// The journal holds plaintext writes meant for the database that was just wiped.
				if (deleted && (name === baseName || name.startsWith(`${baseName}__user_`))) {
					await queue.discardJournal(name)
				}
				return deleted
			},
		}
	}

	let currentStoreInfo: StoreInfo = {
		baseName,
		databaseName: '',
		authUserId: null,
		persistence: config.store?.adapter ?? 'sqlite-wasm',
		durable: false,
		isolationState: 'closed',
	}

	const app: KoraApp = {
		get ready(): Promise<void> {
			// Reading `ready` is a request to open: a provider does it after its first render.
			if (!publicReady) {
				// The caller that reads `ready` owns a real failure, exactly as with the full app. An
				// app closed before it opened has nobody left to tell, so `ready` settles quietly.
				// A browser app answering its first screen over the network lets that answer go first.
				publicReady = firstAnswer.then(start).then(
					() => undefined,
					(error: unknown) => {
						if (closed && error instanceof KoraError && error.code === 'APP_CLOSED') return
						throw error
					},
				)
			}
			return publicReady
		},
		events: emitter,
		on: emitter.on.bind(emitter),
		collections,
		schema: config.schema,
		sync,
		encryption,
		sequences: {
			next: (name, sequenceConfig) =>
				withRuntime((app) => app.sequences.next(name, sequenceConfig)),
			current: async (name, sequenceConfig) => (await rt()).sequences.current(name, sequenceConfig),
			reset: (name, sequenceConfig) =>
				withRuntime((app) => app.sequences.reset(name, sequenceConfig)),
		},
		blobs: {
			get store() {
				if (!runtime) {
					throw new AppNotReadyError(
						'Blob subsystem not initialized. Await app.ready before using app.blobs.',
					)
				}
				return runtime.blobs.store
			},
			put: (bytes, metadata) => withRuntime((app) => app.blobs.put(bytes, metadata)),
			get: async (hash) => (await rt()).blobs.get(hash),
			has: async (hash) => (await rt()).blobs.has(hash),
			delete: (hash) => withRuntime((app) => app.blobs.delete(hash)),
			pull: async (manifest) => (await rt()).blobs.pull(manifest),
			gc: async (gcOptions) => (await rt()).blobs.gc(gcOptions),
		},
		storage,
		offline,
		getStore(): Store {
			if (!opened || !runtime) {
				throw new AppNotReadyError(
					'Store not initialized. Await app.ready before accessing the store.',
				)
			}
			return runtime.getStore()
		},
		getSyncEngine() {
			return runtime?.getSyncEngine() ?? null
		},
		getQueryStoreCache() {
			return queryStoreCache
		},
		storeInfo(): StoreInfo {
			return runtime ? runtime.storeInfo() : { ...currentStoreInfo }
		},
		setReadOnly(reason) {
			pendingReadOnly = reason && reason.trim() !== '' ? reason : null
			runtime?.setReadOnly(pendingReadOnly)
		},
		readOnlyReason() {
			return runtime ? runtime.readOnlyReason() : pendingReadOnly
		},
		transaction: (fn) => withRuntime((app) => app.transaction(fn)),
		mutation: (name, fn) => withRuntime((app) => app.mutation(name, fn)),
		// Synchronous through the runtime once it exists: `app:before-build-reload` listeners
		// must run before this call returns.
		reloadForNewBuild: () =>
			runtime ? runtime.reloadForNewBuild() : rt().then((app) => app.reloadForNewBuild()),
		async close() {
			closed = true
			abortReload?.()
			stopAuthWatch?.()
			stopQueueWatch?.()
			stopJournalPolicy?.()
			stopReplicaWatch?.()
			stopQueueWatch = null
			stopAuthWatch = null
			if (inert || !started) {
				// Hook writes still waiting for a start that will not come must hear about it.
				await queue.close()
				queryStoreCache.clear()
				emitter.clear()
				stopFirstData()
				return
			}
			// The runtime closes what it opened; a start that failed has nothing to close.
			await started.catch(() => undefined)
			stopFirstData()
			currentStoreInfo = { ...currentStoreInfo, isolationState: 'closed' }
			if (runtime) await runtime.close()
		},
		exportBackup: async (options) => (await rt()).exportBackup(options),
		importBackup: (data, options) => withRuntime((app) => app.importBackup(data, options)),
		replayTo: async (operationId) => (await rt()).replayTo(operationId),
		exportAudit: async (options) => (await rt()).exportAudit(options),
	}

	// The offline shell precaches only after the first data (first-visit parity, S1), so its
	// download never competes with the WASM and the first sync batch.
	let stopFirstData: () => void = () => {}
	if (!inert && typeof window !== 'undefined') {
		// How many writes are still committing, for the shell's update reload (writes-signal.ts).
		publishWritesSignal(getStore)
		// `pending` is published now, before anything else can look: the shell's registration
		// script waits on it. The rest of the signal (judging the sync status) loads later.
		const page = globalThis as { __KORA_FIRST_DATA__?: unknown }
		if (page.__KORA_FIRST_DATA__ === undefined) {
			page.__KORA_FIRST_DATA__ = { v: 1, state: 'pending' }
			// Loaded once the runtime settled (it opens only after the first answer): the signal
			// has nothing to judge before that, and its bytes must not count against first data (P9).
			const wire = (): void =>
				void import('./first-data-signal')
					.then((m) => {
						if (closed) return
						stopFirstData = m.wireFirstDataSignal({
							claimed: true,
							ready: runtimeOpen,
							syncs: sync !== null,
							status: () => sync?.status ?? OFFLINE_SYNC_STATUS,
							subscribeStatus: (listener) => sync?.subscribeStatus(listener) ?? (() => {}),
						})
					})
					.catch((error: unknown) => {
						console.error('[kora] Could not load the first-data signal:', error)
					})
			void runtimeOpen.then(wire, wire)
		}
	}

	if (!inert && !localComplete) {
		void runtimeOpen.then(
			() =>
				void import('./scope-watch')
					.then((m) => m.watchScopeHeld(sync, markLocalComplete))
					.catch((error: unknown) => {
						// Completeness is not reported rather than reported without the scope check.
						console.error('[kora] Could not load the scope watch:', error)
					}),
			// The store did not open: nothing more is coming, so nothing waits for completeness.
			markLocalComplete,
		)
	}

	const reservedProperties = new Set(Reflect.ownKeys(app))
	const collectionNames = Object.keys(config.schema?.collections ?? {})
	// Help for a rare mistake, loaded only when it is made, and after the first screen is
	// answered: its download must not share the link with the first read (S0 P2).
	if (collectionNames.some((name) => reservedProperties.has(name))) {
		void firstAnswer
			.then(() => import('./reserved-app-properties'))
			.then((m) => m.warnShadowedCollections(collectionNames, reservedProperties))
			.catch(() => {})
	}
	for (const collectionName of collectionNames) {
		if (reservedProperties.has(collectionName)) continue
		Object.defineProperty(app, collectionName, {
			get() {
				return createCollectionAccessor(collectionName, host)
			},
			enumerable: true,
			configurable: false,
		})
	}

	return app
}

/** Longest the runtime waits for the first read-through answer before it starts anyway. */
const FIRST_ANSWER_WAIT_MS = 1200

/** Longest the store's start waits for read-through reads in flight (S0 P7). */
const READ_YIELD_MAX_MS = 1000

/** Run `callback` after the browser has had a frame to paint the first render. */
function afterFirstPaint(callback: () => void): void {
	let done = false
	const run = (): void => {
		if (done) return
		done = true
		callback()
	}
	if (typeof requestAnimationFrame === 'function') {
		requestAnimationFrame(() => setTimeout(run, 0))
	}
	// A hidden tab never paints; the app still has to open there.
	setTimeout(run, 3000)
}

function throwNoSync(): never {
	throw new KoraError('Sync is not configured for this app.', 'SYNC_NOT_CONFIGURED', {
		fix: 'Pass sync: { url } to createApp.',
	})
}

/** `app.ready` of an inert (server-rendered) app. */
function inertReady(): Promise<void> {
	return Promise.reject(new ServerRenderingAppError())
}

/**
 * Whether the browser reports no network at all. `navigator.onLine === false` is reliable (the
 * device has no connection); `true` is not, so only the `false` case is acted on.
 */
function isOffline(): boolean {
	return (
		typeof window !== 'undefined' && typeof navigator !== 'undefined' && navigator.onLine === false
	)
}

/**
 * Reloads the page once for a chunk that failed to load. A second failure within the window
 * (the chunk really is gone, or the server is down) is not reloaded again, so there is no loop.
 *
 * @returns Whether a reload was started
 */
function reloadOnceForChunk(name: string): boolean {
	if (typeof window === 'undefined' || typeof window.location?.reload !== 'function') return false
	const key = `kora:chunk-reload:${name}`
	try {
		const last = Number(window.sessionStorage.getItem(key) ?? '0')
		// Absolute: a clock set back since the last reload must not forbid the next for days.
		if (Math.abs(Date.now() - last) < 30_000) return false
		window.sessionStorage.setItem(key, String(Date.now()))
	} catch {
		// No session storage: a reload could loop, so none is attempted.
		return false
	}
	window.location.reload()
	return true
}

/**
 * The pre-ready answer service when `sync.firstVisit.readThrough` is on, loaded on demand so
 * an app that does not use it downloads none of it. A failed load is not an error: the store
 * answers every query when it opens, as without read-through.
 */
function loadPreReadyAnswers(config: KoraConfig): {
	answers: Promise<import('./pre-ready-answers').PreReadyAnswers | null>
	early: EarlyRead
} | null {
	const sync = config.sync
	if (sync?.firstVisit?.readThrough !== true || !config.schema) return null
	const schema = config.schema
	const returning = isReturningDevice(config)
	// The first screen's reads leave now; the chunk below is one more round trip (S0 P2).
	const early = createEarlyRead(
		sync,
		schema,
		returning.then((value) => !value),
	)
	const answers = returning.then(async (isReturning) => {
		if (isReturning) return null
		// The first read leaves before the chunk is requested, so it takes a connection that is
		// already open instead of opening one (a round trip on a slow link).
		await early.firstSend
		const { createPreReadyAnswers } = await import('./pre-ready-answers-loader')
		return createPreReadyAnswers(sync, schema, early.fetch)
	})
	return { answers, early }
}

/**
 * Whether the database this visit will open holds a completed replica. A database namespaced by
 * user needs the signed-in user for its name; a user that cannot be resolved reads as a first
 * visit, which only costs the request the store would have made unnecessary.
 */
async function isReturningDevice(config: KoraConfig): Promise<boolean> {
	const baseName = config.store?.name ?? 'kora-db'
	if (config.store?.namespaceByAuthUser !== true) return hasCompletedReplica(baseName)
	try {
		const userId = await config.sync?.authClient?.resolveUserId?.()
		return hasCompletedReplica(namespacedDbName(baseName, userId ?? undefined))
	} catch {
		return false
	}
}

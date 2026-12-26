import type { AuthSyncState } from '@korajs/core/bindings'
import type { SyncEngine } from '@korajs/sync'
import type { AuthSyncBinding } from './types'

/**
 * The auth state as the sync TRANSPORT sees it. An authenticated-offline
 * session (identity known, no fresh token) keeps the local store open but must
 * not open a transport: handshaking with an empty or expired token would be
 * rejected (or, against a mixed-auth server, treated as anonymous). It is
 * reported to the engine as still loading, and the auth binding's subscribe
 * wakes sync once a fresh token exists.
 *
 * @param binding - The app's auth sync binding
 * @returns A resolver suitable for the sync engine's `authState`, or undefined
 */
export function transportAuthState(
	binding: AuthSyncBinding | null,
): (() => Promise<AuthSyncState>) | undefined {
	const resolve = binding?.resolveSyncState
	if (!resolve) return undefined
	return async () => {
		const state = await resolve()
		return state.state === 'authenticated' && !state.token ? { state: 'loading' } : state
	}
}

/**
 * The signed-in user as the auth binding reports it (RT-42): a user id when
 * authenticated (online or offline), null when signed out or anonymous, undefined while
 * auth is still loading or when the binding cannot tell.
 *
 * @param binding - The app's auth sync binding
 * @returns A resolver for the sync engine's `principal`, or undefined
 */
export function authPrincipal(
	binding: AuthSyncBinding | null,
): (() => Promise<string | null | undefined>) | undefined {
	if (!binding) return undefined
	const { resolveSyncState, resolveUserId } = binding
	if (resolveSyncState) {
		return async () => {
			const state = await resolveSyncState()
			if (state.state === 'authenticated') return state.userId
			if (state.state === 'loading') return undefined
			return null
		}
	}
	if (resolveUserId) return async () => (await resolveUserId()) ?? undefined
	return undefined
}

/** Backoff for an auth event that arrived while a failing reconnect ran. */
const RETRY_INITIAL_MS = 1000
const RETRY_MAX_MS = 30_000

/**
 * Serializes auth-driven sync reconnects so overlapping token refresh events
 * do not stack concurrent stop/start cycles on the sync engine.
 */
export class AuthSyncCoordinator {
	private inFlight: Promise<void> | null = null
	private pending = false
	private disposed = false
	private stoppedForToken = false
	private failures = 0
	private retryTimer: ReturnType<typeof setTimeout> | null = null

	/**
	 * @param getEngine - The current sync engine, or null when there is none to drive
	 * @param authBinding - The app's auth binding
	 * @param onIdle - Called when a reconnect ended and no other follows at once
	 * @param mayConnect - False while the app keeps sync disconnected: the writes still follow
	 *   the signed-in user, but only the app connects again
	 */
	constructor(
		private readonly getEngine: () => SyncEngine | null,
		private readonly authBinding: AuthSyncBinding,
		private readonly onIdle: () => void = () => {},
		private readonly mayConnect: () => boolean = () => true,
	) {}

	/** An auth-driven reconnect is under way. */
	isRunning(): boolean {
		return this.inFlight !== null
	}

	/** Sync was stopped because the binding has no token to connect with. */
	awaitsCredentials(): boolean {
		return this.stoppedForToken
	}

	scheduleReconnect(): void {
		if (this.disposed) {
			return
		}

		// Bind the store to the user the binding reports NOW, outside the serialized
		// reconnect (RT-52): a run already in flight can take as long as a credential
		// fetch plus the transport's connect timeout, and every write made meanwhile must be
		// authored under the new user's node. The run notices the change before its
		// handshake and starts over.
		const engine = this.getEngine()
		void engine?.bindSignedInUser?.().catch((error: unknown) => {
			console.warn(
				`[kora] binding local writes to the signed-in user failed: ${error instanceof Error ? error.message : String(error)}`,
			)
		})

		if (this.inFlight) {
			this.pending = true
			return
		}
		this.clearRetryTimer()

		this.inFlight = this.run()
			.then(
				() => true,
				// The engine reports its failures itself, and the retry policy tries again.
				() => false,
			)
			.then((succeeded) => {
				this.inFlight = null
				this.failures = succeeded ? 0 : this.failures + 1
				const again = this.pending && !this.disposed
				this.pending = false
				if (again && succeeded) {
					this.scheduleReconnect()
					return
				}
				// Asking for a token can itself raise auth events (the session turns fresh, then
				// offline again when the refresh fails). After a failure such an event is most
				// likely our own echo: following it at once would spin.
				if (again) this.scheduleRetry()
				this.onIdle()
			})
	}

	private scheduleRetry(): void {
		const delay = Math.min(RETRY_INITIAL_MS * 2 ** (this.failures - 1), RETRY_MAX_MS)
		this.retryTimer = setTimeout(() => {
			this.retryTimer = null
			this.scheduleReconnect()
		}, delay)
	}

	private clearRetryTimer(): void {
		if (this.retryTimer === null) return
		clearTimeout(this.retryTimer)
		this.retryTimer = null
	}

	destroy(): void {
		this.disposed = true
		this.pending = false
		this.clearRetryTimer()
	}

	/** Resolves once no reconnect is running (the version gate's sync step waits for it). */
	whenIdle(): Promise<void> {
		return this.inFlight ?? Promise.resolve()
	}

	private async run(): Promise<void> {
		const engine = this.getEngine()
		if (!engine) {
			return
		}
		// The engine was captured before the awaits below: after each one, a coordinator that
		// was destroyed, or an engine no longer current (the tab retired for a newer build),
		// stops here, before any start or reconnect.
		const current = (): boolean => !this.disposed && this.getEngine() === engine
		engine.notifyAuthChanged?.()
		this.stoppedForToken = false
		// Another user signed in: the next local write must be authored under that user's
		// node, and the previous user's session must not upload it (RT-42).
		await engine.refreshPrincipal?.()
		if (!current() || !this.mayConnect()) return

		const authState = await transportAuthState(this.authBinding)?.()
		if (!current()) return
		if (authState?.state === 'loading' || authState?.state === 'signed-out') {
			await engine.stop()
			if (!current() || !this.mayConnect()) return
			await engine.start() // records the suspended state without opening a transport
			return
		}
		const headers = await this.authBinding.auth()
		if (!current()) return
		if (!headers.token && authState?.state !== 'anonymous') {
			this.stoppedForToken = true
			await engine.stop()
			return
		}

		if (this.authBinding.resolveScopeMap) {
			const nextScope = await this.authBinding.resolveScopeMap()
			if (!current()) return
			engine.updateScope(nextScope)
		}
		// disconnect() was called while the token was fetched.
		if (!this.mayConnect()) return

		const status = engine.getStatus().status
		if (status !== 'offline') {
			await engine.reconnect()
			return
		}
		await engine.start()
	}
}

import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { KoraError } from '@korajs/core'
import type { ContentAddressedBlobStore } from '@korajs/store/blob-object'
import type { AccessApi } from '../access/access-api'
import { NoAuthProvider } from '../auth/no-auth'
import { type Logger, createDefaultLogger } from '../logging/structured-logger'
import {
	DEFAULT_MAX_FULL_DOWNLOADS,
	DEFAULT_MAX_FULL_DOWNLOADS_PER_STORE,
	DownloadTurns,
	type FullDownloadLimits,
} from '../session/download-turns'
import type { ServerStore } from '../store/server-store'
import { corsPreflightHeaders, corsResponseHeaders, createOriginPolicy } from './cross-origin'
import { Deadline } from './deadline'
import { type HostTable, createHostTable } from './host-table'
import { requestPathname, targetsOperational } from './operational-path'
import {
	NOT_FOUND_ANSWER,
	type PlainAnswer,
	answerNotFound,
	refuseUpgrade,
	sendPlainAnswer,
} from './plain-answers'
import {
	type ProductionRuntime,
	type ProductionServerConfig,
	createProductionRuntime,
} from './production-server'
import {
	type ResponseHeaders,
	type ResponseHeadersConfig,
	resolveResponseHeaders,
} from './response-headers'
import type { ProductionHttpRouteContext } from './route-context'
import { InvalidServerConfigError } from './server-config-error'
import { createStaticFileHandler } from './static-files'
import { type StoreLease, leaseStore } from './store-lease'
import type { TrustProxySetting } from './trust-proxy'

/**
 * What one runtime of a shared server serves its hosts with: its own store, auth provider and
 * routes. The same options as `createProductionServer`, without those that belong to the process.
 */
export interface HostRuntimeConfig
	extends Pick<
		ProductionServerConfig,
		| 'syncPath'
		| 'syncOptions'
		| 'httpRoutes'
		| 'allowedOrigins'
		| 'crossOriginEmbedderPolicy'
		| 'maxRequestBodyBytes'
		| 'maxConcurrentRequestBodies'
		| 'routeBodyTimeoutMs'
		| 'spaFallback'
		| 'shellMeta'
		| 'blobGarbageCollection'
	> {
	/**
	 * The runtime's data. The server never closes it: whoever opened it closes it, after
	 * {@link HostRuntimeHandle.close}. No two runtimes may use the same one.
	 */
	readonly store: ServerStore
	/**
	 * Where this runtime keeps the bytes behind `t.blob()` fields. Defaults to `false`: none. The
	 * host's `KORA_BLOB_STORE_URL` and `KORA_BLOB_DIR` are not read, since every runtime of the
	 * process would share the store they name.
	 */
	readonly blobStore?: ContentAddressedBlobStore | false
}

/** What an entry's hosts answer, beside their static files, while no runtime serves them. */
export interface HostUnavailableAnswer {
	/** Always 503: the client keeps its changes and tries again. */
	readonly status: 503
	/** Tells the app why, for example `'MAINTENANCE'`. Sent as `code` in the JSON body. */
	readonly code: string
	/** Sent as `Retry-After`. */
	readonly retryAfterSeconds: number
}

/** One tenant of a shared server: the host names it answers on, and what serves them. */
export interface HostEntryConfig {
	/** Names the entry for {@link SharedServer.runtime} and in the logs. */
	readonly id: string
	/** The exact host names that reach this entry. No wildcards. */
	readonly hosts: readonly string[]
	/** The built app. Served even while the runtime is unavailable, so the app still opens. */
	readonly staticDir: string
	/** The answer to everything else while the runtime is unavailable. */
	readonly unavailable: HostUnavailableAnswer
	/**
	 * Headers added to every HTTP answer on these hosts, as `ProductionServerConfig.responseHeaders`
	 * (the same defaults: only pages of the same origin may frame the app). They belong to the
	 * entry, not the runtime, since its files are served without one too.
	 */
	readonly responseHeaders?: ResponseHeadersConfig
	/** What `start()` opens, or null to open it later with {@link HostRuntimeHandle.open}. */
	readonly runtime: HostRuntimeConfig | null
}

/** Options for {@link createSharedServer}. */
export interface SharedServerConfig {
	/** Port to listen on. Defaults to `PORT`, else 3001. */
	readonly port?: number
	/**
	 * Proxies trusted to report the client's address. Defaults to `KORA_TRUST_PROXY`. Only for
	 * client addresses: which host a request is for never comes from a forwarding header.
	 */
	readonly trustProxy?: TrustProxySetting
	/**
	 * Must be `{ mode: 'disabled' }`: the operational endpoints would let one host token read
	 * every runtime's data.
	 */
	readonly operationalAuth: { readonly mode: 'disabled' }
	/** What the process itself answers. */
	readonly platform: {
		/** Host names that reach no runtime: `/health` and `readinessPath`, and 404 for the rest. */
		readonly hosts: readonly string[]
		/** Path of the readiness check, for example `'/ready'`. */
		readonly readinessPath: string
		/** Whether the process is ready for traffic. A throw counts as not ready. */
		readonly ready: () => boolean
	}
	/** Every entry, fixed for the life of the server. */
	readonly hosts: readonly HostEntryConfig[]
	/**
	 * How many full downloads (a new device's first one, mostly) run at once: over the whole
	 * process, 4 by default, and per runtime, 2 by default. The rest wait, and the runtimes take
	 * turns, so many new devices of one do not hold up another's. Ordinary sync never waits.
	 */
	readonly fullDownloads?: FullDownloadLimits
	/** Where to log. Every entry logged by a runtime carries its `id` as `runtime`. */
	readonly logger?: Logger
}

/** What a drain left behind. */
export interface DrainResult {
	/** True when nothing was under way any more. */
	readonly drained: boolean
	/** Requests and received sync messages still under way when the time was up. */
	readonly remaining: number
}

/** One entry of a running {@link SharedServer}. */
export interface HostRuntimeHandle {
	readonly id: string
	/**
	 * `unavailable`: no runtime; `serving`; `draining`: new work is refused, work under way may
	 * still finish.
	 */
	readonly state: 'unavailable' | 'serving' | 'draining'
	/** Trusted data access for background jobs, as `ProductionServer.kora`. Null unless serving. */
	readonly kora: ProductionHttpRouteContext | null
	/** Access rules, as `ProductionServer.access`. Null unless serving. */
	readonly access: AccessApi | null
	/**
	 * Serve this entry with a runtime.
	 *
	 * @throws {SharedServerStateError} When it has one already, or the server is stopping
	 */
	open(runtime: HostRuntimeConfig): Promise<void>
	/**
	 * Refuse new requests, messages and connections with the entry's `unavailable` answer, close
	 * the sync sockets with a retriable error, and wait for work under way, `timeoutMs` at most.
	 * Then call {@link close}. Does nothing when there is no runtime. Called again meanwhile, it
	 * waits for the same drain, which then ends at the earlier of the two limits.
	 */
	drain(options: { readonly timeoutMs: number }): Promise<DrainResult>
	/**
	 * Stop the runtime. Work still under way is cut off, a drain in progress included. Once this resolves nothing of it calls
	 * `store`, which may be closed, or used to open the entry again. Other entries are not affected.
	 */
	close(): Promise<void>
}

/** Several independent runtimes behind one port. See {@link createSharedServer}. */
export interface SharedServer {
	/**
	 * Listen, then open every entry's runtime. One that fails to open is logged and stays
	 * unavailable; the others serve.
	 *
	 * @returns The local URL
	 */
	start(): Promise<string>
	/**
	 * Drain and close every runtime, then stop listening. A drain already in progress ends within
	 * `timeoutMs` too. Safe to call again: a shorter limit brings the end forward.
	 */
	stop(options?: { readonly timeoutMs?: number }): Promise<void>
	/**
	 * The entry with this id.
	 *
	 * @throws {SharedServerStateError} When there is none
	 */
	runtime(id: string): HostRuntimeHandle
}

/** A call that does not fit the shared server's state: `context.fix` says what does. */
export class SharedServerStateError extends KoraError {
	constructor(message: string, context: Record<string, unknown> & { fix: string }) {
		super(message, 'SHARED_SERVER_STATE', context)
		this.name = 'SharedServerStateError'
	}
}

/** How long `stop()` lets work finish by default. */
const DEFAULT_STOP_TIMEOUT_MS = 15_000
/** How long a close waits for store calls already made. */
const STORE_CALLS_WAIT_MS = 5_000
/** How long `stop()` waits for connections to end by themselves once nothing is served. */
const CONNECTION_CLOSE_WAIT_MS = 1_000

/** The same bytes for every host that is not served, so it says nothing about those that are. */
const MISDIRECTED_ANSWER: PlainAnswer = {
	status: 421,
	reason: 'Misdirected Request',
	headers: {
		'Content-Type': 'text/plain; charset=utf-8',
		'Cache-Control': 'no-store',
		Connection: 'close',
	},
	body: 'Misdirected Request',
}

const jsonAnswer = (status: number, reason: string, body: unknown): PlainAnswer => ({
	status,
	reason,
	headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
	body: JSON.stringify(body),
})
const HEALTHY_ANSWER = jsonAnswer(200, 'OK', { status: 'ok' })
const READY_ANSWER = jsonAnswer(200, 'OK', { status: 'ready' })
const NOT_READY_ANSWER = jsonAnswer(503, 'Service Unavailable', { status: 'not_ready' })

/**
 * Create a server that hosts several independent runtimes in one process, each with its own
 * store, users, routes and connections, and picks between them by the request's host name.
 *
 * - The host table is fixed. A request reaches a runtime only when its single `Host` header is
 *   exactly one of that entry's names. Everything else (unknown, malformed or repeated hosts, IP
 *   addresses, punycode) gets one identical `421`. `X-Forwarded-Host` and `Forwarded` are ignored.
 *   WebSocket upgrades follow the same rule.
 * - The operational endpoints (`/__kora/*`) do not exist, whatever tokens the host sets.
 * - `/health` and the readiness path answer on the platform hosts, and on hosts nobody claimed
 *   (a platform probes by address). They say nothing about the entries.
 * - One runtime can be drained, closed and opened again while the others serve. A failure inside
 *   one, its database going away included, stays inside it.
 *
 * Each runtime must have its own auth provider, with its own user store and secret: a token of
 * one must mean nothing to another.
 *
 * @param config - The port, the platform hosts and the entries
 * @returns The server, not yet listening
 * @throws {InvalidServerConfigError} When the table or an option cannot be used
 *
 * @example
 * ```typescript
 * const server = createSharedServer({
 *   operationalAuth: { mode: 'disabled' },
 *   platform: { hosts: ['ops.example.com'], readinessPath: '/ready', ready: () => true },
 *   hosts: [
 *     {
 *       id: 'north',
 *       hosts: ['north.example.com'],
 *       staticDir: './dist',
 *       unavailable: { status: 503, code: 'MAINTENANCE', retryAfterSeconds: 30 },
 *       runtime: { store: northStore, syncOptions: { auth: northAuth } },
 *     },
 *   ],
 * })
 * await server.start()
 *
 * // Later: maintenance on one, the others keep serving.
 * const north = server.runtime('north')
 * await north.drain({ timeoutMs: 15_000 })
 * await north.close()
 * await northStore.close()
 * ```
 */
export function createSharedServer(config: SharedServerConfig): SharedServer {
	validate(config)
	const logger = config.logger ?? createDefaultLogger()
	const port = config.port ?? (Number(process.env.PORT) || 3001)
	const { readinessPath } = config.platform
	const claims = new Map<object, string>()
	const entries = new Map<string, HostEntry>()
	const maxConcurrent = config.fullDownloads?.maxConcurrent ?? DEFAULT_MAX_FULL_DOWNLOADS
	const downloads = new DownloadTurns(
		{
			maxConcurrent,
			maxPerStore:
				config.fullDownloads?.maxPerStore ??
				Math.min(DEFAULT_MAX_FULL_DOWNLOADS_PER_STORE, maxConcurrent),
		},
		'createSharedServer',
	)
	for (const entry of config.hosts) {
		entries.set(
			entry.id,
			new HostEntry(entry, {
				logger,
				trustProxy: config.trustProxy,
				claims,
				stopping: () => stopping,
				downloads,
			}),
		)
	}
	const table: HostTable<HostEntry | 'platform'> = createHostTable<HostEntry | 'platform'>([
		{ option: 'platform.hosts', hosts: config.platform.hosts, target: 'platform' },
		...config.hosts.map((entry, index) => ({
			option: `hosts[${index}].hosts`,
			hosts: entry.hosts,
			target: entries.get(entry.id) as HostEntry,
		})),
	])

	let httpServer: Server | null = null
	let listeningPort: number | undefined
	let stopping = false
	let stopped: Promise<void> | null = null

	function probeAnswer(req: IncomingMessage): PlainAnswer | null {
		if (req.method !== 'GET' && req.method !== 'HEAD') return null
		const path = requestPathname(req.url)
		if (path === '/health') return HEALTHY_ANSWER
		if (path !== readinessPath) return null
		if (stopping) return NOT_READY_ANSWER
		try {
			return config.platform.ready() === true ? READY_ANSWER : NOT_READY_ANSWER
		} catch (error) {
			logger.log({
				timestamp: Date.now(),
				level: 'error',
				event: 'shared_server.readiness_failed',
				error: describe(error),
			})
			return NOT_READY_ANSWER
		}
	}

	function answer(req: IncomingMessage, res: ServerResponse): void {
		// The host first, before files, CORS, sign-in or routes: nothing else runs for a host
		// that is not served.
		const target = table.find(req, listeningPort)
		if (target === null) {
			sendPlainAnswer(req, res, probeAnswer(req) ?? MISDIRECTED_ANSWER)
			return
		}
		if (target === 'platform') {
			sendPlainAnswer(req, res, probeAnswer(req) ?? NOT_FOUND_ANSWER)
			return
		}
		target.responseHeaders.apply(res)
		const path = requestPathname(req.url)
		if (
			path === null ||
			path === '/health' ||
			path === readinessPath ||
			targetsOperational(req.url, path)
		) {
			answerNotFound(req, res)
			return
		}
		target.answer(req, res)
	}

	function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
		const target = table.find(req, listeningPort)
		if (target === null) {
			refuseUpgrade(socket, MISDIRECTED_ANSWER)
			return
		}
		const path = requestPathname(req.url)
		if (target === 'platform' || path === null || targetsOperational(req.url, path)) {
			refuseUpgrade(socket, NOT_FOUND_ANSWER)
			return
		}
		target.upgrade(req, socket, head)
	}

	async function stop(timeoutMs: number): Promise<void> {
		stopping = true
		await Promise.all(
			[...entries.values()].map(async (entry) => {
				await entry.drain({ timeoutMs })
				await entry.close()
			}),
		)
		const server = httpServer
		httpServer = null
		if (!server) return
		const cut = setTimeout(() => server.closeAllConnections(), CONNECTION_CLOSE_WAIT_MS)
		await new Promise<void>((resolve) => {
			server.close(() => resolve())
			server.closeIdleConnections()
		})
		clearTimeout(cut)
	}

	return {
		async start() {
			if (httpServer || stopping) {
				throw new SharedServerStateError('The shared server was already started.', {
					fix: 'Create a new one with createSharedServer.',
				})
			}
			const { createServer } = await import('node:http')
			// A request without a Host gets the same 421 as an unknown one, not Node's own 400.
			const server = createServer({ requireHostHeader: false }, answer)
			server.on('upgrade', upgrade)
			httpServer = server
			try {
				await new Promise<void>((resolve, reject) => {
					server.once('error', reject)
					server.listen(port, '0.0.0.0', () => {
						server.off('error', reject)
						resolve()
					})
				})
			} catch (error) {
				httpServer = null
				throw error
			}
			const address = server.address()
			listeningPort = address && typeof address === 'object' ? address.port : port
			await Promise.all(
				config.hosts.map(async ({ id, runtime }) => {
					if (!runtime) return
					try {
						await entries.get(id)?.open(runtime)
					} catch (error) {
						logger.log({
							timestamp: Date.now(),
							level: 'error',
							event: 'shared_server.open_failed',
							runtime: id,
							error: describe(error),
						})
					}
				}),
			)
			return `http://localhost:${listeningPort}`
		},
		async stop(options) {
			const timeoutMs = options?.timeoutMs ?? DEFAULT_STOP_TIMEOUT_MS
			if (stopped) {
				await Promise.all([...entries.values()].map((entry) => entry.drain({ timeoutMs })))
			}
			stopped ??= stop(timeoutMs)
			await stopped
		},
		runtime(id) {
			const entry = entries.get(id)
			if (!entry) {
				throw new SharedServerStateError(`The shared server has no entry with the id "${id}".`, {
					id,
					fix: 'Use an id from the hosts it was created with.',
				})
			}
			return entry
		},
	}
}

/** What an entry needs from the server it belongs to. */
interface EntryEnvironment {
	readonly logger: Logger
	readonly trustProxy: TrustProxySetting | undefined
	/** Every object a runtime must have for itself, and the entry using it. */
	readonly claims: Map<object, string>
	stopping(): boolean
	/** Turns for full downloads, shared by every runtime of the process. */
	readonly downloads: DownloadTurns
}

/** An entry's runtime from open to close. */
interface OpenRuntime {
	readonly runtime: ProductionRuntime
	readonly lease: StoreLease
	readonly claimed: readonly object[]
	/** Requests under way: neither answered in full nor given up by their handler. */
	readonly requests: Set<ServerResponse>
	/** Called when the last of `requests` is done. */
	idle: (() => void) | null
}

type Phase =
	| { readonly name: 'unavailable' }
	| { readonly name: 'opening'; readonly opened: Promise<OpenRuntime> }
	| { readonly name: 'serving'; readonly open: OpenRuntime }
	| {
			readonly name: 'draining'
			readonly open: OpenRuntime
			readonly deadline: Deadline
			readonly result: Promise<DrainResult>
	  }
	| { readonly name: 'closing'; readonly closed: Promise<void> }

class HostEntry implements HostRuntimeHandle {
	private phase: Phase = { name: 'unavailable' }
	readonly responseHeaders: ResponseHeaders
	private readonly logger: Logger
	private readonly unavailableAnswer: PlainAnswer
	/** Of the runtime last opened: decides what an unavailable entry answers a browser with. */
	private last: HostRuntimeConfig | null
	private files: ReturnType<typeof createStaticFileHandler> | null = null

	constructor(
		private readonly config: HostEntryConfig,
		private readonly environment: EntryEnvironment,
	) {
		this.last = config.runtime
		this.responseHeaders = resolveResponseHeaders(
			config.responseHeaders,
			`responseHeaders of "${config.id}"`,
			'createSharedServer',
		)
		const base = environment.logger
		this.logger = { log: (entry) => base.log({ ...entry, runtime: config.id }) }
		const { code, retryAfterSeconds } = config.unavailable
		this.unavailableAnswer = {
			status: 503,
			reason: 'Service Unavailable',
			headers: {
				'Content-Type': 'application/json',
				'Cache-Control': 'no-store',
				'Retry-After': String(retryAfterSeconds),
			},
			body: JSON.stringify({ error: 'Unavailable for the moment. Try again later.', code }),
		}
	}

	get id(): string {
		return this.config.id
	}

	get state(): HostRuntimeHandle['state'] {
		if (this.phase.name === 'serving') return 'serving'
		return this.phase.name === 'draining' || this.phase.name === 'closing'
			? 'draining'
			: 'unavailable'
	}

	get kora(): ProductionHttpRouteContext | null {
		return this.phase.name === 'serving' ? this.phase.open.runtime.handle.kora : null
	}

	get access(): AccessApi | null {
		return this.phase.name === 'serving' ? this.phase.open.runtime.handle.access : null
	}

	async open(config: HostRuntimeConfig): Promise<void> {
		if (this.environment.stopping()) {
			throw new SharedServerStateError(`"${this.id}" cannot be opened: the server is stopping.`, {
				id: this.id,
				fix: 'Create a new shared server.',
			})
		}
		if (this.phase.name !== 'unavailable') {
			throw new SharedServerStateError(
				`"${this.id}" cannot be opened: it is ${this.phase.name} already.`,
				{ id: this.id, state: this.phase.name, fix: 'Close it first, and await that.' },
			)
		}
		const claimed = this.claim(config)
		const opened = this.start(config, claimed)
		this.phase = { name: 'opening', opened }
		try {
			const open = await opened
			this.last = config
			this.files = null
			this.phase = { name: 'serving', open }
		} catch (error) {
			this.release(claimed)
			this.phase = { name: 'unavailable' }
			throw error
		}
		this.note('shared_server.runtime_opened')
	}

	private async start(config: HostRuntimeConfig, claimed: readonly object[]): Promise<OpenRuntime> {
		const { store, blobStore, syncOptions, ...options } = config
		const lease = leaseStore(store)
		const { trustProxy } = this.environment
		const { staticDir, responseHeaders } = this.config
		const runtime = createProductionRuntime(
			{
				...options,
				store: lease.store,
				staticDir,
				...(responseHeaders ? { responseHeaders } : {}),
				blobStore: blobStore ?? false,
				operationalAuth: { mode: 'disabled' },
				syncOptions: { ...syncOptions, logger: syncOptions?.logger ?? this.logger },
				...(trustProxy !== undefined ? { trustProxy } : {}),
			},
			this.id,
		)
		runtime.syncServer.shareDownloadTurns(this.environment.downloads.forStore(this.id))
		await runtime.prepare()
		runtime.syncServer.startBackgroundWork()
		return { runtime, lease, claimed, requests: new Set(), idle: null }
	}

	async drain(options: { readonly timeoutMs: number }): Promise<DrainResult> {
		const { timeoutMs } = options
		if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
			throw new InvalidServerConfigError(
				'drain timeoutMs',
				timeoutMs,
				'a number of milliseconds, zero or more',
				'createSharedServer',
			)
		}
		if (this.phase.name === 'opening') await this.settleOpening()
		if (this.phase.name === 'draining') {
			this.phase.deadline.bringForward(timeoutMs)
			return this.phase.result
		}
		if (this.phase.name !== 'serving') return { drained: true, remaining: 0 }
		const { open } = this.phase
		const deadline = new Deadline(timeoutMs)
		const result = this.finishWork(open, deadline)
		this.phase = { name: 'draining', open, deadline, result }
		return result
	}

	async close(): Promise<void> {
		if (this.phase.name === 'opening') await this.settleOpening()
		const phase = this.phase
		if (phase.name === 'closing') return phase.closed
		if (phase.name !== 'serving' && phase.name !== 'draining') return
		if (phase.name === 'draining') phase.deadline.bringForward(0)
		const drained =
			phase.name === 'draining' ? phase.result : this.finishWork(phase.open, new Deadline(0))
		const closed = this.shutDown(phase.open, drained)
		this.phase = { name: 'closing', closed }
		await closed
	}

	answer(req: IncomingMessage, res: ServerResponse): void {
		if (this.phase.name !== 'serving') {
			this.answerUnavailable(req, res)
			return
		}
		const { open } = this.phase
		open.requests.add(res)
		// Under way until both have happened: the handler is done (it may go on working after its
		// client left) and the response has gone out.
		let pending = 2
		const done = (): void => {
			pending -= 1
			if (pending > 0) return
			open.requests.delete(res)
			if (open.requests.size === 0) open.idle?.()
		}
		res.once('close', done)
		open.runtime.answer(req, res).then(done, done)
	}

	upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
		if (this.phase.name !== 'serving') {
			refuseUpgrade(socket, this.unavailableAnswer)
			return
		}
		this.phase.open.runtime.upgrade(req, socket, head)
	}

	/** Wait for an open in progress, so a drain or close that comes meanwhile acts on it. */
	private async settleOpening(): Promise<void> {
		while (this.phase.name === 'opening') {
			await this.phase.opened.catch(() => undefined)
			// open() itself moves the phase on, a moment later.
			await new Promise<void>((resolve) => setImmediate(resolve))
		}
	}

	private async finishWork(open: OpenRuntime, deadline: Deadline): Promise<DrainResult> {
		const { code } = this.config.unavailable
		const [messages] = await Promise.all([
			open.runtime.drain(deadline, {
				code,
				message: 'This server is unavailable for the moment. Unsent changes are kept.',
			}),
			this.requestsDone(open, deadline),
		])
		deadline.cancel()
		const remaining = messages + open.requests.size
		this.note('shared_server.runtime_drained', { remaining }, remaining > 0 ? 'warn' : 'info')
		return { drained: remaining === 0, remaining }
	}

	private async requestsDone(open: OpenRuntime, deadline: Deadline): Promise<void> {
		if (open.requests.size === 0) return
		const idle = new Promise<void>((resolve) => {
			open.idle = resolve
		})
		await Promise.race([idle, deadline.elapsed])
	}

	private async shutDown(open: OpenRuntime, drained: Promise<DrainResult>): Promise<void> {
		try {
			await drained
			for (const res of open.requests) {
				if (res.headersSent) {
					res.destroy()
				} else {
					sendPlainAnswer(res.req, res, {
						...this.unavailableAnswer,
						headers: { ...this.unavailableAnswer.headers, Connection: 'close' },
					})
				}
			}
			const calls = await open.lease.end(STORE_CALLS_WAIT_MS)
			if (calls > 0) this.note('shared_server.store_calls_abandoned', { calls }, 'warn')
			await open.runtime.stop()
			open.runtime.terminateSockets()
		} catch (error) {
			// The lease has ended all the same: what is left cannot reach the store.
			await open.lease.end(0)
			this.logger.log({
				timestamp: Date.now(),
				level: 'error',
				event: 'shared_server.close_failed',
				error: describe(error),
			})
		} finally {
			this.release(open.claimed)
			this.phase = { name: 'unavailable' }
		}
		this.note('shared_server.runtime_closed')
	}

	/** Files as ever, so the app opens; the entry's 503 for anything a runtime would answer. */
	private answerUnavailable(req: IncomingMessage, res: ServerResponse): void {
		const refuse = (): void => sendPlainAnswer(req, res, this.unavailableAnswer)
		const path = requestPathname(req.url) ?? '/'
		const origin = req.headers.origin
		if (createOriginPolicy(this.last?.allowedOrigins).allows(origin)) {
			// A native app shell must be able to read why it is refused.
			if (req.method === 'OPTIONS' && req.headers['access-control-request-method']) {
				const asked = req.headers['access-control-request-headers']
				res.writeHead(
					204,
					corsPreflightHeaders(origin, Array.isArray(asked) ? asked.join() : asked),
				)
				res.end()
				return
			}
			for (const [name, value] of Object.entries(corsResponseHeaders(origin))) {
				res.setHeader(name, value)
			}
		}
		if (this.isRuntimePath(path)) {
			refuse()
			return
		}
		res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
		res.setHeader(
			'Cross-Origin-Embedder-Policy',
			this.last?.crossOriginEmbedderPolicy ?? 'credentialless',
		)
		// Strict: only a browser opening a page gets the shell for a path without a file. For any
		// other client a page would hide that the server is unavailable.
		this.files ??= createStaticFileHandler(this.config.staticDir, {
			spaFallback: 'strict',
			onMissing: (missingReq, missingRes) =>
				sendPlainAnswer(missingReq, missingRes, this.unavailableAnswer),
		})
		this.files(req, res, path).catch((error: unknown) => {
			this.logger.log({
				timestamp: Date.now(),
				level: 'error',
				event: 'shared_server.static_failed',
				error: describe(error),
			})
			if (res.headersSent) res.destroy()
			else refuse()
		})
	}

	/** A path the runtime answers itself: its routes, and the sync endpoint. */
	private isRuntimePath(path: string): boolean {
		const prefixes = [
			this.last?.syncPath ?? '/kora-sync',
			...(this.last?.httpRoutes ?? []).map((route) => route.path),
		]
		return prefixes.some((prefix) => {
			const base = `/${prefix.replace(/^\/+|\/+$/g, '')}`
			return path === base || path.startsWith(base === '/' ? '/' : `${base}/`)
		})
	}

	/** Two runtimes on one store or one user base would not be independent: refuse it. */
	private claim(config: HostRuntimeConfig): readonly object[] {
		const auth = config.syncOptions?.auth
		const own: [string, object | null | undefined | false][] = [
			['store', config.store],
			['syncOptions.auth', auth instanceof NoAuthProvider ? null : auth],
			['blobStore', config.blobStore],
			...(config.httpRoutes ?? []).map((route, index): [string, object] => [
				`httpRoutes[${index}]`,
				route,
			]),
		]
		const claimed: object[] = []
		for (const [option, value] of own) {
			if (!value) continue
			const user = this.environment.claims.get(value)
			if (user !== undefined) {
				this.release(claimed)
				throw new SharedServerStateError(
					`"${this.id}" cannot be opened: its ${option} is in use by "${user}".`,
					{ id: this.id, option, usedBy: user, fix: `Give every runtime its own ${option}.` },
				)
			}
			this.environment.claims.set(value, this.id)
			claimed.push(value)
		}
		return claimed
	}

	private release(claimed: readonly object[]): void {
		for (const value of claimed) this.environment.claims.delete(value)
	}

	private note(
		event: string,
		details?: Record<string, unknown>,
		level: 'info' | 'warn' = 'info',
	): void {
		this.logger.log({ timestamp: Date.now(), level, event, ...(details ? { details } : {}) })
	}
}

function validate(config: SharedServerConfig): void {
	const refuse = (option: string, value: unknown, expected: string): never => {
		throw new InvalidServerConfigError(option, value, expected, 'createSharedServer')
	}
	const auth: { mode?: unknown } | undefined = config.operationalAuth
	if (auth?.mode !== 'disabled' || Object.keys(auth).length !== 1) {
		refuse('operationalAuth', '(another value)', "exactly { mode: 'disabled' }")
	}
	const { readinessPath } = config.platform
	if (
		!/^\/[A-Za-z0-9._~/-]+$/.test(readinessPath) ||
		readinessPath === '/health' ||
		targetsOperational(readinessPath, readinessPath)
	) {
		refuse('platform.readinessPath', readinessPath, 'a plain path such as "/ready"')
	}
	const ids = new Set<string>()
	for (const [index, entry] of config.hosts.entries()) {
		if (typeof entry.id !== 'string' || entry.id === '' || ids.has(entry.id)) {
			refuse(`hosts[${index}].id`, entry.id, 'a non-empty id used only once')
		}
		ids.add(entry.id)
		if (entry.hosts.length === 0) {
			refuse(`hosts[${index}].hosts`, '(none)', 'at least one host name')
		}
		const { status, code, retryAfterSeconds } = entry.unavailable
		if (status !== 503) refuse(`hosts[${index}].unavailable.status`, status, '503')
		if (typeof code !== 'string' || code === '') {
			refuse(`hosts[${index}].unavailable.code`, code, 'a non-empty code')
		}
		if (!Number.isInteger(retryAfterSeconds) || retryAfterSeconds < 0) {
			refuse(
				`hosts[${index}].unavailable.retryAfterSeconds`,
				retryAfterSeconds,
				'a whole number of seconds',
			)
		}
	}
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

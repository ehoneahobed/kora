import { promisify } from 'node:util'
import { brotliCompress, gzip, constants as zlibConstants } from 'node:zlib'
import type { BlobRef } from '@korajs/core'
import {
	type ContentAddressedBlobStore,
	collectBlobGarbage,
	openBlobStoreFromEnv,
	toServerBlobCallbacks,
} from '@korajs/store/blob-object'
import type { AccessApi } from '../access/access-api'
import { BackupValidationError } from '../apply/ingest-validation'
import { addressBucket } from '../read/address-bucket'
import {
	MAX_TIMER_MS,
	readBodyDeadlineMs,
	routeBodyCeilingMs,
	routeBodyDeadlineMs,
} from '../read/read-body-deadline'
import type { BlobChunkRelayStats } from '../richtext/blob-chunk-relay'
import { BackupIntegrityError } from '../store/server-backup'
import type { FullResyncTarget, ServerStore } from '../store/server-store'
import type { StoreInsights } from '../store/store-insights'
import type { WsWebSocket } from '../transport/ws-server-transport'
import type { KoraSyncServerConfig } from '../types'
import { corsPreflightHeaders, corsResponseHeaders, createOriginPolicy } from './cross-origin'
import type { Deadline } from './deadline'
import { withHostSettings } from './host-settings'
import {
	DEFAULT_MAX_MESSAGE_BYTES,
	KoraSyncServer,
	resolvePerMessageDeflate,
} from './kora-sync-server'
import { isOperationalPath, requestPathname, targetsOperational } from './operational-path'
import { tokensMatch } from './operational-token'
import type { OperationsCommittedHandler } from './operations-committed'
import { NOT_FOUND_ANSWER, answerNotFound, refuseUpgrade } from './plain-answers'
import { type ResponseHeadersConfig, resolveResponseHeaders } from './response-headers'
import type { ProductionHttpRouteContext } from './route-context'
import { InvalidServerConfigError } from './server-config-error'
import { type ShellMeta, applyShellMeta } from './shell-meta'
import { createStaticFileHandler } from './static-files'
import { type TrustProxySetting, resolveClientIp } from './trust-proxy'

/**
 * Configuration for the production server that serves both
 * static files and WebSocket sync on a single port.
 */
export interface ProductionServerConfig {
	/** Server-side operation store */
	store: ServerStore
	/** Port to listen on. Defaults to 3001 or process.env.PORT. */
	port?: number
	/** Directory containing built static files. Defaults to './dist'. */
	staticDir?: string
	/** WebSocket sync path. Defaults to '/kora-sync'. */
	syncPath?: string
	/** Additional KoraSyncServer options */
	syncOptions?: Omit<KoraSyncServerConfig, 'store' | 'port' | 'host' | 'path'>
	/**
	 * Cross-Origin-Embedder-Policy for static and route responses. Defaults to
	 * `credentialless`, which keeps third-party embeds usable while allowing
	 * capable browsers to enable cross-origin isolation. Use `require-corp` only
	 * when every embedded resource explicitly opts in with CORP/CORS headers.
	 */
	crossOriginEmbedderPolicy?: 'credentialless' | 'require-corp' | 'unsafe-none'
	/**
	 * Headers added to every HTTP answer: static files, the app shell, routes and errors. What
	 * a route sets itself wins. A header the server depends on (`Content-Type`, `Cache-Control`,
	 * `Cross-Origin-*-Policy`, CORS, ...) is refused at creation.
	 *
	 * By default only pages of the same origin may frame the app: `X-Frame-Options: SAMEORIGIN`
	 * and `Content-Security-Policy: frame-ancestors 'self'`. A `Content-Security-Policy` with
	 * `frame-ancestors` replaces both; one without it keeps `X-Frame-Options`. An
	 * `X-Frame-Options` of your own also replaces both, and `null` leaves both out.
	 *
	 * @example
	 * ```typescript
	 * responseHeaders: {
	 *   'Content-Security-Policy': "frame-ancestors 'self' https://partner.example.com",
	 *   'Strict-Transport-Security': 'max-age=31536000',
	 * }
	 * ```
	 */
	responseHeaders?: ResponseHeadersConfig
	/**
	 * Optional HTTP route handlers mounted before static file serving.
	 *
	 * This is intentionally framework-agnostic so packages such as
	 * `@korajs/auth` can plug into the production server without requiring
	 * Express, Hono, or another HTTP framework.
	 */
	httpRoutes?: ProductionHttpRoute[]
	/**
	 * Other origins whose pages may call `httpRoutes` (sign-in, app APIs) and `/health` from a
	 * browser engine. Always allowed: native app shells (Tauri's `tauri://localhost` and
	 * `http(s)://tauri.localhost`), the comma-separated `KORA_ALLOWED_ORIGINS` the host sets,
	 * and, outside production, `http://localhost` on any port. Responses never allow
	 * credentials (Kora Auth sends bearer tokens). WebSocket sync is not subject to CORS.
	 */
	allowedOrigins?: readonly string[]
	/**
	 * Optional token protection for operational endpoints.
	 *
	 * When a token is omitted, the matching endpoint group remains public for
	 * backward compatibility. Production apps should set at least adminToken and
	 * backupToken.
	 */
	operationalAuth?: ProductionOperationalAuth
	/** Reports stored files for `/__kora/insights`, when the app keeps a blob store. */
	blobStats?: () => Promise<{ readonly count: number; readonly bytes: number }>
	/**
	 * Where the bytes behind `t.blob()` fields are kept. By default the store the host names
	 * in its environment: `KORA_BLOB_STORE_URL` (S3, or Azure Blob with a managed identity)
	 * or `KORA_BLOB_DIR` (a directory that survives restarts). With neither set, the server
	 * keeps no file bytes. Pass a store to choose one in code, or `false` to keep none.
	 * Ignored when `syncOptions` wires `persistBlobChunk` / `resolveBlobChunk` itself.
	 */
	blobStore?: ContentAddressedBlobStore | false
	/**
	 * Daily sweep of file bytes no live record points at, when the server holds them. A blob
	 * uploaded within the last day is kept, since its record may still be on its way.
	 * `false` turns it off. Defaults to on.
	 */
	blobGarbageCollection?: false | { readonly intervalHours?: number; readonly graceHours?: number }
	/**
	 * Reverse proxies trusted to report the client address in `X-Forwarded-For`,
	 * which becomes `request.ip` (the key `@korajs/auth` rate-limits sign-in by).
	 * A hop count (`1` for a single load balancer in front) or a list of trusted
	 * proxy IPs / CIDR ranges. Defaults to `KORA_TRUST_PROXY` (the same, comma-separated).
	 * When neither is set, the header is ignored and `request.ip`
	 * is the socket address, so a client cannot pick its own rate-limit bucket.
	 * `0`, a negative count or `[]` trusts no proxy: the same as leaving it unset
	 * (the server warns at start), and `KORA_TRUST_PROXY` does not replace it.
	 */
	trustProxy?: TrustProxySetting
	/**
	 * Largest request body a custom HTTP route (`httpRoutes`) accepts, in bytes. A
	 * larger body is refused with 413 before it is buffered (SRV-6), so an
	 * unauthenticated client cannot make the server hold arbitrary amounts of memory.
	 * Defaults to 1 MiB.
	 */
	maxRequestBodyBytes?: number
	/**
	 * Most custom route bodies (`httpRoutes`) read at once. Past it a request with a body is
	 * answered 503 with `Retry-After`, so slow uploads cannot pile up. Each body must also
	 * arrive at a minimum rate (2 s plus 1 s per KiB, at most `routeBodyTimeoutMs`), or it is
	 * answered 408 and the connection is closed.
	 * @default 128
	 */
	maxConcurrentRequestBodies?: number
	/**
	 * The longest a custom route body may take to arrive, in milliseconds (the minimum-rate rule
	 * still cuts off a small body that stalls sooner). A body without `Content-Length` (chunked)
	 * gets this whole time, with no rate check.
	 * @default enough for `maxRequestBodyBytes` at 16 KiB/s after a 2 s grace, at least 30 s (66 s for 1 MiB)
	 */
	routeBodyTimeoutMs?: number
	/**
	 * Largest backup accepted by `/__kora/backup/import`, in bytes. Defaults to 256 MiB.
	 */
	maxBackupBytes?: number
	/**
	 * Which requests for a missing path get the app shell (`index.html`). `'navigation'`
	 * (default): page requests, meaning browser navigations and non-browser clients
	 * (link-preview crawlers, search engines) asking for an extensionless path outside
	 * `/api/` and `/__kora`; an app's own `fetch()` of a missing path stays a 404.
	 * `'strict'`: browser navigations only. `'extensionless'`: also any path without a
	 * file extension, for a service worker that warms app routes with a plain
	 * `fetch(url)`. Never under `/assets/`.
	 */
	spaFallback?: 'navigation' | 'strict' | 'extensionless'
	/**
	 * Per-URL `<head>` metadata for the app shell: title, description and Open Graph
	 * tags, so a shared link previews the page it points at (crawlers do not run the
	 * app's JavaScript). Called whenever the shell is served; return null to keep the
	 * build's `index.html` as is. Values are escaped. A throw serves the unchanged shell.
	 *
	 * @example
	 * ```typescript
	 * shellMeta: async ({ path, kora }) => {
	 *   const slug = path.match(/^\/f\/([^/]+)/)?.[1]
	 *   if (!slug) return null
	 *   const [form] = await kora.query('forms', { where: { slug, status: 'published' } })
	 *   return form ? { title: form.title, description: metaExcerpt(form.description) } : null
	 * }
	 * ```
	 */
	shellMeta?: (request: ProductionShellRequest) => Promise<ShellMeta | null> | ShellMeta | null
}

/** The request the app shell is being served for (see {@link ProductionServerConfig.shellMeta}). */
export interface ProductionShellRequest {
	path: string
	query?: Record<string, string | string[] | undefined>
	headers?: Record<string, string | string[] | undefined>
	ip?: string
	/** Trusted data-plane access, as in custom routes. */
	kora: ProductionHttpRouteContext
}

/** Default largest custom-route request body: 1 MiB. */
export const DEFAULT_MAX_REQUEST_BODY_BYTES = 1024 * 1024
/** The endpoints each operational token protects. */
const OPERATIONAL_PATHS = {
	admin: '/__kora, /__kora/status, /__kora/events',
	metrics: '/__kora/metrics',
	backup: '/__kora/backup/*',
} as const

/** Default largest backup import body: 256 MiB. */
export const DEFAULT_MAX_BACKUP_BYTES = 256 * 1024 * 1024
const INSIGHTS_CACHE_MS = 30_000

export interface ProductionOperationalAuth {
	/**
	 * `'tokens'` (the default): the tokens below protect the operational endpoints, and one the
	 * app leaves out is taken from the host's environment.
	 *
	 * `'disabled'`: the server has no operational endpoint. Every path under `/__kora` answers
	 * `404` before any token is looked at, and the host's token variables are not read. For a
	 * server whose data nobody outside the app may read in bulk, the hosting platform included.
	 * `/health` stays. A token or `allowPublic` beside it throws `InvalidServerConfigError`.
	 *
	 * @example
	 * ```typescript
	 * createProductionServer({ store, operationalAuth: { mode: 'disabled' } })
	 * ```
	 */
	mode?: 'tokens' | 'disabled'
	/** Protects /__kora, /__kora/status, and /__kora/events. Defaults to `KORA_ADMIN_TOKEN`. */
	adminToken?: string
	/** Protects /__kora/metrics. Defaults to `KORA_METRICS_TOKEN`, then adminToken. */
	metricsToken?: string
	/** Protects /__kora/backup/*. Defaults to `KORA_BACKUP_TOKEN`, then adminToken. */
	backupToken?: string
	/**
	 * Lets a hosting platform read `/__kora/insights` and nothing else. Defaults to the
	 * `KORA_INSIGHTS_TOKEN` variable. The metrics and admin tokens are accepted there too.
	 */
	insightsToken?: string
	/**
	 * With `NODE_ENV=production`, an endpoint group whose token is unset is disabled
	 * (`403 OPERATIONAL_ENDPOINT_DISABLED`): backups export or replace every user's data,
	 * and the dashboard lists connected devices. Set this to `true` to serve such groups
	 * without a token anyway (for example behind a network you control). Outside
	 * production, groups without a token stay public, with a startup warning.
	 */
	allowPublic?: boolean
}

export interface ProductionHttpRouteRequest {
	method: string
	path: string
	body?: unknown
	headers?: Record<string, string | string[] | undefined>
	query?: Record<string, string | string[] | undefined>
	ip?: string
	/**
	 * Scoped, validated data-plane access. Use `kora.apply()` to mutate through
	 * the same pipeline as sync (constraints, referential integrity, fan-out) and
	 * `kora.query()` / `kora.findById()` to read materialized state, instead of
	 * writing to the store directly and bypassing those guarantees.
	 */
	kora: ProductionHttpRouteContext
	/**
	 * Group memberships (`grant`, `revoke`, `transfer`), for a schema with `access`
	 * rules: an "accept invitation" route grants the membership here. See
	 * `KoraSyncServer.access`.
	 */
	access: AccessApi
}

export interface ProductionHttpRouteResponse {
	status: number
	/** JSON body (the default). Ignored when `html` or `raw` is set. */
	body?: unknown
	/** An HTML document, sent as `text/html; charset=utf-8`. */
	html?: string
	/** Bytes or text sent as is; set `Content-Type` in `headers` (default `application/octet-stream`). */
	raw?: string | Uint8Array
	headers?: Record<string, string>
}

export interface ProductionHttpRoute {
	/** URL path prefix, for example `/auth`. */
	path: string
	handle(request: ProductionHttpRouteRequest): Promise<ProductionHttpRouteResponse>
	/**
	 * Counts this route reports in `/__kora/insights`, under `http[key]`, such as the sign-in
	 * activity of `@korajs/auth` (`httpRoutes: [auth.httpRoute]`). Only numbers in objects up
	 * to four levels deep are kept; anything else is dropped.
	 */
	insights?: { readonly key: string; read(): unknown }
}

/**
 * A production server handle returned by createProductionServer.
 */
export interface ProductionServer {
	/**
	 * Start listening. Returns the URL the server is available at, with the port it
	 * actually bound (pass `port: 0` to let the OS pick a free one).
	 */
	start(): Promise<string>
	/** Stop the server gracefully. */
	stop(): Promise<void>
	/**
	 * Trusted, scoped data-plane access for server-side callers that have no HTTP
	 * request — background jobs, scheduled tasks, seeding scripts.
	 *
	 * `kora.apply()` runs the mutation through the exact same validated pipeline as
	 * sync (Tier 2 constraints, referential integrity, materialization, and fan-out
	 * to connected clients), and `kora.query()` / `kora.findById()` read
	 * materialized state. This is the same context handed to custom HTTP routes as
	 * `request.kora`, so a job and a request share one code path and one set of
	 * guarantees instead of the job writing to the store directly and silently
	 * bypassing validation.
	 */
	kora: ProductionHttpRouteContext
	/**
	 * Group memberships for a schema with `access` rules: `grant`, `revoke`, `transfer`
	 * and `sweepExpired` (see `KoraSyncServer.access`). For background jobs and scripts;
	 * custom routes get the same object as `request.access`.
	 */
	access: AccessApi
	/**
	 * Every blob reference still reachable from a live record across all
	 * collections that declare a `blob` field. This is the live set for
	 * garbage-collecting the server's central blob store: pass it to
	 * `collectBlobGarbage(blobStore, refs)` from `@korajs/store` on a schedule to
	 * reclaim bytes no record points at any more.
	 *
	 * @returns Every live blob reference the server can currently see.
	 */
	getLiveBlobRefs(): Promise<BlobRef[]>
	/**
	 * Re-resolve one user's grant on their live sync sessions now. Call it after a
	 * membership change (an invitation accepted, a collaborator removed): a session
	 * whose scope changed ends with a retriable `SCOPE_CHANGED` and its client
	 * reconnects with the new grant, applying its `scopeExit` policy. See
	 * `KoraSyncServer.refreshScopes`.
	 *
	 * @param userId - The user whose grant changed
	 * @returns The number of sessions ended
	 */
	refreshScopes(userId: string): Promise<number>
	/**
	 * Re-validate every live sync session's credential and grant now (the pass that
	 * otherwise runs every `sessionRevalidationIntervalMs`). See
	 * `KoraSyncServer.revalidateSessions`.
	 *
	 * @returns The number of sessions ended
	 */
	revalidateSessions(): Promise<number>
	/**
	 * End every live sync session whose access rules are no longer in force: the store is
	 * rebuilding its membership index, or rebuilt it since the session compiled its grant.
	 * Each client reconnects and is re-scoped. Call it after restoring a backup with
	 * `store.importBackup(...)` yourself (the `/__kora/backup` restore and every delivery
	 * poll already do). See `KoraSyncServer.revalidateAccessSessions`.
	 */
	revalidateAccessSessions(): Promise<void>
	/**
	 * Make every device of a user (`{ userId }`), or one device (`{ nodeId }`), download
	 * its data again from the start of the delivery stream at its next connection, and
	 * end its live sessions on this instance so they reconnect now. Unsent writes on the
	 * device are kept. Use it to repair devices after a server-side fix (for example
	 * records a device kept although it lost access to them); re-scoping does not repair
	 * those. Devices connected to other instances resync when they next connect. See
	 * `KoraSyncServer.forceFullResync`.
	 *
	 * @param target - `userId`: every device of that user; `nodeId`: one device node
	 * @returns The number of live sessions this instance ended
	 * @throws {KoraError} `INVALID_RESYNC_TARGET` without a user or node id;
	 *   `FULL_RESYNC_UNSUPPORTED` when the store cannot record resync requests
	 *
	 * @example
	 * ```typescript
	 * await server.forceFullResync({ userId: 'u1' })
	 * ```
	 */
	forceFullResync(target: FullResyncTarget): Promise<number>
	/**
	 * Run `handler` once per batch of operations committed on this instance, after the
	 * commit: device uploads (`source: 'sync'`, with the session's auth context) and
	 * server-authored writes (`source: 'server'`). A backup restore through
	 * `/__kora/backup/import` does not call it. Same as `syncOptions.onOperationsCommitted`;
	 * see `KoraSyncServer.onOperationsCommitted`.
	 *
	 * @param handler - Called with the committed operations and where they came from
	 * @returns A function that removes the handler
	 */
	onOperationsCommitted(handler: OperationsCommittedHandler): () => void
}

/** How long an oversized body is drained after its 413 before the connection is cut. */
const TOO_LARGE_DRAIN_MS = 5_000
/** How much of an oversized body is drained (and discarded) after its 413. */
const TOO_LARGE_DRAIN_BYTES = 64 * 1024 * 1024

/**
 * @internal Tests read the number of custom route bodies being read through this key, to wait
 * on the server's state instead of on time. Not part of the API.
 */
export const ROUTE_BODIES_IN_FLIGHT = Symbol.for('kora.productionServer.routeBodiesInFlight')

/**
 * @internal The deadline this server gives a custom route body of a declared size (the function
 * its request path uses), so tests check the configured ceiling without measuring time.
 */
export const ROUTE_BODY_DEADLINE_MS = Symbol.for('kora.productionServer.routeBodyDeadlineMs')

/**
 * Everything a production server does with a request except listening for one.
 * `createProductionServer` puts one behind a port; `createSharedServer` puts several behind one
 * port and picks by host name.
 *
 * @internal
 */
export interface ProductionRuntime {
	readonly syncServer: KoraSyncServer
	/** What the server handle offers beside `start` and `stop`. */
	readonly handle: Omit<ProductionServer, 'start' | 'stop'>
	/** Before listening: startup warnings, the file sweep, the WebSocket acceptor. */
	prepare(): Promise<void>
	/** Answer one request. Never rejects. */
	answer(
		req: import('node:http').IncomingMessage,
		res: import('node:http').ServerResponse,
	): Promise<void>
	/** Accept a sync connection, or end one that is for no path of this server. After `prepare`. */
	upgrade(
		req: import('node:http').IncomingMessage,
		socket: import('node:stream').Duplex,
		head: Buffer,
	): void
	/**
	 * Refuse new sync work with `refusal`, let the messages already received finish, end every
	 * session and wait for its socket to close. Resolves with the messages still unhandled.
	 * The deadline may be brought forward meanwhile.
	 */
	drain(deadline: Deadline, refusal: { code: string; message: string }): Promise<number>
	/** Stops the sweep and the sync server, and ends the dashboard feeds. */
	stop(): Promise<void>
	/** Cut the sync sockets whose client never answered the close. After `stop`. */
	terminateSockets(): void
	routeBodiesInFlight(): number
	routeBodyDeadlineFor(contentLength: number): number
}

/** How long a drain waits for clients to answer the close of their socket. */
const SOCKET_CLOSE_WAIT_MS = 1_000

/**
 * @internal See {@link ProductionRuntime}.
 * @param name - Names this runtime in what is logged outside its logger, when there are several
 */
export function createProductionRuntime(
	appConfig: ProductionServerConfig,
	name?: string,
): ProductionRuntime {
	// KORA_TRUST_PROXY and the operational tokens the host sets fill what the app left out.
	const config = withHostSettings(appConfig)
	const staticDir = config.staticDir ?? './dist'
	const syncPath = config.syncPath ?? '/kora-sync'
	const readPath = `${syncPath.replace(/\/+$/, '')}/read`
	// Read bodies being received. Cached principals have a pool of their own so a flood of
	// senders that stall before authenticating cannot starve them; per trusted address and for
	// clients with no trusted address the cold pool is smaller still.
	const readBodies = { cold: 0, cached: 0, unattributed: 0 }
	const readBodiesByAddress = new Map<string, number>()
	const readBodiesByPrincipal = new Map<string, number>()
	// Validated by withHostSettings: no /__kora endpoint exists on this server.
	const operationalDisabled = config.operationalAuth?.mode === 'disabled'
	if (operationalDisabled && isOperationalPath(syncPath)) {
		throw new InvalidServerConfigError(
			'syncPath',
			syncPath,
			"a path outside /__kora when operationalAuth.mode is 'disabled'",
		)
	}
	const crossOriginEmbedderPolicy = config.crossOriginEmbedderPolicy ?? 'credentialless'
	const originPolicy = createOriginPolicy(config.allowedOrigins)
	const responseHeaders = resolveResponseHeaders(config.responseHeaders)

	// Files go where the host says, unless the app wired blob handling itself.
	const wiresBlobsItself =
		config.syncOptions?.persistBlobChunk !== undefined ||
		config.syncOptions?.resolveBlobChunk !== undefined
	const blobStore = resolveServerBlobStore(config, process.env)
	const syncServer = new KoraSyncServer({
		store: config.store,
		enableDashboard: !operationalDisabled,
		...(blobStore ? toServerBlobCallbacks(blobStore) : {}),
		...config.syncOptions,
	})
	let blobSweep: ReturnType<typeof setInterval> | null = null
	let blobSweepStart: ReturnType<typeof setTimeout> | null = null

	// Scoped, validated data-plane access handed to every custom HTTP route as
	// `request.kora`, exposed on the handle as `server.kora`, and used by the
	// operation validator. One shared context (it holds no per-request state).
	const routeContext = syncServer.getKoraContext()

	let wss: import('ws').WebSocketServer | null = null
	// Open dashboard feeds (/__kora/events): never-ending responses that `stop()` must
	// end, or `httpServer.close()` would wait for them forever.
	const eventStreams = new Set<import('node:http').ServerResponse>()

	let cachedInsights: {
		readonly at: number
		readonly value: Promise<StoreInsights | null>
	} | null = null

	/** The store's aggregates scan the operation log, so repeated reads share one result. */
	async function readInsights(): Promise<Record<string, unknown>> {
		const now = Date.now()
		if (!cachedInsights || now - cachedInsights.at > INSIGHTS_CACHE_MS) {
			const value = syncServer.getInsights()
			cachedInsights = { at: now, value }
			value.catch(() => {
				cachedInsights = null
			})
		}
		const snapshot = syncServer.getMetricsCollector().getSnapshot(0)
		const [stored, blobs, status] = await Promise.all([
			cachedInsights.value,
			config.blobStats?.() ?? null,
			syncServer.getStatus(),
		])
		return {
			version: 1,
			generatedAt: now,
			server: {
				version: status.version,
				uptimeMs: snapshot.uptime,
				schemaVersion: snapshot.schemaVersion,
				connectedDevices: snapshot.connectedClients,
				peakConnections: snapshot.peakConnections,
				connectionsTotal: snapshot.connectionsTotal,
				operationsReceived: snapshot.operationsReceived,
				duplicateOperations: snapshot.duplicateOperationsReceived,
				rejectedOperations: snapshot.rejectedOperations,
				forgedDuplicates: snapshot.forgedDuplicates,
				withheldDeliveries: snapshot.withheldDeliveries,
				bytesReceived: snapshot.bytesReceived,
				bytesSent: snapshot.bytesSent,
				errors: snapshot.errorCount,
			},
			stored,
			blobs,
			files: fileDelivery(syncServer.getFileDeliveryStats()),
			http: await routeInsights(config.httpRoutes ?? []),
		}
	}

	function getOperationalToken(kind: 'admin' | 'metrics' | 'backup'): string | undefined {
		const auth = config.operationalAuth
		if (!auth || operationalDisabled) return undefined
		if (kind === 'metrics') return auth.metricsToken || auth.adminToken
		if (kind === 'backup') return auth.backupToken || auth.adminToken
		return auth.adminToken
	}

	function extractRequestToken(req: import('node:http').IncomingMessage): string | null {
		const authorization = req.headers.authorization
		if (authorization?.startsWith('Bearer ')) {
			return authorization.slice('Bearer '.length).trim()
		}

		const headerNames = ['x-kora-admin-token', 'x-kora-metrics-token', 'x-kora-backup-token']
		for (const name of headerNames) {
			const value = req.headers[name]
			if (typeof value === 'string' && value.length > 0) return value
			if (Array.isArray(value) && typeof value[0] === 'string' && value[0].length > 0) {
				return value[0]
			}
		}

		return null
	}

	// Decided once, at creation: an operational group without a token is disabled in
	// production unless the app opted in (F5).
	const production = process.env.NODE_ENV === 'production'
	const allowPublic = config.operationalAuth?.allowPublic === true
	const OPERATIONAL_GROUPS = ['admin', 'metrics', 'backup'] as const
	const unprotectedGroups = operationalDisabled
		? []
		: OPERATIONAL_GROUPS.filter((kind) => !getOperationalToken(kind))

	function isOperationalRequestAllowed(
		req: import('node:http').IncomingMessage,
		res: import('node:http').ServerResponse,
		kind: 'admin' | 'metrics' | 'backup',
	): boolean {
		// The request handler never gets here when they are switched off; this refuses anyway, so
		// an endpoint added without that check stays shut.
		if (operationalDisabled) {
			answerNotFound(req, res)
			return false
		}
		const expected = getOperationalToken(kind)
		if (!expected) {
			if (!production || allowPublic) return true
			res.writeHead(403, { 'Content-Type': 'application/json' })
			res.end(
				JSON.stringify({
					error: `This operational endpoint is disabled: no ${kind === 'admin' ? 'adminToken' : `${kind}Token or adminToken`} is configured and NODE_ENV is production.`,
					code: 'OPERATIONAL_ENDPOINT_DISABLED',
					fix: 'Set operationalAuth tokens in createProductionServer, or operationalAuth.allowPublic: true to serve it without one.',
				}),
			)
			return false
		}
		if (tokensMatch(extractRequestToken(req), expected)) return true
		rejectUnauthorized(res)
		return false
	}

	function rejectUnauthorized(res: import('node:http').ServerResponse): void {
		res.writeHead(401, {
			'Content-Type': 'application/json',
			'WWW-Authenticate': 'Bearer realm="kora"',
		})
		res.end(JSON.stringify({ error: 'Unauthorized' }))
	}

	/**
	 * Format the metrics snapshot as Prometheus exposition format.
	 * Zero-dependency — no prom-client needed.
	 */
	function formatPrometheusMetrics(): string {
		const status = syncServer.getMetricsCollector().getSnapshot(0)
		const lines: string[] = [
			'# HELP kora_connected_clients Current number of connected clients',
			'# TYPE kora_connected_clients gauge',
			`kora_connected_clients ${status.connectedClients}`,
			'',
			'# HELP kora_peak_connections Peak number of simultaneous connections since server start',
			'# TYPE kora_peak_connections gauge',
			`kora_peak_connections ${status.peakConnections}`,
			'',
			'# HELP kora_connections_total Total number of connections handled since server start',
			'# TYPE kora_connections_total counter',
			`kora_connections_total ${status.connectionsTotal}`,
			'',
			'# HELP kora_operations_received_total Total operations received from clients',
			'# TYPE kora_operations_received_total counter',
			`kora_operations_received_total ${status.operationsReceived}`,
			'',
			'# HELP kora_operation_batches_received_total Total operation batches received from clients',
			'# TYPE kora_operation_batches_received_total counter',
			`kora_operation_batches_received_total ${status.batchesReceived}`,
			'',
			'# HELP kora_unique_operations_received_total Newly materialized operations received from clients',
			'# TYPE kora_unique_operations_received_total counter',
			`kora_unique_operations_received_total ${status.uniqueOperationsReceived}`,
			'',
			'# HELP kora_duplicate_operations_received_total Duplicate operations received from clients',
			'# TYPE kora_duplicate_operations_received_total counter',
			`kora_duplicate_operations_received_total ${status.duplicateOperationsReceived}`,
			'',
			'# HELP kora_rejected_operations_total Operations rejected before authoritative materialization',
			'# TYPE kora_rejected_operations_total counter',
			`kora_rejected_operations_total ${status.rejectedOperations}`,
			'',
			'# HELP kora_operations_sent_total Total operations sent to clients',
			'# TYPE kora_operations_sent_total counter',
			`kora_operations_sent_total ${status.operationsSent}`,
			'',
			'# HELP kora_bytes_received_total Total bytes received from clients',
			'# TYPE kora_bytes_received_total counter',
			`kora_bytes_received_total ${status.bytesReceived}`,
			'',
			'# HELP kora_bytes_sent_total Total bytes sent to clients',
			'# TYPE kora_bytes_sent_total counter',
			`kora_bytes_sent_total ${status.bytesSent}`,
			'',
			'# HELP kora_errors_total Total errors since server start',
			'# TYPE kora_errors_total counter',
			`kora_errors_total ${status.errorCount}`,
			'',
			'# HELP kora_uptime_seconds Server uptime in seconds',
			'# TYPE kora_uptime_seconds gauge',
			`kora_uptime_seconds ${Math.floor(status.uptime / 1000)}`,
			'',
			'# HELP kora_schema_version Schema version the server expects',
			'# TYPE kora_schema_version gauge',
			`kora_schema_version ${status.schemaVersion}`,
			'',
		]
		return lines.join('\n')
	}

	// Checked here, at creation: NaN would turn a limit off (it never compares as reached) and 0
	// would refuse every request it covers.
	const maxRequestBodyBytes = positiveInteger(
		'maxRequestBodyBytes',
		config.maxRequestBodyBytes,
		DEFAULT_MAX_REQUEST_BODY_BYTES,
	)
	const maxConcurrentRequestBodies = positiveInteger(
		'maxConcurrentRequestBodies',
		config.maxConcurrentRequestBodies,
		128,
	)
	// The longest a custom route body may take: configured, or long enough for the largest
	// allowed body to arrive over a slow link.
	const routeBodyCeiling =
		config.routeBodyTimeoutMs === undefined
			? routeBodyCeilingMs(maxRequestBodyBytes)
			: timerMilliseconds('routeBodyTimeoutMs', config.routeBodyTimeoutMs)
	let routeBodiesInFlight = 0
	const routeBodyDeadlineFor = (contentLength: number): number =>
		routeBodyDeadlineMs(contentLength, routeBodyCeiling)
	const maxBackupBytes = positiveInteger(
		'maxBackupBytes',
		config.maxBackupBytes,
		DEFAULT_MAX_BACKUP_BYTES,
	)

	/**
	 * Read a request body of at most `limit` bytes. Resolves null when the body (or its
	 * declared Content-Length) is larger: the caller answers 413, and nothing past the
	 * limit is buffered (SRV-6). Also resolves null when the client goes away before the
	 * body ends: a partial body is never handed on (a cut-off backup upload restored in
	 * replace mode would otherwise clear the store), and the 413 goes to a closed socket.
	 */
	function readBodyBuffer(
		req: import('node:http').IncomingMessage,
		limit: number,
	): Promise<Buffer | null> {
		const declared = Number(req.headers['content-length'])
		if (Number.isFinite(declared) && declared > limit) return Promise.resolve(null)
		return new Promise((resolve) => {
			const chunks: Buffer[] = []
			let received = 0
			let settled = false
			const finish = (value: Buffer | null): void => {
				if (settled) return
				settled = true
				resolve(value)
			}
			req.on('data', (chunk: Buffer) => {
				if (settled) return
				received += chunk.byteLength
				if (received > limit) {
					chunks.length = 0
					// Stop reading; the caller replies 413 and then drops the connection.
					req.pause()
					finish(null)
					return
				}
				chunks.push(chunk)
			})
			req.on('end', () => finish(Buffer.concat(chunks)))
			// A raw http.IncomingMessage starts paused: attaching 'data'/'end'
			// listeners alone does not put it in flowing mode. Without an
			// explicit resume(), 'data' never fires, 'end' fires immediately with
			// zero chunks, and every POST body silently reads back as empty —
			// which is exactly what broke httpRoutes handlers (including
			// @korajs/auth's signup/signin) reading `req.body`. Guard with
			// `readableFlowing` so this stays a no-op if the stream is already
			// flowing (e.g. a future caller that reads it differently).
			if (!req.readableFlowing) {
				req.resume()
			}
			// If the client disconnects mid-upload, `end` never fires; resolve
			// instead of leaving the request hung forever, but never with the
			// partial body. `close` after a normal `end` is a no-op (settled).
			const abandon = (): void => {
				chunks.length = 0
				finish(null)
			}
			req.on('error', abandon)
			req.on('close', abandon)
		})
	}

	/**
	 * Answer 413, then discard what the client is still sending and close. Destroying the
	 * socket right after the reply made a client that was still uploading see a reset
	 * connection instead of the 413 (#150). The rest of the body is read and dropped, never
	 * buffered, for at most TOO_LARGE_DRAIN_MS and TOO_LARGE_DRAIN_BYTES; past either the
	 * connection is cut.
	 */
	function rejectTooLarge(
		req: import('node:http').IncomingMessage,
		res: import('node:http').ServerResponse,
		limit: number,
	): void {
		// No `Connection: close`: Node would close the socket as soon as the reply is
		// written, with the upload still arriving, and TCP answers unread data with a reset.
		res.writeHead(413, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ error: 'Payload too large', maxBytes: limit }))
		let drained = 0
		const cut = (): void => {
			clearTimeout(timer)
			req.destroy()
		}
		const timer = setTimeout(cut, TOO_LARGE_DRAIN_MS)
		timer.unref?.()
		req.on('data', (chunk: Buffer) => {
			drained += chunk.byteLength
			if (drained > TOO_LARGE_DRAIN_BYTES) cut()
		})
		req.on('end', () => clearTimeout(timer))
		req.on('close', () => clearTimeout(timer))
		req.resume()
	}

	async function readJsonBody(
		req: import('node:http').IncomingMessage,
	): Promise<{ tooLarge: true } | { tooLarge: false; body: unknown }> {
		const buffer = await readBodyBuffer(req, maxRequestBodyBytes)
		if (buffer === null) return { tooLarge: true }
		if (buffer.byteLength === 0) return { tooLarge: false, body: undefined }
		try {
			return { tooLarge: false, body: JSON.parse(buffer.toString('utf8')) as unknown }
		} catch {
			return { tooLarge: false, body: undefined }
		}
	}

	function matchesRoutePrefix(pathname: string, prefix: string): boolean {
		const normalizedPrefix = normalizeRoutePath(prefix)
		return pathname === normalizedPrefix || pathname.startsWith(`${normalizedPrefix}/`)
	}

	function normalizeRoutePath(path: string): string {
		const prefixed = path.startsWith('/') ? path : `/${path}`
		return prefixed.length > 1 ? prefixed.replace(/\/+$/, '') : prefixed
	}

	function getClientIp(req: import('node:http').IncomingMessage): string | undefined {
		return resolveClientIp(
			req.socket.remoteAddress,
			req.headers['x-forwarded-for'],
			config.trustProxy,
		)
	}

	function getQuery(url: URL): Record<string, string | string[] | undefined> {
		const query: Record<string, string | string[] | undefined> = {}
		for (const [key, value] of url.searchParams) {
			const existing = query[key]
			if (existing === undefined) {
				query[key] = value
			} else if (Array.isArray(existing)) {
				existing.push(value)
			} else {
				query[key] = [existing, value]
			}
		}
		return query
	}

	function writeJsonResponse(
		res: import('node:http').ServerResponse,
		result: ProductionHttpRouteResponse,
	): void {
		if (result.headers) responseHeaders.yieldTo(res, result.headers)
		if (result.raw !== undefined) {
			res.writeHead(result.status, {
				'Content-Type': 'application/octet-stream',
				...(result.headers ?? {}),
			})
			res.end(result.raw)
			return
		}
		if (result.html !== undefined) {
			res.writeHead(result.status, {
				'Content-Type': 'text/html; charset=utf-8',
				...(result.headers ?? {}),
			})
			res.end(result.html)
			return
		}
		const headers = {
			'Content-Type': 'application/json',
			...(result.headers ?? {}),
		}
		res.writeHead(result.status, headers)
		res.end(JSON.stringify(result.body ?? null))
	}

	const handle: ProductionRuntime['handle'] = {
		kora: routeContext,
		access: syncServer.access,

		getLiveBlobRefs(): Promise<BlobRef[]> {
			return syncServer.getLiveBlobRefs()
		},

		revalidateAccessSessions(): Promise<void> {
			return syncServer.revalidateAccessSessions()
		},
		refreshScopes(userId: string): Promise<number> {
			return syncServer.refreshScopes(userId)
		},

		revalidateSessions(): Promise<number> {
			return syncServer.revalidateSessions()
		},

		forceFullResync(target: FullResyncTarget): Promise<number> {
			return syncServer.forceFullResync(target)
		},

		onOperationsCommitted(handler: OperationsCommittedHandler): () => void {
			return syncServer.onOperationsCommitted(handler)
		},
	}

	/** What a start does before it listens: warnings, the file sweep, the WebSocket acceptor. */
	async function prepare(): Promise<void> {
		if (config.trustProxy === undefined && config.syncOptions?.readThrough?.enabled !== false) {
			syncServer.getLogger().log({
				timestamp: Date.now(),
				level: 'warn',
				event: 'read.trust_proxy_unset',
				details: {
					message:
						"trustProxy is not set, so every client behind a reverse proxy or platform router (Fly, Railway, ...) has the proxy's address. The read endpoint therefore has no per-address protection against failed sign-ins (authentication is bounded per token and globally instead), and every anonymous read (a server without auth) shares one bucket. Set trustProxy to the number of proxy hops.",
				},
			})
		}
		if (unprotectedGroups.length > 0) {
			const paths = unprotectedGroups.map((kind) => OPERATIONAL_PATHS[kind]).join(', ')
			syncServer.getLogger().log({
				timestamp: Date.now(),
				level: 'warn',
				event: 'server.operational_endpoints_unprotected',
				details: {
					groups: unprotectedGroups,
					disabled: production && !allowPublic,
					message:
						production && !allowPublic
							? `Operational endpoints without a token are disabled (${paths}). Set operationalAuth.adminToken and backupToken to use them.`
							: `Operational endpoints without a token are PUBLIC (${paths}). Set operationalAuth.adminToken and backupToken before exposing this server.`,
				},
			})
		}
		if (blobStore) {
			const location = (blobStore as { location?: string }).location
			syncServer.getLogger().log({
				timestamp: Date.now(),
				level: 'info',
				event: 'server.blob_store',
				details: { location: location ?? 'configured in code' },
			})
			const sweep = config.blobGarbageCollection
			if (sweep !== false) {
				const intervalMs = Math.max(1, sweep?.intervalHours ?? 24) * 60 * 60 * 1000
				const graceMs = Math.max(0, sweep?.graceHours ?? 24) * 60 * 60 * 1000
				let running = false
				const run = (): void => {
					if (running) return
					running = true
					void (async () => {
						try {
							const result = await collectBlobGarbage(
								blobStore,
								await syncServer.getLiveBlobRefs(),
								{ graceMs },
							)
							syncServer.getLogger().log({
								timestamp: Date.now(),
								level: 'info',
								event: 'server.blob_gc',
								details: {
									scanned: result.scanned,
									live: result.live,
									collected: result.collected,
								},
							})
						} catch (error) {
							syncServer.getLogger().log({
								timestamp: Date.now(),
								level: 'warn',
								event: 'server.blob_gc_failed',
								details: { message: error instanceof Error ? error.message : String(error) },
							})
						} finally {
							running = false
						}
					})()
				}
				// The first sweep waits a little, so a restart loop never turns into a sweep loop.
				blobSweepStart = setTimeout(run, 15 * 60 * 1000)
				blobSweepStart.unref?.()
				blobSweep = setInterval(run, intervalMs)
				blobSweep.unref?.()
			}
		} else if (
			process.env.NODE_ENV === 'production' &&
			!wiresBlobsItself &&
			config.blobStore !== false
		) {
			syncServer.getLogger().log({
				timestamp: Date.now(),
				level: 'info',
				event: 'server.blob_store_none',
				details: {
					message:
						'No file store: uploaded files (t.blob() fields) stay on devices only. Set KORA_BLOB_STORE_URL or KORA_BLOB_DIR to keep them on the server.',
				},
			})
		}
		const { WebSocketServer } = await import('ws')
		wss = new WebSocketServer({
			noServer: true,
			maxPayload: config.syncOptions?.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES,
			perMessageDeflate: resolvePerMessageDeflate(config.syncOptions?.perMessageDeflate),
		})
	}

	const shellMeta = config.shellMeta
	const serveStatic = createStaticFileHandler(staticDir, {
		...(config.spaFallback ? { spaFallback: config.spaFallback } : {}),
		...(shellMeta
			? {
					transformShell: async (req, pathname, html) => {
						const url = new URL(req.url || '/', 'http://localhost')
						const meta = await shellMeta({
							path: pathname,
							query: getQuery(url),
							headers: req.headers,
							ip: getClientIp(req),
							kora: routeContext,
						})
						return meta ? applyShellMeta(html, meta) : null
					},
				}
			: {}),
	})

	/** Answer one request. Never rejects: a failure is that request's own 500. */
	async function answer(
		req: import('node:http').IncomingMessage,
		res: import('node:http').ServerResponse,
	): Promise<void> {
		try {
			await handleRequest(req, res)
		} catch (error) {
			// http.createServer never awaits its request listener, so a
			// callback that rejects becomes an unhandled promise rejection
			// process-wide, and Node's default `--unhandled-rejections=throw`
			// crashes the entire server. One bad request (malformed body,
			// a buggy custom httpRoute handler, anything unexpected) must
			// only fail that one response, never take the whole process
			// down with it.
			console.error(
				`[kora] Unhandled error in HTTP request handler${name === undefined ? '' : ` of ${name}`}:`,
				error,
			)
			if (!res.headersSent) {
				res.writeHead(500, { 'Content-Type': 'application/json' })
				res.end(JSON.stringify({ error: 'Internal server error' }))
			} else if (!res.writableEnded) {
				res.end()
			}
		}
	}

	async function handleRequest(
		req: import('node:http').IncomingMessage,
		res: import('node:http').ServerResponse,
	): Promise<void> {
		responseHeaders.apply(res)
		// COOP/COEP headers required for SharedArrayBuffer (OPFS persistence)
		res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
		res.setHeader('Cross-Origin-Embedder-Policy', crossOriginEmbedderPolicy)

		// ── Operational endpoints switched off ───────────────────────
		// Before CORS, routes and files, and before the Host header is read (a malformed one
		// throws below): no spelling of /__kora gets another answer.
		if (operationalDisabled && targetsOperational(req.url, requestPathname(req.url))) {
			answerNotFound(req, res)
			return
		}
		const url = new URL(req.url || '/', `http://${req.headers.host}`)

		const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined
		const crossOrigin = originPolicy.allows(origin) ? origin : null
		const customRoute = config.httpRoutes?.find((route) =>
			matchesRoutePrefix(url.pathname, route.path),
		)

		// ── Cross-origin calls from native app shells (cross-origin.ts) ──
		if (crossOrigin && (customRoute || url.pathname === '/health')) {
			const requestedMethod = req.headers['access-control-request-method']
			if (req.method === 'OPTIONS' && requestedMethod) {
				const requestedHeaders = req.headers['access-control-request-headers']
				res.writeHead(
					204,
					corsPreflightHeaders(
						crossOrigin,
						Array.isArray(requestedHeaders) ? requestedHeaders.join(',') : requestedHeaders,
					),
				)
				res.end()
				return
			}
			for (const [name, value] of Object.entries(corsResponseHeaders(crossOrigin))) {
				res.setHeader(name, value)
			}
		}

		// ── Health check ──────────────────────────────────────────────
		if (url.pathname === '/health') {
			const status = await syncServer.getStatus()
			res.writeHead(200, { 'Content-Type': 'application/json' })
			res.end(
				JSON.stringify({
					status: 'ok',
					version: status.version,
					// Public, so booleans and numbers only: `kora doctor --production --url`
					// reads these without credentials.
					authRequired: status.authRequired,
					protocolVersion: status.protocolVersion,
					uptime: status.uptime,
					connectedClients: status.connectedClients,
					totalOperations: status.totalOperations,
					timestamp: Date.now(),
				}),
			)
			return
		}

		// ── Status endpoint ───────────────────────────────────────────
		if (url.pathname === '/__kora/status') {
			if (!isOperationalRequestAllowed(req, res, 'admin')) return
			const status = await syncServer.getStatus()
			res.writeHead(200, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify(status, null, 2))
			return
		}

		// ── Operator insights ─────────────────────────────────────────
		// Counts, timings, and schema names only, so it can be read without data access.
		if (url.pathname === '/__kora/insights') {
			const insightsToken = operationalDisabled ? undefined : config.operationalAuth?.insightsToken
			if (
				!(insightsToken && tokensMatch(extractRequestToken(req), insightsToken)) &&
				!isOperationalRequestAllowed(req, res, 'metrics')
			)
				return
			res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
			res.end(JSON.stringify(await readInsights()))
			return
		}

		// ── Prometheus metrics endpoint ───────────────────────────────
		if (url.pathname === '/__kora/metrics') {
			if (!isOperationalRequestAllowed(req, res, 'metrics')) return
			res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' })
			res.end(formatPrometheusMetrics())
			return
		}

		// ── Server-Sent Events endpoint ───────────────────────────────
		if (url.pathname === '/__kora/events') {
			if (!isOperationalRequestAllowed(req, res, 'admin')) return
			res.writeHead(200, {
				'Content-Type': 'text/event-stream',
				'Cache-Control': 'no-cache',
				Connection: 'keep-alive',
				'X-Accel-Buffering': 'no',
			})

			eventStreams.add(res)
			res.on('close', () => eventStreams.delete(res))

			// Send initial status event
			const status = await syncServer.getStatus()
			// A client gone during the await has already closed: starting the poll
			// below would leave it running for the life of the process.
			if (res.destroyed || res.writableEnded) return
			res.write(`event: status\ndata: ${JSON.stringify(status)}\n\n`)

			// Poll metrics periodically and push as SSE events
			const interval = setInterval(async () => {
				try {
					const s = await syncServer.getStatus()
					res.write(`event: status\ndata: ${JSON.stringify(s)}\n\n`)
				} catch {
					// Connection may have closed
				}
			}, 2000)
			res.on('close', () => clearInterval(interval))

			return
		}

		// ── Dashboard HTML ────────────────────────────────────────────
		if (url.pathname === '/__kora' || url.pathname === '/__kora/') {
			if (!isOperationalRequestAllowed(req, res, 'admin')) return
			const status = await syncServer.getStatus()
			res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
			res.end(renderDashboardHtml(status))
			return
		}

		// ── Backup export ─────────────────────────────────────────────
		if (url.pathname === '/__kora/backup/export' && req.method === 'POST') {
			if (!isOperationalRequestAllowed(req, res, 'backup')) return
			try {
				const backup = await config.store.exportBackup()
				res.writeHead(200, {
					'Content-Type': 'application/octet-stream',
					'Content-Disposition': `attachment; filename="kora-backup-${Date.now()}.kora"`,
					'Content-Length': String(backup.byteLength),
				})
				res.end(Buffer.from(backup))
			} catch (error) {
				res.writeHead(500, { 'Content-Type': 'application/json' })
				res.end(JSON.stringify({ error: 'Backup failed', message: (error as Error).message }))
			}
			return
		}

		// ── Backup import ─────────────────────────────────────────────
		if (url.pathname === '/__kora/backup/import' && req.method === 'POST') {
			if (!isOperationalRequestAllowed(req, res, 'backup')) return
			try {
				const body = await readBodyBuffer(req, maxBackupBytes)
				if (body === null) {
					rejectTooLarge(req, res, maxBackupBytes)
					return
				}
				const merge = url.searchParams.get('merge') === 'true'
				const result = await config.store.importBackup(
					new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
					merge,
				)
				// A replace-mode restore rebuilds the membership index: sessions
				// compiled before it reconnect and are re-scoped (access rules).
				await syncServer.revalidateAccessSessions().catch((error: unknown) => {
					// The restore succeeded; the next delivery poll retries this.
					syncServer.getLogger().log({
						timestamp: Date.now(),
						level: 'warn',
						event: 'access.revalidate_failed',
						details: { error: error instanceof Error ? error.message : String(error) },
					})
				})
				res.writeHead(result.success ? 200 : 400, { 'Content-Type': 'application/json' })
				res.end(JSON.stringify(result))
			} catch (error) {
				// A backup that is truncated or fails its checksum, or whose operations
				// fail ingest validation (far-future timestamps, malformed sequence
				// numbers), is the caller's input, not a server fault: 400 with the
				// details (SYNC-7).
				const invalid =
					error instanceof BackupValidationError || error instanceof BackupIntegrityError
				res.writeHead(invalid ? 400 : 500, { 'Content-Type': 'application/json' })
				res.end(
					JSON.stringify({
						error: 'Restore failed',
						message: (error as Error).message,
						...(invalid ? { code: error.code, details: error.context } : {}),
					}),
				)
			}
			return
		}

		// ── Read-through (first-visit parity): POST <syncPath>/read ───
		if (url.pathname === readPath) {
			const readLimit = config.syncOptions?.readThrough?.maxRequestBytes ?? DEFAULT_READ_BYTES
			const readReply = (
				status: number,
				code: string,
				message: string,
				extra: Record<string, string> = {},
			): void => {
				res.writeHead(status, {
					'Content-Type': 'application/json',
					'Cache-Control': 'no-store, private',
					Connection: 'close',
					...extra,
				})
				res.end(
					JSON.stringify({
						error: { code, message, retriable: status !== 413, limit: readLimit },
					}),
					() => req.destroy(),
				)
			}
			// Bodies are buffered before the service sees the request, so a cap on bodies
			// being read and a read deadline come first: a slow or numerous senders cannot
			// hold memory and sockets while they trickle bytes.
			const principal = syncServer.cachedReadPrincipal(headerValue(req.headers.authorization))
			const cached = principal !== null
			const pool = cached ? 'cached' : 'cold'
			// A real client address only when the host trusts its proxy headers: otherwise
			// every client may be the proxy. Bucketed as the failure limiter does (an IPv6
			// /64, an IPv4-mapped address as its IPv4), so rotating the low bits of an
			// address does not multiply the slots.
			const attributed =
				config.trustProxy !== undefined ? (addressBucket(getClientIp(req)) ?? undefined) : undefined
			const addressCount = attributed !== undefined ? (readBodiesByAddress.get(attributed) ?? 0) : 0
			// A cached principal may not hold the whole cached pool either: per user.
			const principalCount =
				principal !== null ? (readBodiesByPrincipal.get(principal.userId) ?? 0) : 0
			if (
				req.method === 'POST' &&
				(readBodies[pool] >= MAX_READ_BODIES_IN_FLIGHT ||
					addressCount >= MAX_READ_BODIES_PER_ADDRESS ||
					principalCount >= MAX_READ_BODIES_PER_PRINCIPAL ||
					(attributed === undefined &&
						!cached &&
						readBodies.unattributed >= MAX_UNATTRIBUTED_READ_BODIES))
			) {
				readReply(429, 'TOO_MANY_READS', 'Too many reads. Retry after the hint.', {
					'Retry-After': '1',
				})
				return
			}
			let body: Buffer | null | undefined
			let timedOut = false
			if (req.method === 'POST') {
				readBodies[pool] += 1
				if (attributed !== undefined) readBodiesByAddress.set(attributed, addressCount + 1)
				else if (!cached) readBodies.unattributed += 1
				if (principal !== null) {
					readBodiesByPrincipal.set(principal.userId, principalCount + 1)
				}
				// A body must keep up with a minimum rate, so a sender that declares a size and
				// stalls holds its slot for seconds, not for the full deadline.
				const deadline = readBodyDeadlineMs(Number(req.headers['content-length']))
				let timer: ReturnType<typeof setTimeout> | undefined
				try {
					body = await Promise.race([
						readBodyBuffer(req, readLimit),
						new Promise<never>((_, reject) => {
							timer = setTimeout(() => {
								timedOut = true
								reject(new Error('read body timeout'))
							}, deadline)
						}),
					])
				} catch {
					// Only the deadline rejects.
				} finally {
					clearTimeout(timer)
					readBodies[pool] -= 1
					if (attributed !== undefined) {
						const left = (readBodiesByAddress.get(attributed) ?? 1) - 1
						if (left <= 0) readBodiesByAddress.delete(attributed)
						else readBodiesByAddress.set(attributed, left)
					} else if (!cached) readBodies.unattributed -= 1
					if (principal !== null) {
						const left = (readBodiesByPrincipal.get(principal.userId) ?? 1) - 1
						if (left <= 0) readBodiesByPrincipal.delete(principal.userId)
						else readBodiesByPrincipal.set(principal.userId, left)
					}
				}
			}
			if (timedOut) {
				readReply(408, 'REQUEST_TIMEOUT', 'The request body was not received in time.')
				return
			}
			// A body past the limit is never buffered; the service answers the rest.
			if (body === null) {
				readReply(413, 'REQUEST_TOO_LARGE', 'The request is too large.')
				return
			}
			const answered = await syncServer.handleReadRequest({
				method: req.method ?? 'GET',
				authorization: headerValue(req.headers.authorization),
				body: body === undefined ? undefined : body.toString('utf8'),
				contentType: headerValue(req.headers['content-type']),
				hasCookie: req.headers.cookie !== undefined,
				koraReadHeader: headerValue(req.headers['x-kora-read']),
				origin: headerValue(req.headers.origin),
				host: headerValue(req.headers.host),
				clientKey: getClientIp(req),
				clientKeyTrusted: config.trustProxy !== undefined,
			})
			const compressed = await compressReadBody(
				answered.body,
				headerValue(req.headers['accept-encoding']),
			)
			if (compressed === null) {
				res.writeHead(answered.status, answered.headers)
				res.end(answered.body ?? '')
				return
			}
			res.writeHead(answered.status, {
				...answered.headers,
				'content-encoding': compressed.encoding,
				'content-length': String(compressed.bytes.length),
				// Keys are lower case, as the read service's own headers are.
				vary: `${answered.headers.vary ?? 'Authorization, Cookie'}, Accept-Encoding`,
			})
			res.end(compressed.bytes)
			return
		}

		// ── Custom HTTP routes (auth, webhooks, app APIs) ─────────────
		if (customRoute) {
			const hasBody =
				req.headers['transfer-encoding'] !== undefined ||
				Number(req.headers['content-length'] ?? 0) > 0
			if (hasBody && routeBodiesInFlight >= maxConcurrentRequestBodies) {
				res.writeHead(503, {
					'Content-Type': 'application/json',
					'Retry-After': '1',
					Connection: 'close',
				})
				res.end(JSON.stringify({ error: 'Too many requests in progress. Retry shortly.' }))
				req.resume()
				return
			}
			let parsed: Awaited<ReturnType<typeof readJsonBody>> | 'timeout'
			if (hasBody) {
				routeBodiesInFlight += 1
				let timer: ReturnType<typeof setTimeout> | undefined
				try {
					parsed = await Promise.race([
						readJsonBody(req),
						new Promise<'timeout'>((resolve) => {
							timer = setTimeout(
								() => resolve('timeout'),
								routeBodyDeadlineFor(Number(req.headers['content-length'])),
							)
						}),
					])
				} finally {
					clearTimeout(timer)
					routeBodiesInFlight -= 1
				}
			} else {
				parsed = await readJsonBody(req)
			}
			if (parsed === 'timeout') {
				// Too slow: answer, then close the connection (the rest is not waited for).
				res.writeHead(408, { 'Content-Type': 'application/json', Connection: 'close' })
				res.end(JSON.stringify({ error: 'The request body was not received in time.' }), () =>
					req.destroy(),
				)
				return
			}
			if (parsed.tooLarge) {
				rejectTooLarge(req, res, maxRequestBodyBytes)
				return
			}
			const result = await customRoute.handle({
				method: req.method ?? 'GET',
				path: url.pathname,
				body: parsed.body,
				headers: req.headers,
				query: getQuery(url),
				ip: getClientIp(req),
				kora: routeContext,
				access: syncServer.access,
			})
			writeJsonResponse(res, result)
			return
		}

		// ── Static file serving (NEW-SRV-8) ───────────────────────────
		await serveStatic(req, res, url.pathname)
	}

	/** Accept a sync connection, or end one this server has no use for. */
	function upgrade(
		req: import('node:http').IncomingMessage,
		socket: import('node:stream').Duplex,
		head: Buffer,
	): void {
		if (operationalDisabled && targetsOperational(req.url, requestPathname(req.url))) {
			refuseUpgrade(socket, NOT_FOUND_ANSWER)
			return
		}
		// An upgrade listener runs outside the request handler's try/catch, so a
		// malformed Host header (`new URL` throws) would crash the process.
		let pathname: string
		try {
			pathname = new URL(req.url || '/', `http://${req.headers.host}`).pathname
		} catch {
			socket.destroy()
			return
		}
		if (pathname === syncPath) {
			wss?.handleUpgrade(req, socket, head, (ws) => {
				// The sync server builds the transport, so this path gets the same
				// liveness probing, send-buffer ceiling and serializer as standalone.
				try {
					syncServer.handleWebSocket(ws as unknown as WsWebSocket)
				} catch {
					// Refused (for example the connection limit): handleConnection has
					// already told the client and closed the socket.
				}
			})
		} else {
			socket.destroy()
		}
	}

	async function drain(
		deadline: Deadline,
		refusal: { code: string; message: string },
	): Promise<number> {
		const { timeoutMs, signal } = deadline
		const { remaining } = await syncServer.drain({ timeoutMs, signal, ...refusal })
		const open = [...(wss?.clients ?? [])]
		if (open.length > 0) {
			// The close frames are sent; a client that is really there answers at once.
			let timer: ReturnType<typeof setTimeout> | undefined
			await Promise.race([
				Promise.all(open.map((ws) => new Promise<void>((resolve) => ws.once('close', resolve)))),
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, Math.min(deadline.timeoutMs, SOCKET_CLOSE_WAIT_MS))
				}),
			])
			clearTimeout(timer)
		}
		return remaining
	}

	async function stop(): Promise<void> {
		if (blobSweepStart) clearTimeout(blobSweepStart)
		if (blobSweep) clearInterval(blobSweep)
		blobSweepStart = null
		blobSweep = null
		await syncServer.stop()
		for (const stream of eventStreams) stream.end()
		eventStreams.clear()
	}

	return {
		syncServer,
		handle,
		prepare,
		answer,
		upgrade,
		drain,
		stop,
		terminateSockets: () => {
			for (const ws of wss?.clients ?? []) ws.terminate()
		},
		routeBodiesInFlight: () => routeBodiesInFlight,
		routeBodyDeadlineFor,
	}
}

/**
 * Creates a production server that serves both static files and WebSocket sync
 * on a single port, plus built-in dashboard and observability endpoints.
 *
 * @param config - Production server configuration
 * @returns A ProductionServer instance
 *
 * @example
 * ```typescript
 * const server = createProductionServer({
 *   store: createSqliteServerStore({ filename: './kora-server.db' }),
 * })
 * const url = await server.start()
 * ```
 */
export function createProductionServer(appConfig: ProductionServerConfig): ProductionServer {
	const port = appConfig.port ?? (Number(process.env.PORT) || 3001)
	const runtime = createProductionRuntime(appConfig)
	let httpServer: import('node:http').Server | null = null

	const server: ProductionServer = {
		...runtime.handle,

		async start(): Promise<string> {
			await runtime.prepare()
			const { createServer } = await import('node:http')
			httpServer = createServer((req, res) => void runtime.answer(req, res))
			httpServer.on('upgrade', (req, socket, head) => runtime.upgrade(req, socket, head))

			return new Promise<string>((resolve, reject) => {
				const onError = (error: Error) => {
					reject(error)
				}
				httpServer?.once('error', onError)
				httpServer?.listen(port, '0.0.0.0', () => {
					httpServer?.off('error', onError)
					// Only once listening (a failed start leaves no timers behind): memberships
					// granted through routes or jobs expire on time before any device connects.
					runtime.syncServer.startBackgroundWork()
					// Report the bound port, so `port: 0` (an OS-assigned free port, as tests
					// running in parallel use) resolves to a reachable URL.
					const address = httpServer?.address()
					const bound = address && typeof address === 'object' ? address.port : port
					resolve(`http://localhost:${bound}`)
				})
			})
		},

		async stop(): Promise<void> {
			await runtime.stop()
			if (httpServer) {
				await new Promise<void>((resolve) => {
					httpServer?.close(() => resolve())
				})
				httpServer = null
			}
		},
	}
	// Tests wait on this instead of on time (how many custom route bodies are being read).
	Object.defineProperty(server, ROUTE_BODIES_IN_FLIGHT, { value: runtime.routeBodiesInFlight })
	Object.defineProperty(server, ROUTE_BODY_DEADLINE_MS, { value: runtime.routeBodyDeadlineFor })
	return server
}

/**
 * The store a production server keeps file bytes in: none when the app wires blob handling
 * itself or passes `blobStore: false`, the one it passes, or else the one the host names in
 * `KORA_BLOB_STORE_URL` / `KORA_BLOB_DIR`.
 *
 * @internal Exported for tests.
 */
export function resolveServerBlobStore(
	config: Pick<ProductionServerConfig, 'blobStore' | 'syncOptions'>,
	env: Readonly<Record<string, string | undefined>>,
): ContentAddressedBlobStore | null {
	if (
		config.syncOptions?.persistBlobChunk !== undefined ||
		config.syncOptions?.resolveBlobChunk !== undefined
	)
		return null
	if (config.blobStore === false) return null
	return config.blobStore ?? openBlobStoreFromEnv(env)
}

/** Bodies of read requests being received at once, per pool (cached principals, others). */
const MAX_READ_BODIES_IN_FLIGHT = 128
/** Bodies one trusted client address may have in flight. */
const MAX_READ_BODIES_PER_ADDRESS = 16
/** Bodies one cached principal may have in flight (a valid user cannot starve the others). */
const MAX_READ_BODIES_PER_PRINCIPAL = 8
/** Bodies of uncached senders in flight when no client address can be trusted. */
const MAX_UNATTRIBUTED_READ_BODIES = 32

/** Default request-body limit of the read-through endpoint (see `ReadThroughOptions`). */
const DEFAULT_READ_BYTES = 512 * 1024

/** A header's first value (Node gives an array for some repeated headers). */
function headerValue(value: string | string[] | undefined): string | undefined {
	return Array.isArray(value) ? value[0] : value
}

/**
 * Render a minimal self-contained dashboard HTML page.
 * Shows server status with live-updating metrics via SSE.
 */
function renderDashboardHtml(status: {
	version: string
	uptime: number
	connectedClients: number
	totalOperations: number
	schemaVersion: number
	peakConnections: number
	connectionsTotal: number
	operationsReceived: number
	operationsSent: number
	errorCount: number
}): string {
	const version = status.version
	const uptime = formatUptime(status.uptime)
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Kora Dashboard</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0 }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0f172a; color: #e2e8f0; padding: 2rem }
  h1 { font-size: 1.5rem; font-weight: 600; margin-bottom: 0.25rem }
  .subtitle { color: #64748b; margin-bottom: 2rem; font-size: 0.875rem }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 1rem; margin-bottom: 2rem }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 0.75rem; padding: 1.25rem }
  .card .label { font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.05em; color: #64748b; margin-bottom: 0.5rem }
  .card .value { font-size: 1.75rem; font-weight: 700; color: #38bdf8 }
  .card .value.green { color: #4ade80 }
  .card .value.red { color: #f87171 }
  .card .value.yellow { color: #fbbf24 }
  .section-title { font-size: 1rem; font-weight: 600; margin-bottom: 0.75rem; margin-top: 1.5rem }
  table { width: 100%; border-collapse: collapse; font-size: 0.875rem }
  th { text-align: left; padding: 0.5rem 0.75rem; color: #64748b; font-weight: 500; border-bottom: 1px solid #334155 }
  td { padding: 0.5rem 0.75rem; border-bottom: 1px solid #1e293b }
  .status-dot { display: inline-block; width: 0.5rem; height: 0.5rem; border-radius: 50%; margin-right: 0.375rem }
  .status-dot.running { background: #4ade80 }
  .status-dot.stopped { background: #f87171 }
</style>
</head>
<body>
<h1>Kora Sync Server</h1>
<p class="subtitle">v${version} &middot; <span class="status-dot running"></span>Running</p>
<div class="grid">
  <div class="card"><div class="label">Uptime</div><div class="value">${uptime}</div></div>
  <div class="card"><div class="label">Connected Clients</div><div class="value" id="connectedClients">${status.connectedClients}</div></div>
  <div class="card"><div class="label">Total Operations</div><div class="value" id="totalOperations">${status.totalOperations}</div></div>
  <div class="card"><div class="label">Peak Connections</div><div class="value green" id="peakConnections">${status.peakConnections}</div></div>
  <div class="card"><div class="label">Ops Received</div><div class="value" id="opsReceived">${status.operationsReceived}</div></div>
  <div class="card"><div class="label">Ops Sent</div><div class="value" id="opsSent">${status.operationsSent}</div></div>
  <div class="card"><div class="label">Errors</div><div class="value ${status.errorCount > 0 ? 'red' : 'green'}" id="errors">${status.errorCount}</div></div>
  <div class="card"><div class="label">Schema Version</div><div class="value">${status.schemaVersion}</div></div>
</div>
<script>
(function() {
  const es = new EventSource('/__kora/events');
  es.addEventListener('status', (e) => {
    const s = JSON.parse(e.data);
    for (const [id, val] of Object.entries({
      connectedClients: s.connectedClients,
      totalOperations: s.totalOperations,
      peakConnections: s.peakConnections,
      opsReceived: s.operationsReceived,
      opsSent: s.operationsSent,
      errors: s.errorCount,
    })) {
      const el = document.getElementById(id);
      if (el) { el.textContent = String(val); el.className = 'value' + (id === 'errors' && val > 0 ? ' red' : id === 'errors' ? ' green' : ''); }
    }
  });
  es.onerror = () => { setTimeout(() => document.location.reload(), 5000); };
})();
</script>
</body>
</html>`
}

function formatUptime(ms: number): string {
	const seconds = Math.floor(ms / 1000)
	const minutes = Math.floor(seconds / 60)
	const hours = Math.floor(minutes / 60)
	const parts: string[] = []
	if (hours > 0) parts.push(`${hours}h`)
	if (minutes % 60 > 0) parts.push(`${minutes % 60}m`)
	parts.push(`${seconds % 60}s`)
	return parts.join(' ')
}

const brotliAsync = promisify(brotliCompress)
const gzipAsync = promisify(gzip)

/** Smallest read answer worth compressing; below it the headers cost more than they save. */
const READ_COMPRESS_MIN_BYTES = 1024

/**
 * The read answer compressed for a client that accepts it (brotli, else gzip), or null to
 * send it as it is. Row snapshots repeat their field names and clocks, so the JSON shrinks
 * several times over, and the first screen of a first visit waits on this body.
 */
async function compressReadBody(
	body: string | undefined,
	acceptEncoding: string | undefined,
): Promise<{ encoding: 'br' | 'gzip'; bytes: Buffer } | null> {
	if (body === undefined || body.length < READ_COMPRESS_MIN_BYTES || acceptEncoding === undefined) {
		return null
	}
	const raw = Buffer.from(body, 'utf8')
	if (/\bbr\b/.test(acceptEncoding)) {
		// Quality 4: most of brotli's gain at a cost that fits a request path.
		return {
			encoding: 'br',
			bytes: await brotliAsync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } }),
		}
	}
	if (/\bgzip\b/.test(acceptEncoding)) return { encoding: 'gzip', bytes: await gzipAsync(raw) }
	return null
}

/**
 * File chunk requests since start, for insights: what reached devices, what nobody had (with a
 * central store, a file that is missing for good; without one, its holders were offline), and
 * errors. The relay's finer counts stay available from `getFileDeliveryStats()`.
 */
function fileDelivery(stats: BlobChunkRelayStats): Record<string, number> {
	return {
		served: stats.servedFromStore + stats.servedByPeer,
		servedFromStore: stats.servedFromStore,
		servedByPeer: stats.servedByPeer,
		notHeld: stats.notHeldAfterPeers + stats.notHeldNobodyToAsk + stats.expired,
		throttled:
			stats.throttledOverPendingCap +
			stats.throttledNotReceivable +
			stats.refusedDuplicateRequestId,
		storeReadErrors: stats.storeReadErrors,
		badPeerAnswers: stats.badPeerAnswers,
	}
}

const INSIGHT_KEY = /^[A-Za-z0-9_]{1,64}$/
const INSIGHT_MAX_ENTRIES = 500

/**
 * What HTTP routes report about themselves, keyed by their `insights.key`. The routes are app
 * code, so what they return is reduced to counts: non-negative numbers, in objects at most four
 * levels deep, under short plain keys, at most 500 entries per route. A route whose report
 * throws is left out.
 */
async function routeInsights(
	routes: readonly ProductionHttpRoute[],
): Promise<Record<string, unknown>> {
	const out: Record<string, unknown> = {}
	for (const route of routes) {
		const source = route.insights
		if (!source || !INSIGHT_KEY.test(source.key)) continue
		try {
			let budget = INSIGHT_MAX_ENTRIES
			const clean = (value: unknown, depth: number): unknown => {
				if (typeof value === 'number')
					return Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined
				if (depth >= 4 || typeof value !== 'object' || value === null || Array.isArray(value))
					return undefined
				const result: Record<string, unknown> = {}
				for (const [key, inner] of Object.entries(value)) {
					if (budget <= 0 || !INSIGHT_KEY.test(key)) continue
					const kept = clean(inner, depth + 1)
					if (kept === undefined) continue
					budget -= 1
					result[key] = kept
				}
				return result
			}
			const kept = clean(await source.read(), 0)
			if (kept !== undefined) out[source.key] = kept
		} catch {
			// One route's broken report never takes insights down.
		}
	}
	return out
}

/** A size or count option: a positive whole number, or the default when left out. */
function positiveInteger(option: string, value: unknown, fallback: number): number {
	if (value === undefined) return fallback
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
		throw new InvalidServerConfigError(option, value, 'a positive whole number')
	}
	return value
}

/** A duration a Node timer can wait: a positive whole number of milliseconds up to 2^31-1. */
function timerMilliseconds(option: string, value: unknown): number {
	const ms = positiveInteger(option, value, 0)
	if (ms > MAX_TIMER_MS) {
		throw new InvalidServerConfigError(
			option,
			value,
			`a positive whole number of milliseconds up to ${MAX_TIMER_MS} (about 24.8 days)`,
		)
	}
	return ms
}

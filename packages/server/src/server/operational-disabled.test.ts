import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JsonMessageSerializer } from '@korajs/sync'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { WebSocket } from 'ws'
import { MemoryServerStore } from '../store/memory-server-store'
import { withHostSettings } from './host-settings'
import {
	type ProductionOperationalAuth,
	type ProductionServer,
	type ProductionServerConfig,
	createProductionServer,
} from './production-server'
import { InvalidServerConfigError } from './server-config-error'

/**
 * A server whose data nobody outside the app may read in bulk must be able to refuse the
 * operational tokens its hosting platform injects. These are the ones a host sets.
 */
const HOST = {
	KORA_ADMIN_TOKEN: 'host-admin-token',
	KORA_METRICS_TOKEN: 'host-metrics-token',
	KORA_BACKUP_TOKEN: 'host-backup-token',
	KORA_INSIGHTS_TOKEN: 'host-insights-token',
} as const
const HOST_TOKENS = Object.values(HOST)

/**
 * Every operational path createProductionServer serves (production-server.ts handleRequest),
 * with the method it answers on.
 */
const OPERATIONAL_ROUTES: ReadonlyArray<{ method: 'GET' | 'POST'; path: string }> = [
	{ method: 'GET', path: '/__kora' },
	{ method: 'GET', path: '/__kora/' },
	{ method: 'GET', path: '/__kora/status' },
	{ method: 'GET', path: '/__kora/events' },
	{ method: 'GET', path: '/__kora/metrics' },
	{ method: 'GET', path: '/__kora/insights' },
	{ method: 'POST', path: '/__kora/backup/export' },
	{ method: 'POST', path: '/__kora/backup/import' },
]

let running: ProductionServer | null = null

beforeEach(() => {
	for (const [name, value] of Object.entries(HOST)) vi.stubEnv(name, value)
})

afterEach(async () => {
	await running?.stop()
	running = null
	vi.unstubAllEnvs()
})

async function start(config: Partial<ProductionServerConfig> = {}): Promise<string> {
	running = createProductionServer({
		store: new MemoryServerStore('operational-disabled'),
		port: 0,
		staticDir: '/nonexistent',
		...config,
	})
	return running.start()
}

/** Sends a request; an event stream is cancelled once its status is known. */
async function call(
	base: string,
	route: { method: string; path: string },
	headers: Record<string, string> = {},
): Promise<number> {
	const controller = new AbortController()
	const response = await fetch(`${base}${route.path}`, {
		method: route.method,
		headers,
		signal: controller.signal,
		...(route.path === '/__kora/backup/import' ? { body: new Uint8Array([1, 2, 3]) } : {}),
	})
	controller.abort()
	return response.status
}

const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` })

/** One request written byte for byte, so nothing normalizes its target. Returns the reply's head. */
function rawRequest(base: string, lines: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = connect(Number(new URL(base).port), '127.0.0.1', () => {
			const closing = lines.some((line) => line.startsWith('Connection:'))
				? []
				: ['Connection: close']
			socket.write(`${[...lines, ...closing].join('\r\n')}\r\n\r\n`)
		})
		let reply = ''
		socket.setEncoding('utf8')
		socket.on('data', (chunk) => {
			reply += chunk
		})
		socket.on('error', reject)
		socket.on('close', () => resolve(reply))
	})
}

const statusOf = (reply: string): number => Number(/^HTTP\/1\.1 (\d{3})/.exec(reply)?.[1])

test("with the default mode the host's tokens open the endpoints, insights included", async () => {
	const base = await start()
	const open: Array<[string, string, string]> = [
		['GET', '/__kora/status', HOST.KORA_ADMIN_TOKEN],
		['GET', '/__kora/metrics', HOST.KORA_METRICS_TOKEN],
		['POST', '/__kora/backup/export', HOST.KORA_BACKUP_TOKEN],
		['GET', '/__kora/insights', HOST.KORA_INSIGHTS_TOKEN],
	]
	for (const [method, path, token] of open) {
		expect(await call(base, { method, path }, bearer(token))).toBe(200)
	}
})

test('an empty insightsToken still turns the host insights token off', async () => {
	const base = await start({ operationalAuth: { insightsToken: '' } })
	const insights = { method: 'GET', path: '/__kora/insights' }
	expect(await call(base, insights, bearer(HOST.KORA_INSIGHTS_TOKEN))).toBe(401)
})

describe("operationalAuth: { mode: 'disabled' }", () => {
	test('withHostSettings ignores every host token', () => {
		const config = withHostSettings(
			{ store: new MemoryServerStore('s'), operationalAuth: { mode: 'disabled' } },
			{ ...HOST, KORA_TRUST_PROXY: '1' },
		)
		expect(config.operationalAuth).toEqual({ mode: 'disabled' })
		expect(config.trustProxy).toBe(1)
	})

	for (const production of [false, true]) {
		test(`every operational path is a 404, with or without a host token (NODE_ENV ${production ? 'production' : 'test'})`, async () => {
			if (production) vi.stubEnv('NODE_ENV', 'production')
			const base = await start({ operationalAuth: { mode: 'disabled' } })
			const headerSets: Array<Record<string, string>> = [
				{},
				...HOST_TOKENS.map(bearer),
				...HOST_TOKENS.map((token) => ({ 'x-kora-admin-token': token })),
				{ 'x-kora-backup-token': HOST.KORA_BACKUP_TOKEN },
				{ 'x-kora-metrics-token': HOST.KORA_METRICS_TOKEN },
			]
			for (const route of OPERATIONAL_ROUTES) {
				for (const headers of headerSets) {
					expect({ route, headers, status: await call(base, route, headers) }).toEqual({
						route,
						headers,
						status: 404,
					})
				}
			}
			// The wrong method and unknown subpaths look the same: nothing under /__kora exists.
			expect(await call(base, { method: 'GET', path: '/__kora/backup/export' })).toBe(404)
			expect(await call(base, { method: 'GET', path: '/__kora/nope' }, bearer('x'))).toBe(404)
		})
	}

	test('no way of writing the path, and no method, gets another answer', async () => {
		// With an app shell to fall back to, a path that slips through would answer 200.
		const dist = mkdtempSync(join(tmpdir(), 'kora-disabled-'))
		writeFileSync(join(dist, 'index.html'), '<!doctype html><title>app</title>')
		try {
			const base = await start({
				staticDir: dist,
				operationalAuth: { mode: 'disabled' },
				// Even a route the app mounts there itself.
				httpRoutes: [{ path: '/__kora', handle: async () => ({ status: 200, body: 'mine' }) }],
			})
			const headers = [
				'Host: app.example.com',
				`Authorization: Bearer ${HOST.KORA_ADMIN_TOKEN}`,
				'Accept: text/html',
				'Origin: tauri://localhost',
				'Access-Control-Request-Method: GET',
			]
			const targets = [
				'/__kora',
				'/__kora/status',
				'/__kora/insights?x=1',
				'//__kora/status',
				'/x/../__kora/status',
				'/%2e%2e/__kora/status',
				'/%5f%5fkora/status',
				'/%255f_kora/status',
				'/__kora%2fstatus',
				'/__KORA/status',
				'http://app.example.com/__kora/status',
				'http://other.example.com/__kora/insights',
			]
			for (const method of ['GET', 'HEAD', 'OPTIONS', 'POST', 'DELETE']) {
				for (const target of targets) {
					const reply = await rawRequest(base, [`${method} ${target} HTTP/1.1`, ...headers])
					expect({ method, target, status: statusOf(reply) }).toEqual({
						method,
						target,
						status: 404,
					})
					expect(reply).not.toMatch(/access-control-allow-origin/i)
				}
			}
			for (const target of targets) {
				const reply = await rawRequest(base, [
					`GET ${target} HTTP/1.1`,
					...headers,
					'Connection: Upgrade',
					'Upgrade: websocket',
					'Sec-WebSocket-Version: 13',
					'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
				])
				expect({ target, status: statusOf(reply) }).toEqual({ target, status: 404 })
			}
			// The shell itself still answers.
			expect(statusOf(await rawRequest(base, ['GET /orders HTTP/1.1', ...headers]))).toBe(200)
		} finally {
			rmSync(dist, { recursive: true, force: true })
		}
	})

	test('a Host header that is empty or malformed changes nothing', async () => {
		const base = await start({ operationalAuth: { mode: 'disabled' } })
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
		const upgrade = [
			'Connection: Upgrade',
			'Upgrade: websocket',
			'Sec-WebSocket-Version: 13',
			'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
		]
		for (const host of ['a b', '[', '', 'ok.com']) {
			for (const target of ['/__kora/status', '/%5f_kora/insights', 'http://[/__kora/status']) {
				for (const extra of [[], upgrade]) {
					const reply = await rawRequest(base, [
						`GET ${target} HTTP/1.1`,
						`Host: ${host}`,
						...extra,
					])
					const asked = { host, target, upgrade: extra.length > 0 }
					expect({ ...asked, status: statusOf(reply) }).toEqual({ ...asked, status: 404 })
				}
			}
		}
		expect(logged).not.toHaveBeenCalled()
		logged.mockRestore()
	})

	test('a real upgrade to an operational path is answered 404 too', async () => {
		const base = await start({ operationalAuth: { mode: 'disabled' } })
		const status = await new Promise<number | undefined>((resolve) => {
			const ws = new WebSocket(`${base.replace('http', 'ws')}/__kora/events`)
			ws.once('unexpected-response', (_req, res) => {
				resolve(res.statusCode)
				ws.terminate()
			})
			ws.once('error', () => {})
		})
		expect(status).toBe(404)
	})

	test('logs no "operational endpoints unprotected" warning (a server without tokens does)', async () => {
		const events: string[] = []
		const syncOptions = { logger: { log: (entry: { event: string }) => events.push(entry.event) } }
		await start({ operationalAuth: { mode: 'disabled' }, syncOptions })
		expect(events).not.toContain('server.operational_endpoints_unprotected')
		await running?.stop()
		// Control: the same logger sees the warning from a server with no token at all.
		for (const name of Object.keys(HOST)) vi.stubEnv(name, '')
		await start({ syncOptions })
		expect(events).toContain('server.operational_endpoints_unprotected')
	})

	test("/health, sync and the app's own httpRoutes still work", async () => {
		const base = await start({
			operationalAuth: { mode: 'disabled' },
			httpRoutes: [{ path: '/api/ping', handle: async () => ({ status: 200, body: { ok: 1 } }) }],
		})
		expect(await call(base, { method: 'GET', path: '/health' })).toBe(200)
		const ping = await fetch(`${base}/api/ping`)
		expect(ping.status).toBe(200)
		expect(await ping.json()).toEqual({ ok: 1 })

		const serializer = new JsonMessageSerializer()
		const ws = new WebSocket(`${base.replace('http', 'ws')}/kora-sync`)
		const reply = new Promise<string>((resolve) =>
			ws.once('message', (data) => resolve(String(data))),
		)
		await new Promise<void>((resolve) => ws.once('open', () => resolve()))
		ws.send(
			serializer.encode({
				type: 'handshake',
				messageId: 'hs-1',
				nodeId: 'device-1',
				versionVector: {},
				schemaVersion: 1,
				protocolVersion: 2,
				supportedWireFormats: ['json'],
			} as never),
		)
		expect(await reply).toContain('handshake-response')
		ws.close()
	})

	describe('cannot be half-on', () => {
		const store = new MemoryServerStore('s')
		const invalid: Array<[string, ProductionOperationalAuth]> = [
			['adminToken', { mode: 'disabled', adminToken: 'a' }],
			['adminToken (empty)', { mode: 'disabled', adminToken: '' }],
			['metricsToken', { mode: 'disabled', metricsToken: 'm' }],
			['backupToken', { mode: 'disabled', backupToken: 'b' }],
			['insightsToken', { mode: 'disabled', insightsToken: 'i' }],
			['allowPublic', { mode: 'disabled', allowPublic: true }],
			['allowPublic false', { mode: 'disabled', allowPublic: false }],
		]
		for (const [label, operationalAuth] of invalid) {
			test(`mode 'disabled' with ${label} throws InvalidServerConfigError`, () => {
				expect(() => createProductionServer({ store, port: 0, operationalAuth })).toThrow(
					InvalidServerConfigError,
				)
				expect(() => createProductionServer({ store, port: 0, operationalAuth })).toThrow(
					/mode is 'disabled'/,
				)
			})
		}

		test('a sync path under /__kora throws: it would never answer', () => {
			expect(() =>
				createProductionServer({
					store,
					operationalAuth: { mode: 'disabled' },
					syncPath: '/__kora/sync',
				}),
			).toThrow(InvalidServerConfigError)
		})

		test('an unknown mode throws', () => {
			const operationalAuth = { mode: 'off' } as unknown as ProductionOperationalAuth
			expect(() => createProductionServer({ store, port: 0, operationalAuth })).toThrow(
				InvalidServerConfigError,
			)
		})

		test('the error says which option and how to fix it', () => {
			try {
				createProductionServer({
					store,
					port: 0,
					operationalAuth: { mode: 'disabled', backupToken: 'b' },
				})
				expect.unreachable()
			} catch (error) {
				expect(error).toBeInstanceOf(InvalidServerConfigError)
				const e = error as InvalidServerConfigError
				expect(e.code).toBe('INVALID_SERVER_CONFIG')
				expect(e.message).toContain('operationalAuth.backupToken')
				// The token itself is never echoed into the message.
				expect(e.message).not.toContain("'b'")
			}
		})
	})
})

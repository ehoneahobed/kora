import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineSchema, t } from '@korajs/core'
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest'
import {
	type Reply,
	WireClient,
	rawRequest,
	request,
	tokenAuth,
	upgradeLines,
	withoutDate,
} from '../../tests/fixtures/shared-server-client'
import { createTestOperations } from '../../tests/fixtures/test-helpers'
import type { LogEntry } from '../logging/structured-logger'
import { MemoryServerStore } from '../store/memory-server-store'
import type { ServerStore } from '../store/server-store'
import { InvalidServerConfigError } from './server-config-error'
import {
	type HostEntryConfig,
	type HostRuntimeConfig,
	type SharedServer,
	type SharedServerConfig,
	SharedServerStateError,
	createSharedServer,
} from './shared-server'

const schema = defineSchema({
	version: 1,
	collections: { todos: { fields: { title: t.string() } } },
})
const HOST_TOKENS = {
	KORA_ADMIN_TOKEN: 'host-admin-token',
	KORA_METRICS_TOKEN: 'host-metrics-token',
	KORA_BACKUP_TOKEN: 'host-backup-token',
	KORA_INSIGHTS_TOKEN: 'host-insights-token',
}
const RED = 'red.example.com'
const BLUE = 'blue.example.com'
const OPS = 'ops.example.com'

let dist: string
let servers: SharedServer[] = []
let clients: WireClient[] = []
let logs: LogEntry[] = []

beforeAll(() => {
	dist = mkdtempSync(join(tmpdir(), 'kora-shared-'))
	writeFileSync(join(dist, 'index.html'), '<!doctype html><title>The app</title>')
	writeFileSync(join(dist, 'app.js'), 'console.log("app")')
})
afterAll(() => rmSync(dist, { recursive: true, force: true }))

afterEach(async () => {
	for (const client of clients) client.close()
	await Promise.all(servers.map((server) => server.stop({ timeoutMs: 0 })))
	servers = []
	clients = []
	logs = []
	vi.unstubAllEnvs()
})

async function newStore(id: string): Promise<MemoryServerStore> {
	const store = new MemoryServerStore(id)
	await store.setSchema(schema)
	return store
}

function entry(
	id: string,
	runtime: HostRuntimeConfig | null,
	over: Partial<HostEntryConfig> = {},
): HostEntryConfig {
	return {
		id,
		hosts: [`${id}.example.com`],
		staticDir: dist,
		unavailable: { status: 503, code: 'PAUSED', retryAfterSeconds: 7 },
		runtime,
		...over,
	}
}

const configOf = (
	hosts: HostEntryConfig[],
	over: Partial<SharedServerConfig> = {},
): SharedServerConfig => ({
	port: 0,
	operationalAuth: { mode: 'disabled' },
	platform: { hosts: [OPS], readinessPath: '/ready', ready: () => true },
	logger: { log: (line) => void logs.push(line) },
	hosts,
	...over,
})

async function start(
	hosts: HostEntryConfig[],
	over: Partial<SharedServerConfig> = {},
): Promise<{ server: SharedServer; port: number }> {
	const server = createSharedServer(configOf(hosts, over))
	servers.push(server)
	return { server, port: Number(new URL(await server.start()).port) }
}

/** Two independent runtimes; each accepts only its own token and says its own name. */
async function redAndBlue(over: Partial<SharedServerConfig> = {}) {
	const stores = { red: await newStore('red-server'), blue: await newStore('blue-server') }
	const runtime = (id: 'red' | 'blue'): HostRuntimeConfig => ({
		store: stores[id],
		syncOptions: { auth: tokenAuth({ [`${id}-token`]: 'user-1' }) },
		httpRoutes: [
			{
				path: '/api/whoami',
				handle: async ({ kora, ip, body }) => ({
					status: 200,
					body: { id, ip, body, titles: (await kora.query('todos')).map((row) => row.title) },
				}),
			},
		],
	})
	return {
		...(await start([entry('red', runtime('red')), entry('blue', runtime('blue'))], over)),
		stores,
		runtime,
	}
}

async function connect(port: number, id: string, node = `${id}-device`): Promise<WireClient> {
	const client = await WireClient.connect(port, `${id}.example.com`, node, `${id}-token`)
	clients.push(client)
	await client.next((message) => message.type === 'handshake-response' || message.type === 'error')
	return client
}

const json = (reply: Reply) => JSON.parse(reply.body) as Record<string, unknown>

/** A promise and its resolver, to hold work at a point the test controls. */
function gate(): { wait: Promise<void>; open: () => void } {
	let open: () => void = () => {}
	const wait = new Promise<void>((resolve) => {
		open = resolve
	})
	return { wait, open }
}

describe('host names', () => {
	test('each host reaches its own runtime, whatever its case', async () => {
		const { port } = await redAndBlue()
		expect(json(await request(port, RED, '/api/whoami'))).toMatchObject({ id: 'red' })
		expect(json(await request(port, 'BLUE.Example.com', '/api/whoami'))).toMatchObject({
			id: 'blue',
		})
		// As a browser on the machine itself sends it.
		expect((await request(port, `${RED}:${port}`, '/api/whoami')).status).toBe(200)
	})

	test('every host that is not served gets one identical 421, on every path', async () => {
		const { port } = await redAndBlue()
		const target = (path: string, hosts: string[], extra: string[] = []) =>
			rawRequest(port, [
				`GET ${path} HTTP/1.1`,
				...hosts.map((host) => `Host: ${host}`),
				'Accept: text/html',
				'Origin: tauri://localhost',
				...extra,
			])
		const expected = withoutDate(await target('/', ['unknown.example.com']))
		expect(expected).toMatch(/^HTTP\/1\.1 421 Misdirected Request\r\n/)
		expect(expected).not.toMatch(/access-control|cross-origin/i)

		const hosts: string[][] = [
			[],
			[''],
			[RED, RED],
			[RED, BLUE],
			['example.com'],
			['a.red.example.com'],
			['red.example.com.evil.com'],
			[`${RED}.`],
			[`${RED}:1`],
			[`user@${RED}`],
			['127.0.0.1'],
			[`127.0.0.1:${port}`],
			['[::1]'],
			['localhost'],
			['xn--rd-bja.example.com'],
			['*.example.com'],
			['red%2eexample.com'],
			['red_.example.com'],
			[`${RED}, ${BLUE}`],
			[`${RED}/`],
		]
		for (const sent of hosts) {
			expect({ sent, reply: withoutDate(await target('/', sent)) }).toEqual({
				sent,
				reply: expected,
			})
		}
		for (const path of ['/app.js', '/api/whoami', '/__kora/status', '/kora-sync/read', '/ready/']) {
			expect(withoutDate(await target(path, ['unknown.example.com']))).toBe(expected)
		}
	})

	test('forwarding headers never choose the host', async () => {
		const { port } = await redAndBlue()
		const forwarded = {
			'X-Forwarded-Host': BLUE,
			Forwarded: `host=${BLUE}`,
			'X-Original-Host': BLUE,
			'X-Host': BLUE,
		}
		expect(json(await request(port, RED, '/api/whoami', { headers: forwarded }))).toMatchObject({
			id: 'red',
		})
		expect((await request(port, 'no.example.com', '/', { headers: forwarded })).status).toBe(421)
	})

	test('an absolute target must name the same host as the Host header', async () => {
		const { port } = await redAndBlue()
		const absolute = (url: string, host: string) =>
			rawRequest(port, [`GET ${url} HTTP/1.1`, `Host: ${host}`])
		expect(await absolute(`http://${RED}/api/whoami`, RED)).toContain('"id":"red"')
		for (const url of [`http://${BLUE}/api/whoami`, `ftp://${RED}/`, `http://x@${RED}/`]) {
			expect(await absolute(url, RED)).toMatch(/^HTTP\/1\.1 421 /)
		}
	})

	test('upgrades follow the same rule', async () => {
		const { port } = await redAndBlue()
		const upgrade = (hosts: string[], target = '/kora-sync') =>
			rawRequest(port, upgradeLines(target, hosts))
		const expected = await upgrade(['unknown.example.com'])
		expect(expected).toMatch(/^HTTP\/1\.1 421 Misdirected Request\r\n/)
		for (const hosts of [[], [RED, RED], ['127.0.0.1'], [`${RED}.`], ['xn--rd-bja.example.com']]) {
			expect(await upgrade(hosts)).toBe(expected)
		}
		expect(await upgrade([OPS])).toMatch(/^HTTP\/1\.1 404 /)
		expect(await upgrade([RED], '/__kora/events')).toMatch(/^HTTP\/1\.1 404 /)
		expect(await upgrade([RED], `http://${BLUE}/kora-sync`)).toBe(expected)
	})

	test('a client that drops its connection during a refused upgrade does not crash the server', async () => {
		const { port } = await redAndBlue()
		const { connect: tcp } = await import('node:net')
		await Promise.all(
			Array.from(
				{ length: 20 },
				() =>
					new Promise<void>((resolve) => {
						const socket = tcp(port, '127.0.0.1', () => {
							socket.write(`${upgradeLines('/kora-sync', ['x.example.com']).join('\r\n')}\r\n\r\n`)
							socket.resetAndDestroy()
						})
						socket.on('error', () => {})
						socket.on('close', () => resolve())
					}),
			),
		)
		expect((await request(port, OPS, '/health')).status).toBe(200)
	})
})

describe('health, readiness and operational paths', () => {
	test('answer on the platform host and on hosts nobody claimed, and say nothing', async () => {
		let ready = true
		const { port } = await redAndBlue({
			platform: {
				hosts: [OPS],
				readinessPath: '/ready',
				ready: () => {
					if (!ready) throw new Error('red is down')
					return true
				},
			},
		})
		for (const host of [OPS, `127.0.0.1:${port}`, '10.0.0.4']) {
			const health = await request(port, host, '/health')
			expect([health.status, health.body]).toEqual([200, '{"status":"ok"}'])
			const readiness = await request(port, host, '/ready')
			expect([readiness.status, readiness.body]).toEqual([200, '{"status":"ready"}'])
			expect((await request(port, host, '/health', { method: 'HEAD' })).body).toBe('')
			expect((await request(port, host, '/health', { method: 'POST' })).status).not.toBe(200)
		}
		ready = false
		const failing = await request(port, OPS, '/ready')
		expect([failing.status, failing.body]).toEqual([503, '{"status":"not_ready"}'])
		expect((await request(port, OPS, '/')).status).toBe(404)
		expect((await request(port, OPS, '/app.js')).status).toBe(404)
	})

	test('an invalid escape later in the path does not hide /__kora', async () => {
		const { port } = await redAndBlue()
		for (const target of [
			'/%5f_kora/%zz',
			'/%5F_kora/status%ff',
			`http://${RED}/%5f_kora/%`,
			'/%255f_kora/%zz',
		]) {
			const reply = await rawRequest(port, [
				`GET ${target} HTTP/1.1`,
				`Host: ${RED}`,
				'Accept: text/html',
			])
			expect({ target, line: reply.split('\r\n')[0] }).toEqual({
				target,
				line: 'HTTP/1.1 404 Not Found',
			})
		}
	})

	test('neither health, readiness nor /__kora exists on an entry, served or not', async () => {
		for (const [name, value] of Object.entries(HOST_TOKENS)) vi.stubEnv(name, value)
		const { port, server } = await redAndBlue()
		await server.runtime('blue').close()
		for (const host of [RED, BLUE, OPS]) {
			for (const path of ['/__kora', '/__kora/insights', '/%5f_kora/status', '//__kora/metrics']) {
				for (const token of Object.values(HOST_TOKENS)) {
					const headers = { Authorization: `Bearer ${token}`, Accept: 'text/html' }
					const reply = await request(port, host, path, { headers })
					expect({ host, path, status: reply.status }).toEqual({ host, path, status: 404 })
				}
			}
			if (host === OPS) continue
			expect((await request(port, host, '/health')).status).toBe(404)
			expect((await request(port, host, '/ready')).status).toBe(404)
		}
	})
})

describe('independent runtimes', () => {
	test('a token, a device and the data of one mean nothing to another', async () => {
		const { port, stores } = await redAndBlue()
		const red = await connect(port, 'red')
		red.upload('b1', createTestOperations(2, 'red-device'))
		expect(await red.acknowledged('b1')).not.toBeNull()

		const intruder = await WireClient.connect(port, BLUE, 'red-device', 'red-token')
		clients.push(intruder)
		expect(await intruder.next((message) => message.type === 'error')).toMatchObject({
			code: 'AUTH_FAILED',
		})
		// The same device and user ids, signed in to the other runtime, see none of it.
		const blue = await connect(port, 'blue', 'red-device')
		blue.upload('b2', createTestOperations(1, 'red-device'))
		expect(await blue.acknowledged('b2')).not.toBeNull()

		expect(blue.recordIds()).toEqual([])
		expect(await stores.red.getOperationCount()).toBe(2)
		expect(await stores.blue.getOperationCount()).toBe(1)
		expect(json(await request(port, RED, '/api/whoami')).titles).toEqual(['Item 1', 'Item 2'])
		expect(json(await request(port, BLUE, '/api/whoami')).titles).toEqual(['Item 1'])
	})

	test('two runtimes cannot be given one store, auth provider or route', async () => {
		const { server, runtime, stores } = await redAndBlue()
		const blue = server.runtime('blue')
		await blue.close()
		const auth = tokenAuth({})
		const route = { path: '/x', handle: async () => ({ status: 200 }) }
		await expect(blue.open({ store: stores.red })).rejects.toThrow(/store is in use by "red"/)
		await server.runtime('red').close()
		await server
			.runtime('red')
			.open({ store: stores.red, syncOptions: { auth }, httpRoutes: [route] })
		await expect(blue.open({ store: stores.blue, syncOptions: { auth } })).rejects.toThrow(/auth/)
		await expect(blue.open({ store: stores.blue, httpRoutes: [route] })).rejects.toThrow(/route/i)
		// What a refused open had taken is free again.
		await blue.open(runtime('blue'))
		expect(blue.state).toBe('serving')
	})

	test('every line a runtime logs names it', async () => {
		const { port } = await redAndBlue()
		await connect(port, 'blue')
		const handshakes = logs.filter((line) => line.event === 'session.handshake')
		expect(handshakes.map((line) => line.runtime)).toEqual(['blue'])
	})

	test('a runtime that fails to open leaves the others serving', async () => {
		const { port, server } = await start([
			entry('red', { store: await newStore('red'), syncPath: '/__kora/sync' }),
			entry('blue', {
				store: await newStore('blue'),
				httpRoutes: [{ path: '/api', handle: async () => ({ status: 200, body: 'blue' }) }],
			}),
		])
		expect(server.runtime('red').state).toBe('unavailable')
		expect(logs).toContainEqual(
			expect.objectContaining({ event: 'shared_server.open_failed', runtime: 'red' }),
		)
		expect((await request(port, BLUE, '/api')).status).toBe(200)
		expect((await request(port, RED, '/api')).status).toBe(503)
	})
})

describe('an unavailable entry', () => {
	test('serves the app and its files, and its 503 for everything else', async () => {
		const { port, server } = await start([entry('red', null)])
		expect(server.runtime('red')).toMatchObject({ state: 'unavailable', kora: null, access: null })

		const page = { headers: { Accept: 'text/html' } }
		expect((await request(port, RED, '/', page)).body).toContain('The app')
		expect((await request(port, RED, '/orders/7', page)).body).toContain('The app')
		expect((await request(port, RED, '/app.js')).status).toBe(200)

		for (const [method, path] of [
			['GET', '/api/orders'],
			['GET', '/auth/me'],
			['GET', '/kora-sync'],
			['POST', '/kora-sync/read'],
			['DELETE', '/app.js'],
		] as const) {
			const reply = await request(port, RED, path, { method })
			expect({ path, status: reply.status, code: json(reply).code }).toEqual({
				path,
				status: 503,
				code: 'PAUSED',
			})
			expect(reply.headers).toMatchObject({ 'retry-after': '7', 'cache-control': 'no-store' })
		}
		const upgrade = await rawRequest(port, upgradeLines('/kora-sync', [RED]))
		expect(upgrade).toMatch(/^HTTP\/1\.1 503 /)
		expect(upgrade).toMatch(/Retry-After: 7\r\n/)
		expect(upgrade).toContain('"code":"PAUSED"')
	})

	test('a native app may read why it is refused; another origin may not', async () => {
		const { port } = await start([entry('red', null)])
		const ask = (origin: string, method: string, headers: Record<string, string> = {}) =>
			request(port, RED, '/auth/signin', { method, headers: { Origin: origin, ...headers } })
		const preflight = await ask('tauri://localhost', 'OPTIONS', {
			'Access-Control-Request-Method': 'POST',
		})
		expect(preflight.status).toBe(204)
		const refused = await ask('tauri://localhost', 'POST')
		expect(refused.status).toBe(503)
		expect(refused.headers['access-control-allow-origin']).toBe('tauri://localhost')
		const other = await ask('https://evil.example', 'POST')
		expect(other.headers['access-control-allow-origin']).toBeUndefined()
	})

	test('opens later, and an open runtime cannot be opened again', async () => {
		const { port, server } = await start([entry('red', null)])
		const red = server.runtime('red')
		const store = await newStore('red')
		await red.open({ store })
		expect(red.state).toBe('serving')
		expect(await red.kora?.query('todos')).toEqual([])
		await expect(red.open({ store })).rejects.toBeInstanceOf(SharedServerStateError)
		const device = await connect(port, 'red')
		device.upload('b1', createTestOperations(1, 'red-device'))
		expect(await device.acknowledged('b1')).not.toBeNull()
	})
})

describe('draining and closing one runtime', () => {
	/** A memory store whose writes wait at `hold` once it is set. */
	async function slowStore(id: string) {
		const store = await newStore(id)
		const reached = gate()
		const hold = gate()
		const apply = store.applyRemoteOperation.bind(store)
		const slow = async (...args: Parameters<ServerStore['applyRemoteOperation']>) => {
			reached.open()
			await hold.wait
			return apply(...args)
		}
		const transact = store.transact?.bind(store)
		store.applyRemoteOperation = slow
		if (transact) {
			store.transact = async (run) => {
				reached.open()
				await hold.wait
				return transact(run)
			}
		}
		return { store, reached, hold }
	}

	test('work under way finishes and is acknowledged; the socket is closed politely; others go on', async () => {
		const slow = await slowStore('red')
		const { port, server } = await start([
			entry('red', { store: slow.store }),
			entry('blue', { store: await newStore('blue') }),
		])
		const red = await connect(port, 'red')
		const blue = await connect(port, 'blue')
		red.upload('held', createTestOperations(1, 'red-device'))
		await slow.reached.wait

		const handle = server.runtime('red')
		const draining = handle.drain({ timeoutMs: 60_000 })
		expect(handle.state).toBe('draining')
		expect(handle.kora).toBeNull()

		// Refused from now on, in the entry's own words.
		expect(json(await request(port, RED, '/kora-sync/read', { method: 'POST' })).code).toBe(
			'PAUSED',
		)
		expect(await rawRequest(port, upgradeLines('/kora-sync', [RED]))).toMatch(/^HTTP\/1\.1 503 /)
		blue.upload('b1', createTestOperations(1, 'blue-device'))
		expect(await blue.acknowledged('b1')).not.toBeNull()

		slow.hold.open()
		expect(await draining).toEqual({ drained: true, remaining: 0 })
		expect(await red.acknowledged('held')).not.toBeNull()
		expect(await red.next((message) => message.type === 'error')).toMatchObject({
			code: 'PAUSED',
			retriable: true,
		})
		expect(await red.closed).toEqual({ code: 1012 })
		expect(await slow.store.getOperationCount()).toBe(1)

		await handle.close()
		expect(handle.state).toBe('unavailable')
		blue.upload('b2', createTestOperations(2, 'blue-device').slice(1))
		expect(await blue.acknowledged('b2')).not.toBeNull()
	})

	test('a request in flight gets its answer; a new one is refused', async () => {
		const reached = gate()
		const hold = gate()
		const store = await newStore('red')
		const { port, server } = await start([
			entry('red', {
				store,
				httpRoutes: [
					{
						path: '/api/slow',
						handle: async () => {
							reached.open()
							await hold.wait
							return { status: 200, body: { done: true } }
						},
					},
				],
			}),
		])
		const slow = request(port, RED, '/api/slow')
		await reached.wait
		const draining = server.runtime('red').drain({ timeoutMs: 60_000 })
		expect((await request(port, RED, '/api/slow')).status).toBe(503)
		hold.open()
		expect(json(await slow)).toEqual({ done: true })
		expect(await draining).toEqual({ drained: true, remaining: 0 })
	})

	test('the wait is bounded: what is left is counted, then cut off without reaching the store', async () => {
		const slow = await slowStore('red')
		const requested = gate()
		const never = gate()
		let late: Promise<unknown> | null = null
		const { port, server } = await start([
			entry('red', {
				store: slow.store,
				httpRoutes: [
					{
						path: '/api/stuck',
						handle: async ({ kora }) => {
							requested.open()
							await never.wait
							late = kora.query('todos').catch((error: unknown) => error)
							return { status: 200, body: await late }
						},
					},
				],
			}),
		])
		const device = await connect(port, 'red')
		device.upload('stuck', createTestOperations(1, 'red-device'))
		const stuck = request(port, RED, '/api/stuck')
		await Promise.all([slow.reached.wait, requested.wait])

		const handle = server.runtime('red')
		expect(await handle.drain({ timeoutMs: 20 })).toEqual({ drained: false, remaining: 2 })
		slow.hold.open()
		await handle.close()
		expect(handle.state).toBe('unavailable')
		const answer = await stuck
		expect([answer.status, json(answer).code]).toEqual([503, 'PAUSED'])
		expect(device.received.some((message) => message.type === 'acknowledgment')).toBe(false)

		// The handler goes on after the close: it is turned away before the store.
		const reads = vi.spyOn(slow.store, 'queryCollection')
		never.open()
		await vi.waitFor(() => expect(late).not.toBeNull())
		expect(await late).toMatchObject({ code: 'RUNTIME_CLOSED' })
		expect(reads).not.toHaveBeenCalled()
	})

	describe('a long drain is cut short by', () => {
		/** An entry with a request and a sync message under way that never end. */
		async function stuck() {
			const slow = await slowStore('red')
			const requested = gate()
			const { port, server } = await start([
				entry('red', {
					store: slow.store,
					httpRoutes: [
						{
							path: '/api/stuck',
							handle: async () => {
								requested.open()
								await new Promise(() => {})
								return { status: 200 }
							},
						},
					],
				}),
			])
			const device = await connect(port, 'red')
			device.upload('stuck', createTestOperations(1, 'red-device'))
			const reply = request(port, RED, '/api/stuck')
			await Promise.all([slow.reached.wait, requested.wait])
			const handle = server.runtime('red')
			const drained = handle.drain({ timeoutMs: 60_000 })
			// The store answers again as soon as the drain is over, so only the drain can be slow.
			void drained.then(() => slow.hold.open())
			return { server, handle, drained, reply }
		}
		const cut = { drained: false, remaining: 2 }

		test('stop, within its own limit', async () => {
			const { server, drained, reply } = await stuck()
			await server.stop({ timeoutMs: 0 })
			expect(await drained).toEqual(cut)
			expect((await reply).status).toBe(503)
		})

		test('a second stop with a shorter limit', async () => {
			const { server, drained } = await stuck()
			const stopping = server.stop({ timeoutMs: 60_000 })
			await server.stop({ timeoutMs: 0 })
			await stopping
			expect(await drained).toEqual(cut)
		})

		test('close', async () => {
			const { handle, drained } = await stuck()
			await handle.close()
			expect(handle.state).toBe('unavailable')
			expect(await drained).toEqual(cut)
		})

		test('another drain with a shorter limit; a longer one does not extend it', async () => {
			const { handle, drained } = await stuck()
			const shorter = handle.drain({ timeoutMs: 30 })
			const longer = handle.drain({ timeoutMs: 90_000 })
			expect(await Promise.all([drained, shorter, longer])).toEqual([cut, cut, cut])
			await handle.close()
		})
	})

	test('a client that never answers the close does not hold it up', async () => {
		const { port, server } = await redAndBlue()
		const frozen = await connect(port, 'red')
		frozen.freeze()
		const handle = server.runtime('red')
		await handle.drain({ timeoutMs: 50 })
		await handle.close()
		expect(handle.state).toBe('unavailable')
	})

	test('closing without a drain, twice and at once, and opening again on the same store', async () => {
		const { port, server, runtime, stores } = await redAndBlue()
		const red = await connect(port, 'red')
		red.upload('b1', createTestOperations(1, 'red-device'))
		await red.acknowledged('b1')
		const handle = server.runtime('red')
		await Promise.all([handle.close(), handle.close(), handle.drain({ timeoutMs: 5 })])
		await handle.close()
		expect(await red.closed).toEqual({ code: 1012 })

		// The device's write is still there, and the store is the caller's to use.
		expect(await stores.red.getOperationCount()).toBe(1)
		await handle.open(runtime('red'))
		const again = await connect(port, 'red')
		again.upload('b2', createTestOperations(2, 'red-device').slice(1))
		expect(await again.acknowledged('b2')).not.toBeNull()
		expect(await stores.red.getOperationCount()).toBe(2)
	})

	test('a drain that comes while the runtime is opening acts on it', async () => {
		const { server } = await start([entry('red', null)])
		const handle = server.runtime('red')
		const opening = handle.open({ store: await newStore('red') })
		const closing = handle.close()
		await opening
		await closing
		expect(handle.state).toBe('unavailable')
	})
})

describe('a failure inside one runtime', () => {
	test('a store and an auth provider that fail every call harm neither the process nor the others', async () => {
		const crashes: unknown[] = []
		const crash = (error: unknown): void => void crashes.push(error)
		process.on('unhandledRejection', crash)
		process.on('uncaughtException', crash)
		try {
			let broken = false
			const real = await newStore('red')
			// Longer than a WebSocket close reason may be, as a database error is.
			const failure = () => new Error(`Failed query: ${'select '.repeat(60)}`)
			const memory = new Set(['getSchema', 'getNodeId', 'getVersionVector'])
			const store = new Proxy(real, {
				get(target, property) {
					const value: unknown = Reflect.get(target, property, target)
					if (typeof value !== 'function') return value
					return (...args: unknown[]) => {
						const result: unknown = value.apply(target, args)
						if (!broken || memory.has(String(property))) return result
						if (!(result instanceof Promise)) return result
						result.catch(() => {})
						return Promise.reject(failure())
					}
				},
			})
			const { port, server } = await start([
				entry('red', {
					store,
					syncOptions: {
						deliveryPollIntervalMs: 5,
						relayRetransmitIntervalMs: 5,
						sessionRevalidationIntervalMs: 5,
						auth: {
							async authenticate() {
								if (broken) throw failure()
								return { userId: 'user-1' }
							},
						},
					},
					httpRoutes: [
						{
							path: '/api',
							handle: async ({ kora }) => ({ status: 200, body: await kora.query('todos') }),
						},
					],
				}),
				entry('blue', { store: await newStore('blue') }),
			])
			const red = await connect(port, 'red')
			const blue = await connect(port, 'blue')
			broken = true
			red.upload('fails', createTestOperations(1, 'red-device'))
			expect(await red.next((message) => message.type === 'error')).toMatchObject({
				retriable: true,
			})
			await red.closed
			expect((await request(port, RED, '/api')).status).toBe(500)
			await vi.waitFor(() =>
				expect(logs).toContainEqual(expect.objectContaining({ event: 'delivery_poll.failed' })),
			)
			blue.upload('b1', createTestOperations(1, 'blue-device'))
			expect(await blue.acknowledged('b1')).not.toBeNull()
			expect(server.runtime('red').state).toBe('serving')

			// It recovers by itself once its database is back.
			broken = false
			const again = await connect(port, 'red')
			again.upload('works', createTestOperations(1, 'red-device'))
			expect(await again.acknowledged('works')).not.toBeNull()

			broken = true
			await server.runtime('red').close()
			expect(server.runtime('red').state).toBe('unavailable')
			await new Promise((resolve) => setImmediate(resolve))
			expect(crashes).toEqual([])
		} finally {
			process.off('unhandledRejection', crash)
			process.off('uncaughtException', crash)
		}
	})
})

describe('the server itself', () => {
	test('stop drains and closes everything, and is safe to call twice', async () => {
		const { port, server } = await redAndBlue()
		const red = await connect(port, 'red')
		await Promise.all([server.stop(), server.stop()])
		expect(await red.closed).toEqual({ code: 1012 })
		expect(server.runtime('red').state).toBe('unavailable')
		await expect(request(port, OPS, '/health')).rejects.toThrow(/ECONNREFUSED/)
		await expect(server.runtime('red').open({ store: await newStore('x') })).rejects.toThrow(
			/stopping/,
		)
		await expect(server.start()).rejects.toBeInstanceOf(SharedServerStateError)
	})

	test('a taken port rejects start', async () => {
		const { port } = await start([])
		const second = createSharedServer(configOf([], { port }))
		await expect(second.start()).rejects.toThrow(/EADDRINUSE/)
	})

	test('a configuration it cannot serve safely throws', async () => {
		const refuses = (hosts: HostEntryConfig[], over: Partial<SharedServerConfig> = {}): void => {
			expect(() => createSharedServer(configOf(hosts, over))).toThrow(InvalidServerConfigError)
		}
		refuses([entry('red', null), entry('red', null, { hosts: ['b.example.com'] })])
		refuses([entry('red', null), entry('blue', null, { hosts: [RED] })])
		refuses([entry('red', null, { hosts: [OPS] })])
		refuses([entry('red', null, { hosts: [] })])
		refuses([entry('red', null, { hosts: ['*.example.com'] })])
		refuses([], { platform: { hosts: [], readinessPath: '/__kora/ready', ready: () => true } })
		// From JavaScript, where the types do not stop it.
		refuses([], { operationalAuth: { mode: 'disabled', adminToken: 'x' } as { mode: 'disabled' } })
		refuses([], { operationalAuth: { mode: 'tokens' } as unknown as { mode: 'disabled' } })
		expect(() => createSharedServer(configOf([])).runtime('nobody')).toThrow(SharedServerStateError)
	})
})

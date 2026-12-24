import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest'
import { type Reply, request } from '../../tests/fixtures/shared-server-client'
import { MemoryServerStore } from '../store/memory-server-store'
import {
	type ProductionServer,
	type ProductionServerConfig,
	createProductionServer,
} from './production-server'
import { InvalidServerConfigError } from './server-config-error'
import { type HostEntryConfig, type SharedServer, createSharedServer } from './shared-server'

let dist: string
let servers: (ProductionServer | SharedServer)[] = []

beforeAll(() => {
	dist = mkdtempSync(join(tmpdir(), 'kora-headers-'))
	writeFileSync(join(dist, 'index.html'), '<!doctype html><title>The app</title>')
	writeFileSync(join(dist, 'app.js'), 'console.log("app")')
})
afterAll(() => rmSync(dist, { recursive: true, force: true }))
afterEach(async () => {
	await Promise.all(servers.map((server) => server.stop()))
	servers = []
})

const HTML = { accept: 'text/html' }
const routes = [
	{
		path: '/api',
		handle: async ({ path }: { path: string }) => {
			if (path === '/api/fails') throw new Error('expected by this test')
			const headers: Record<string, Record<string, string>> = {
				'/api/embed': { 'content-security-policy': 'frame-ancestors https://partner.example.com' },
				'/api/deny': { 'X-Frame-Options': 'DENY' },
				'/api/policy': { 'content-security-policy': "default-src 'none'" },
				'/api/own': { 'X-App': 'route' },
			}
			return { status: 200, body: {}, headers: headers[path] ?? {} }
		},
	},
]

async function start(config: Partial<ProductionServerConfig> = {}) {
	const server = createProductionServer({
		store: new MemoryServerStore('s'),
		port: 0,
		staticDir: dist,
		httpRoutes: routes,
		...config,
	})
	servers.push(server)
	const port = Number(new URL(await server.start()).port)
	return (path: string, headers: Record<string, string> = {}, method = 'GET') =>
		request(port, 'localhost', path, { headers, method })
}

const framing = (reply: Reply) => [
	reply.headers['x-frame-options'],
	reply.headers['content-security-policy'],
]
const SAME_ORIGIN = ['SAMEORIGIN', "frame-ancestors 'self'"]

describe('responseHeaders of a production server', () => {
	test('by default no answer can be framed by another origin', async () => {
		const get = await start()
		const shell = await get('/', HTML)
		const answers = [
			shell,
			await get('/orders/7', HTML),
			await get('/app.js'),
			await get('/', { ...HTML, 'if-none-match': String(shell.headers.etag) }),
			await get('/missing.png'),
			await get('/', {}, 'POST'),
			await get('/health'),
			await get('/__kora'),
			await get('/kora-sync/read'),
			await get('/api/thing'),
			await get('/api/fails'),
		]
		expect(answers.map((reply) => reply.status)).toEqual([
			200, 200, 200, 304, 404, 405, 200, 200, 404, 200, 500,
		])
		for (const reply of answers) expect(framing(reply)).toEqual(SAME_ORIGIN)
	})

	test('headers the app adds reach files, the shell, routes and errors', async () => {
		const get = await start({
			responseHeaders: { 'Strict-Transport-Security': 'max-age=60', 'X-App': 'server' },
		})
		for (const path of ['/', '/app.js', '/missing.png', '/api/thing', '/api/fails', '/health']) {
			const reply = await get(path)
			expect(reply.headers['strict-transport-security'], path).toBe('max-age=60')
			expect(framing(reply), path).toEqual(SAME_ORIGIN)
		}
		// What the answer itself says still wins, and the server's own headers are all there.
		expect((await get('/api/own')).headers['x-app']).toBe('route')
		expect((await get('/app.js')).headers).toMatchObject({
			'content-type': 'text/javascript; charset=utf-8',
			'cache-control': 'no-cache',
			'x-content-type-options': 'nosniff',
			'cross-origin-opener-policy': 'same-origin',
		})
	})

	const POLICY = "frame-ancestors 'self' https://partner.example.com"
	test.each([
		['a policy naming who may frame', { 'content-security-policy': POLICY }, [undefined, POLICY]],
		[
			'a policy silent on framing',
			{ 'Content-Security-Policy': "object-src 'none'" },
			['SAMEORIGIN', "object-src 'none'"],
		],
		['X-Frame-Options: DENY', { 'X-Frame-Options': 'DENY' }, ['DENY', undefined]],
		['X-Frame-Options: null', { 'x-frame-options': null }, [undefined, undefined]],
		['no policy', { 'Content-Security-Policy': null }, ['SAMEORIGIN', undefined]],
	])('%s replaces the default', async (_name, responseHeaders, expected) => {
		const get = await start({ responseHeaders: responseHeaders as Record<string, string | null> })
		expect(framing(await get('/', HTML))).toEqual(expected)
	})

	test("a route's own framing rule is the only one on its answer", async () => {
		const get = await start()
		expect(framing(await get('/api/embed'))).toEqual([
			undefined,
			'frame-ancestors https://partner.example.com',
		])
		// `frame-ancestors 'self'` beside it would win, and allow more than the route did.
		expect(framing(await get('/api/deny'))).toEqual(['DENY', undefined])
	})

	const APP_POLICY = "object-src 'none'; frame-ancestors 'self' https://partner.example.com"
	test.each<[string, string, Record<string, string>, [string | undefined, string | undefined]]>([
		[
			"a route's X-Frame-Options replaces the app's frame-ancestors, and nothing else of it",
			'/api/deny',
			{ 'Content-Security-Policy': APP_POLICY },
			['DENY', "object-src 'none'"],
		],
		[
			'the same when the policy says nothing else',
			'/api/deny',
			{ 'Content-Security-Policy': POLICY },
			['DENY', undefined],
		],
		[
			"a route's policy silent on framing keeps the app's frame-ancestors",
			'/api/policy',
			{ 'Content-Security-Policy': APP_POLICY },
			[undefined, "default-src 'none', frame-ancestors 'self' https://partner.example.com"],
		],
		[
			"a route's frame-ancestors replaces the app's X-Frame-Options",
			'/api/embed',
			{ 'X-Frame-Options': 'DENY' },
			[undefined, 'frame-ancestors https://partner.example.com'],
		],
		[
			"a route's policy silent on framing keeps the default",
			'/api/policy',
			{},
			['SAMEORIGIN', "default-src 'none', frame-ancestors 'self'"],
		],
	])('%s', async (_name, path, responseHeaders, expected) => {
		const get = await start({ responseHeaders })
		expect(framing(await get(path))).toEqual(expected)
	})

	test.each([
		['a name HTTP does not allow', { 'X App': 'a' }],
		['a value that would start another header', { 'X-App': 'a\r\nSet-Cookie: b=c' }],
		['an empty value', { 'X-App': '' }],
		['a value that is not text', { 'X-App': 1 }],
		['a name given twice', { 'X-App': 'a', 'x-app': 'b' }],
		['Content-Type', { 'Content-Type': 'text/plain' }],
		['content-length', { 'content-length': '1' }],
		['Cache-Control', { 'Cache-Control': 'public' }],
		['Vary', { Vary: '*' }],
		['Set-Cookie', { 'Set-Cookie': 'a=b' }],
		['Cross-Origin-Opener-Policy', { 'Cross-Origin-Opener-Policy': 'unsafe-none' }],
		['Cross-Origin-Embedder-Policy, even to remove it', { 'Cross-Origin-Embedder-Policy': null }],
		['CORS headers', { 'Access-Control-Allow-Origin': '*' }],
		['something other than an object', [['X-App', 'a']]],
	])('refuses %s when the server is created', (_name, responseHeaders) => {
		const create = () =>
			createProductionServer({
				store: new MemoryServerStore('s'),
				responseHeaders: responseHeaders as Record<string, string>,
			})
		expect(create).toThrow(InvalidServerConfigError)
		expect(create).toThrow(/createProductionServer: responseHeaders/)
	})
})

describe('responseHeaders of a shared server', () => {
	const entry = (id: string, over: Partial<HostEntryConfig> = {}): HostEntryConfig => ({
		id,
		hosts: [`${id}.example.com`],
		staticDir: dist,
		unavailable: { status: 503, code: 'PAUSED', retryAfterSeconds: 7 },
		runtime: { store: new MemoryServerStore(id), httpRoutes: [...routes.map((r) => ({ ...r }))] },
		...over,
	})
	const create = (hosts: HostEntryConfig[]): SharedServer => {
		const server = createSharedServer({
			port: 0,
			operationalAuth: { mode: 'disabled' },
			platform: { hosts: ['ops.example.com'], readinessPath: '/ready', ready: () => true },
			logger: { log: () => {} },
			hosts,
		})
		servers.push(server)
		return server
	}

	test('each entry has its own, on every answer, with a runtime or without', async () => {
		const server = create([
			entry('red', { responseHeaders: { 'X-App': 'red', 'X-Frame-Options': 'DENY' } }),
			entry('blue'),
		])
		const port = Number(new URL(await server.start()).port)
		const check = async (paths: string[]): Promise<void> => {
			for (const path of paths) {
				const red = await request(port, 'red.example.com', path, { headers: HTML })
				expect([red.headers['x-app'], ...framing(red)], path).toEqual(['red', 'DENY', undefined])
				const blue = await request(port, 'blue.example.com', path, { headers: HTML })
				expect([blue.headers['x-app'], ...framing(blue)], path).toEqual([undefined, ...SAME_ORIGIN])
			}
		}
		const paths = ['/', '/app.js', '/api/thing', '/api/fails', '/health', '/__kora', '/kora-sync']
		await check(paths)
		await Promise.all(['red', 'blue'].map((id) => server.runtime(id).close()))
		await check(paths)
	})

	test('a header that cannot be used names its entry when the server is created', () => {
		expect(() => create([entry('red', { responseHeaders: { ETag: 'x' } })])).toThrow(
			/createSharedServer: responseHeaders of "red"/,
		)
	})
})

/**
 * Two runtimes of one shared server, each with its own Kora auth server: user store and secret.
 * An account, a token or a device of one must mean nothing to the other, whatever host it is
 * presented on.
 */
import { request as httpRequest } from 'node:http'
import { defineSchema, t } from '@korajs/core'
import {
	MemoryServerStore,
	type SharedServer,
	createSharedServer,
	createSilentLogger,
} from '@korajs/server'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { createKoraAuthServer } from '../../src/server'

const RED = 'red.example.com'
const BLUE = 'blue.example.com'
const schema = defineSchema({
	version: 1,
	collections: { notes: { fields: { title: t.string() } } },
})

interface Reply {
	readonly status: number
	readonly body: { data?: { tokens?: { accessToken: string; refreshToken: string } } }
}

describe('a shared server with Kora auth', () => {
	let server: SharedServer
	let port: number

	beforeEach(async () => {
		const entry = async (id: string) => {
			const store = new MemoryServerStore(id)
			await store.setSchema(schema)
			const auth = createKoraAuthServer({
				allowInMemory: true,
				jwtSecret: `${id}-secret-that-is-long-enough-for-a-test`,
			})
			return {
				id,
				hosts: [`${id}.example.com`],
				staticDir: '/nonexistent',
				unavailable: { status: 503, code: 'PAUSED', retryAfterSeconds: 1 } as const,
				runtime: { store, syncOptions: { auth: auth.auth }, httpRoutes: [auth.httpRoute] },
			}
		}
		server = createSharedServer({
			port: 0,
			operationalAuth: { mode: 'disabled' },
			platform: { hosts: [], readinessPath: '/ready', ready: () => true },
			hosts: [await entry('red'), await entry('blue')],
			logger: createSilentLogger(),
		})
		port = Number(new URL(await server.start()).port)
	})

	afterEach(() => server.stop({ timeoutMs: 1_000 }))

	const call = (host: string, method: string, path: string, body?: unknown, token?: string) =>
		new Promise<Reply>((resolve, reject) => {
			const req = httpRequest(
				{
					port,
					host: '127.0.0.1',
					method,
					path,
					headers: {
						host,
						'content-type': 'application/json',
						...(token ? { authorization: `Bearer ${token}` } : {}),
					},
				},
				(res) => {
					let text = ''
					res.setEncoding('utf8')
					res.on('data', (chunk) => {
						text += chunk
					})
					res.on('end', () =>
						resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : {} }),
					)
				},
			)
			req.on('error', reject)
			req.end(body === undefined ? undefined : JSON.stringify(body))
		})

	const account = { email: 'ama@example.com', password: 'correct horse battery staple' }
	const read = { queries: [{ id: 'q', collection: 'notes' }] }

	test('an account and its tokens belong to one runtime', async () => {
		const made = await call(RED, 'POST', '/auth/signup', account)
		expect(made.status).toBe(201)
		const tokens = made.body.data?.tokens
		if (!tokens) throw new Error('signup gave no tokens')

		expect((await call(RED, 'GET', '/auth/me', undefined, tokens.accessToken)).status).toBe(200)
		expect((await call(BLUE, 'GET', '/auth/me', undefined, tokens.accessToken)).status).toBe(401)
		expect((await call(BLUE, 'POST', '/auth/signin', account)).status).toBe(401)
		expect(
			(await call(BLUE, 'POST', '/auth/refresh', { refreshToken: tokens.refreshToken })).status,
		).toBe(401)
		// The data endpoint judges the token itself.
		const own = await call(RED, 'POST', '/kora-sync/read', read, tokens.accessToken)
		const other = await call(BLUE, 'POST', '/kora-sync/read', read, tokens.accessToken)
		expect(own.status).not.toBe(401)
		expect(other.status).toBe(401)

		// The same address may sign up with the other: a different account.
		expect((await call(BLUE, 'POST', '/auth/signup', account)).status).toBe(201)
	})

	test('closing one leaves sign-in on the other working', async () => {
		await call(BLUE, 'POST', '/auth/signup', account)
		await server.runtime('red').close()
		expect((await call(RED, 'POST', '/auth/signin', account)).status).toBe(503)
		expect((await call(BLUE, 'POST', '/auth/signin', account)).status).toBe(200)
	})
})

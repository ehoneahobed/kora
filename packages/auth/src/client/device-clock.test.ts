import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthClient } from './auth-client'
import { createMemoryAuthTokenStorage } from './storage'

/*
 * A device whose clock is wrong, against a server whose clock is right: token expiry is a
 * fact of the server's clock, so only the server's word may end a session.
 */

const SERVER = 'https://auth.example.test'
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

function b64url(value: unknown): string {
	return btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function json(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json' },
	})
}

describe('a device whose clock is wrong', () => {
	let trueTime = 0
	let clockError = 0
	let online = true
	let revoked = false
	const calls: string[] = []

	beforeEach(() => {
		trueTime = Date.parse('2026-10-01T08:00:00Z')
		clockError = 0
		online = true
		revoked = false
		calls.length = 0
		vi.spyOn(Date, 'now').mockImplementation(() => trueTime + clockError)
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	function mint(type: 'access' | 'refresh'): string {
		const issued = trueTime
		return `${b64url({ alg: 'HS256' })}.${b64url({
			sub: 'user-1',
			dev: 'device-1',
			type,
			iat: Math.floor(issued / 1000),
			iatMs: issued,
			exp: Math.floor(issued / 1000) + (type === 'access' ? 15 * 60 : 60 * 86_400),
		})}.sig`
	}

	const expiredByTheServer = (token: string): boolean => {
		const payload = JSON.parse(atob(token.split('.')[1] ?? '')) as { exp: number }
		return payload.exp * 1000 <= trueTime
	}

	const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
		if (!online) throw new TypeError('offline')
		const path = String(input).slice(SERVER.length)
		calls.push(path)
		if (path === '/auth/refresh') {
			const { refreshToken } = JSON.parse(String(init?.body)) as { refreshToken: string }
			if (revoked || expiredByTheServer(refreshToken)) {
				return json(401, { error: 'Invalid or expired refresh token.' })
			}
			return json(200, { data: { accessToken: mint('access'), refreshToken: mint('refresh') } })
		}
		if (path === '/auth/me') {
			const token = new Headers(init?.headers).get('Authorization')?.slice('Bearer '.length) ?? ''
			if (revoked || expiredByTheServer(token))
				return json(401, { error: 'Invalid or expired token.' })
			return json(200, { data: { id: 'user-1', email: 'a@example.test', name: 'A' } })
		}
		return json(404, {})
	}) as typeof fetch

	async function signedInDevice() {
		const storage = createMemoryAuthTokenStorage()
		await storage.setTokens(mint('access'), mint('refresh'))
		const client = (): AuthClient => new AuthClient({ serverUrl: SERVER, storage, fetch: fetchFn })
		return { storage, client }
	}

	it('60 minutes slow and offline for 45 minutes: starting again keeps the person signed in', async () => {
		clockError = -60 * MINUTE
		const { client } = await signedInDevice()
		trueTime += 45 * MINUTE
		const auth = client()
		await auth.initialize()
		expect(auth.state).toBe('authenticated')
		expect(auth.session?.status).toBe('fresh')
	})

	it('a session the server really ended still signs the device out', async () => {
		clockError = -60 * MINUTE
		const { client, storage } = await signedInDevice()
		trueTime += 45 * MINUTE
		revoked = true
		const auth = client()
		await auth.initialize()
		expect(auth.state).toBe('unauthenticated')
		expect(await storage.getRefreshToken()).toBeNull()
		expect(calls.filter((path) => path === '/auth/refresh')).toHaveLength(1)
	})

	it('a clock months ahead does not end a session the server still accepts', async () => {
		clockError = 90 * DAY
		const { client } = await signedInDevice()
		const auth = client()
		await auth.initialize()
		expect(auth.state).toBe('authenticated')
		expect(await auth.getAccessToken()).not.toBeNull()
	})

	it('offline, a refresh token past its end still ends the session', async () => {
		const { client, storage } = await signedInDevice()
		trueTime += 61 * DAY
		online = false
		const auth = client()
		await auth.initialize()
		expect(auth.state).toBe('unauthenticated')
		expect(await storage.getRefreshToken()).toBeNull()
	})

	it('a steadily slow clock is not taken for one that was set back', async () => {
		clockError = -60 * MINUTE
		const { client } = await signedInDevice()
		trueTime += 20 * MINUTE
		const auth = client()
		await auth.initialize()
		await auth.refreshAccessToken()
		trueTime += 45 * MINUTE
		online = false
		expect(await auth.getAccessToken()).toBeNull()
		expect(auth.session?.status).toBe('offline')
		// Setting it back further, to stretch the time allowed offline, still locks.
		auth.destroy()
		clockError -= 3 * 60 * MINUTE
		const restarted = client()
		await restarted.initialize()
		expect(restarted.session?.status).toBe('locked')
		restarted.destroy()
	})

	it('a clock corrected backwards does not postpone the next attempt', async () => {
		clockError = 5 * 60 * MINUTE
		const { client } = await signedInDevice()
		online = false
		const auth = client()
		await auth.initialize()
		await auth.getAccessToken()
		await auth.getAccessToken()
		clockError = 0
		trueTime += 20 * MINUTE
		online = true
		expect(await auth.getAccessToken()).not.toBeNull()
		auth.destroy()
	})
})

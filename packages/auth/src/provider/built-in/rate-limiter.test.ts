import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { TokenManager } from '../../tokens/token-manager'
import { InMemoryOAuthStateStore } from '../oauth/oauth-flow'
import { BuiltInAuthRoutes, InMemoryChallengeStore, InMemoryRateLimiter } from './auth-routes'
import { InMemoryOneTimeTokenStore } from './one-time-tokens'
import { InMemoryUserStore } from './user-store'

/**
 * What a stranger can make the in-memory limiters hold: keys come from requests, so they are
 * bounded in length and number, and forgotten once they no longer limit anything.
 */
const MINUTE = 60_000

/** How many entries a store's private maps hold (nothing public tells). */
function held(store: object): number {
	let count = 0
	for (const value of Object.values(store)) {
		if (value instanceof Map) count += value.size
		// The limiter keeps its maps one level down.
		else if (typeof value === 'object' && value !== null) count += held(value)
	}
	return count
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] })
	vi.setSystemTime(1_800_000_000_000)
})
afterEach(() => {
	vi.useRealTimers()
})

describe('InMemoryRateLimiter keeps a bounded number of entries', () => {
	test('an entry goes once its window has passed, whichever key is asked about', async () => {
		const limiter = new InMemoryRateLimiter(3, MINUTE)
		for (let i = 0; i < 100; i++) await limiter.consume(`old-${i}`)
		vi.advanceTimersByTime(MINUTE / 2)
		await limiter.consume('old-0')
		await limiter.consume('newer')
		vi.advanceTimersByTime(MINUTE / 2)
		await limiter.consume('now')
		// `old-0` was used again half a window ago, so it still counts.
		expect(held(limiter)).toBe(3)
		vi.advanceTimersByTime(MINUTE)
		expect(await limiter.isAllowed('now')).toBe(true)
		expect(held(limiter)).toBe(0)
	})

	test('record keeps no more attempts for a key than decide its limit', async () => {
		const limiter = new InMemoryRateLimiter(3, MINUTE)
		for (let i = 0; i < 50; i++) await limiter.record('key')
		expect(await limiter.isAllowed('key')).toBe(false)
		vi.advanceTimersByTime(MINUTE)
		expect(await limiter.isAllowed('key')).toBe(true)
	})

	test('a flood of other keys never frees one that is at its limit', async () => {
		const limiter = new InMemoryRateLimiter(3, MINUTE, 50)
		for (let i = 0; i < 3; i++) expect(await limiter.consume('target')).toBe(true)
		let flood = 0
		for (; flood < 20_000; flood++) await limiter.consume(`flood-${flood}`)
		expect(await limiter.consume('target')).toBe(false)
		expect(held(limiter)).toBeLessThan(2_000)
	})

	test('a key first seen when the map is full is still limited, now and once there is room', async () => {
		const limiter = new InMemoryRateLimiter(3, MINUTE, 50)
		for (let i = 0; i < 50; i++) await limiter.consume(`flood-${i}`)
		vi.advanceTimersByTime(MINUTE / 2)
		for (let i = 0; i < 3; i++) expect(await limiter.consume('target')).toBe(true)
		expect(await limiter.consume('target')).toBe(false)
		expect(await limiter.isAllowed('target')).toBe(false)
		// The flood's entries are gone, the target's own attempts are not.
		vi.advanceTimersByTime(MINUTE / 2)
		expect(await limiter.consume('target')).toBe(false)
		vi.advanceTimersByTime(MINUTE / 2)
		expect(await limiter.consume('target')).toBe(true)
	})

	test('when the map is full, other people can still sign in', async () => {
		const limiter = new InMemoryRateLimiter(3, MINUTE, 50)
		for (let i = 0; i < 50; i++) await limiter.consume(`flood-${i}`)
		let allowed = 0
		for (let i = 0; i < 100; i++) if (await limiter.consume(`person-${i}`)) allowed += 1
		expect(allowed).toBeGreaterThan(90)
	})
})

const routes = (limiter: InMemoryRateLimiter): BuiltInAuthRoutes =>
	new BuiltInAuthRoutes({
		userStore: new InMemoryUserStore(),
		tokenManager: new TokenManager({ secret: TokenManager.generateSecret() }),
		rateLimiter: limiter,
	})

describe('a client with many addresses', () => {
	const noSignUp = { email: 'x', password: '' }
	const signIn = { email: 'person@example.com', password: 'password-1' }

	test('the addresses of one IPv6 /64 share one limit, on every route', async () => {
		const limiter = new InMemoryRateLimiter(3, MINUTE)
		const auth = routes(limiter)
		const from = (i: number) => `2001:db8:0:1::${i.toString(16)}`
		const signUps = []
		for (let i = 0; i < 5; i++) signUps.push(await auth.handleSignUp(noSignUp, from(i)))
		expect(signUps.map((r) => r.status)).toEqual([400, 400, 400, 429, 429])
		const signIns = []
		for (let i = 0; i < 5; i++) {
			signIns.push(await auth.handleSignIn({ ...signIn, email: `p${i}@example.com` }, from(i)))
		}
		expect(signIns.map((r) => r.status)).toEqual([401, 401, 401, 429, 429])
		expect((await auth.handleSignUp(noSignUp, '2001:db8:0:2::1')).status).toBe(400)
	})

	test('an IPv4 address counts as one, however it is written', async () => {
		const auth = routes(new InMemoryRateLimiter(1, MINUTE))
		expect((await auth.handleSignUp(noSignUp, '203.0.113.7')).status).toBe(400)
		expect((await auth.handleSignUp(noSignUp, '::ffff:203.0.113.7')).status).toBe(429)
	})

	test('a flood of addresses locks nobody out, and frees no account', async () => {
		const limiter = new InMemoryRateLimiter(3, MINUTE, 50)
		const auth = routes(limiter)
		for (let i = 0; i < 3; i++) await auth.handleSignIn(signIn, `198.51.100.${i}`)
		for (let i = 0; i < 20_000; i++) {
			await auth.handleSignUp(noSignUp, `2001:db8:${i.toString(16)}:1::1`)
		}
		expect(held(limiter)).toBeLessThan(200)
		const others = []
		for (let i = 0; i < 20; i++) {
			const other = { ...signIn, email: `other-${i}@example.com` }
			others.push((await auth.handleSignIn(other, `203.0.113.${i}`)).status)
		}
		expect(others).toEqual(others.map(() => 401))
		expect((await auth.handleSignIn(signIn, '192.0.2.1')).status).toBe(429)
	})

	test('an email cannot pass for an address', async () => {
		const limiter = new InMemoryRateLimiter(1, MINUTE, 1)
		const auth = routes(limiter)
		const odd = { ...signIn, email: 'signin:ip:1.2.3.4@example.com' }
		await auth.handleSignIn(odd)
		for (let i = 0; i < 5; i++) await auth.handleSignUp(noSignUp, `203.0.113.${i}`)
		expect((await auth.handleSignIn(odd)).status).toBe(429)
	})
})

describe('sign-in and the length of an email', () => {
	test('an email over 254 characters is refused before anything is counted', async () => {
		const limiter = new InMemoryRateLimiter()
		const result = await routes(limiter).handleSignIn(
			{ email: `${'a'.repeat(243)}@example.com`, password: 'password-1' },
			'203.0.113.7',
		)
		expect(result.status).toBe(400)
		expect(held(limiter)).toBe(0)
	})

	test('one of 254 is looked up and counted like any other', async () => {
		const limiter = new InMemoryRateLimiter()
		const result = await routes(limiter).handleSignIn(
			{ email: `${'a'.repeat(242)}@example.com`, password: 'password-1' },
			'203.0.113.7',
		)
		expect(result.status).toBe(401)
		expect(held(limiter)).toBe(2)
	})
})

describe('other in-memory stores a request adds to', () => {
	test('send counts go once their hour has passed', async () => {
		const store = new InMemoryOneTimeTokenStore()
		for (let i = 0; i < 100; i++) await store.countSend(`user-${i}`, 1_000 + i, MINUTE)
		expect(await store.countSend('user-99', 2_000 + MINUTE, MINUTE)).toBe(1)
		expect(held(store)).toBe(1)
	})

	test('abandoned OAuth sign-ins go once they have expired', async () => {
		const store = new InMemoryOAuthStateStore()
		const start = (state: string) =>
			store.store({ state, provider: 'x', expiresAt: Date.now() + MINUTE } as Parameters<
				InMemoryOAuthStateStore['store']
			>[0])
		for (let i = 0; i < 100; i++) await start(`s-${i}`)
		vi.advanceTimersByTime(MINUTE + 1)
		await start('now')
		expect(held(store)).toBe(1)
	})

	test('unused device challenges go once they have expired', async () => {
		const store = new InMemoryChallengeStore()
		for (let i = 0; i < 100; i++) await store.store(`c-${i}`, 'device', Date.now() + MINUTE)
		vi.advanceTimersByTime(MINUTE + 1)
		await store.store('now', 'device', Date.now() + MINUTE)
		expect(held(store)).toBe(1)
	})
})

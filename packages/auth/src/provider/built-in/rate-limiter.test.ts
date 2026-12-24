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
	for (const value of Object.values(store)) if (value instanceof Map) count += value.size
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

describe('sign-in and the length of an email', () => {
	const routes = (limiter: InMemoryRateLimiter): BuiltInAuthRoutes =>
		new BuiltInAuthRoutes({
			userStore: new InMemoryUserStore(),
			tokenManager: new TokenManager({ secret: TokenManager.generateSecret() }),
			rateLimiter: limiter,
		})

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

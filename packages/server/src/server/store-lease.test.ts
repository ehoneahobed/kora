import { describe, expect, test } from 'vitest'
import { MemoryServerStore } from '../store/memory-server-store'
import { storeIdentity } from '../store/server-store'
import { RuntimeClosedError, leaseStore } from './store-lease'

describe('leaseStore', () => {
	test('passes calls on until it ends, then refuses those that would reach the database', async () => {
		const store = new MemoryServerStore('lease')
		const lease = leaseStore(store)
		expect(await lease.store.getOperationCount()).toBe(0)
		expect(storeIdentity(lease.store)).toBe(store)

		expect(await lease.end(1_000)).toBe(0)

		await expect(lease.store.getOperationCount()).rejects.toBeInstanceOf(RuntimeClosedError)
		// Answered from memory: callers use the value at once and expect no failure.
		expect(lease.store.getNodeId()).toBe(store.getNodeId())
		// The store itself is untouched.
		expect(await store.getOperationCount()).toBe(0)
	})

	test('ending waits for calls already made, for as long as it is told', async () => {
		const store = new MemoryServerStore('lease')
		let finish: (count: number) => void = () => {}
		store.getOperationCount = () =>
			new Promise<number>((resolve) => {
				finish = resolve
			})
		const lease = leaseStore(store)
		const call = lease.store.getOperationCount()
		expect(await lease.end(0)).toBe(1)

		const ended = lease.end(60_000)
		finish(7)
		expect(await ended).toBe(0)
		expect(await call).toBe(7)
	})
})

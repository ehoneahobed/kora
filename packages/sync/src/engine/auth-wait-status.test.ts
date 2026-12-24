import type { VersionVector } from '@korajs/core'
import { describe, expect, test, vi } from 'vitest'
import { summarizeSyncStatus } from '../status/summarize'
import { createMemoryTransportPair } from '../transport/memory-transport'
import type { SyncConfig } from '../types'
import { SyncEngine } from './sync-engine'
import type { SyncStore } from './sync-store'

type AuthState = Awaited<ReturnType<NonNullable<SyncConfig['authState']>>>['state']

function engineWith(state: () => AuthState): SyncEngine {
	const versionVector: VersionVector = new Map()
	const store: SyncStore = {
		getVersionVector: () => versionVector,
		getNodeId: () => 'test-node',
		applyRemoteOperation: vi.fn(async () => 'applied' as const),
		getOperationRange: vi.fn(async () => []),
	}
	return new SyncEngine({
		transport: createMemoryTransportPair().client,
		store,
		config: { url: 'ws://test', authState: async () => ({ state: state() }) },
	})
}

describe('sync status while the session has no fresh token', () => {
	test('a signed-in user the server cannot be reached for reads as offline, not signed out', async () => {
		// `createApp` reports an authenticated session without a fresh token as 'loading'.
		const engine = engineWith(() => 'loading')
		await engine.start()

		const status = engine.getStatus()
		expect(status).toMatchObject({
			status: 'offline',
			phase: 'suspended',
			reason: 'auth-loading',
		})
		expect(summarizeSyncStatus(status)).toMatchObject({ state: 'offline', title: 'Offline' })
	})

	test('a signed-out user is still asked to sign in, and the wait ends on an auth change', async () => {
		let state: AuthState = 'loading'
		const engine = engineWith(() => state)
		await engine.start()
		state = 'signed-out'
		engine.notifyAuthChanged()
		await engine.start()

		const status = engine.getStatus()
		expect(status).toMatchObject({ status: 'auth-required', reason: 'auth-required' })
		expect(summarizeSyncStatus(status).state).toBe('sign-in-required')
	})
})

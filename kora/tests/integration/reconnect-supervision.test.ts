/**
 * While sync is wanted, the engine is either connected or has a retry scheduled, and it
 * never spins: each test puts the app in a state no event used to lead out of.
 */
import 'fake-indexeddb/auto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createKoraAuthSync } from '@korajs/auth'
import { encodeJwt } from '@korajs/auth/server'
import { defineSchema, t } from '@korajs/core'
import type { SyncMessage, SyncTransport } from '@korajs/sync'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { KoraSyncServer, MemoryServerStore } from '../../../packages/server/src/index'
import { createServerTransportPair } from '../../../packages/server/src/internal'

let server: KoraSyncServer
let lineIsUp = true
let connects = 0
let last: LineTransport | null = null

class LineTransport implements SyncTransport {
	private inner: ReturnType<typeof createServerTransportPair>['client'] | null = null
	private onMsg: (m: SyncMessage) => void = () => {}
	private onCls: (r: string) => void = () => {}
	private onErr: (e: Error) => void = () => {}
	async connect(): Promise<void> {
		connects++
		last = this
		await new Promise((resolve) => setTimeout(resolve, 2))
		if (!lineIsUp) throw new Error('offline')
		const pair = createServerTransportPair()
		this.inner = pair.client
		pair.client.onMessage((m) => this.onMsg(m))
		pair.client.onClose((r) => this.onCls(r))
		pair.client.onError((e) => this.onErr(e))
		server.handleConnection(pair.server)
	}
	async disconnect(): Promise<void> {
		const inner = this.inner
		this.inner = null
		await inner?.disconnect()
	}
	send(message: SyncMessage): void {
		if (!this.inner) throw new Error('not connected')
		this.inner.send(message)
	}
	onMessage(h: (m: SyncMessage) => void): void {
		this.onMsg = h
	}
	onClose(h: (r: string) => void): void {
		this.onCls = h
	}
	onError(h: (e: Error) => void): void {
		this.onErr = h
	}
	isConnected(): boolean {
		return this.inner?.isConnected() ?? false
	}
	receive(message: SyncMessage): void {
		this.onMsg(message)
	}
}

vi.mock('../../src/create-sync-transport', () => ({
	createSyncTransport: () => new LineTransport(),
}))

const { createApp } = await import('../../src/create-app')
type AppConfig = Parameters<typeof createApp>[0]

const schema = defineSchema({
	version: 1,
	collections: { todos: { fields: { title: t.string() } } },
})

let dir: string
const apps: Array<ReturnType<typeof createApp>> = []
const unhandled: unknown[] = []
const onUnhandled = (error: unknown): void => {
	unhandled.push(error)
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function open(sync: Partial<NonNullable<AppConfig['sync']>> = {}) {
	const app = createApp({
		schema,
		store: { adapter: 'better-sqlite3', name: join(dir, 'app.db') },
		sync: { url: 'ws://memory', reconnectInterval: 20, maxReconnectInterval: 40, ...sync },
	})
	apps.push(app)
	return app
}

async function streaming(app: ReturnType<typeof createApp>): Promise<void> {
	await vi.waitFor(() => expect(app.getSyncEngine()?.getState()).toBe('streaming'), {
		timeout: 4000,
	})
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'kora-supervise-'))
	lineIsUp = true
	connects = 0
	server = new KoraSyncServer({ store: new MemoryServerStore('supervised') })
	process.on('unhandledRejection', onUnhandled)
})

afterEach(async () => {
	for (const app of apps.splice(0)) await app.close().catch(() => undefined)
	await server.stop()
	rmSync(dir, { recursive: true, force: true })
	process.off('unhandledRejection', onUnhandled)
	expect(unhandled.splice(0)).toEqual([])
})

describe('retries without a disconnect event', () => {
	test('a connect() that fails keeps trying until the line is back', async () => {
		const app = open()
		await app.ready
		lineIsUp = false
		await expect(app.sync?.connect()).rejects.toThrow('offline')
		await wait(60)
		lineIsUp = true
		await streaming(app)
	})

	test('a retryNow() that fails keeps trying', async () => {
		const app = open()
		await app.ready
		lineIsUp = false
		await expect(app.sync?.retryNow()).rejects.toThrow('offline')
		lineIsUp = true
		await streaming(app)
	})

	test('disconnect() and connect() within a millisecond end connected', async () => {
		const app = open()
		await app.ready
		// Again and again: while connecting, while connected, and while stopping.
		for (let ms = 0; ms < 12; ms++) {
			const calls = [app.sync?.connect()]
			await wait(ms)
			calls.push(app.sync?.disconnect(), app.sync?.connect())
			await Promise.all(calls)
			await streaming(app)
		}
	})

	test('a stopped retry loop does not swallow the next failure', async () => {
		const app = open()
		await app.ready
		await app.sync?.connect()
		await streaming(app)
		lineIsUp = false
		await last?.disconnect()
		last?.receive({
			type: 'error',
			messageId: 'e',
			code: 'INTERNAL',
			message: 'x',
			retriable: true,
		})
		const before = connects
		await vi.waitFor(() => expect(connects).toBeGreaterThan(before))
		// A retry is in flight now: the app connects by hand, and that fails too.
		await expect(app.sync?.connect()).rejects.toThrow('offline')
		lineIsUp = true
		await streaming(app)
	})

	test('nothing retries before anyone asked for a connection, nor after disconnect()', async () => {
		const app = open()
		await app.ready
		await wait(80)
		expect(connects).toBe(0)
		lineIsUp = false
		await expect(app.sync?.connect()).rejects.toThrow('offline')
		await app.sync?.disconnect()
		const before = connects
		await wait(120)
		expect(connects).toBe(before)
	})
})

describe('waiting for a refreshed token', () => {
	test('retries with backoff instead of following the auth events it causes, and recovers', async () => {
		const token = encodeJwt(
			{ sub: 'u1', dev: 'd1', type: 'access', jti: 'j', iat: 1, exp: 4_000_000_000 },
			'secret',
		)
		const listeners = new Set<() => void>()
		let status = 'fresh'
		let refreshes = 0
		let authServerIsUp = false
		const become = (next: string): void => {
			if (status === next) return
			status = next
			for (const listener of listeners) listener()
		}
		// Like the auth client: a cached token makes the session fresh, a failed refresh offline.
		const authClient = {
			state: 'authenticated' as const,
			getAccessToken: async () => {
				become('fresh')
				return token
			},
			refreshAccessToken: async () => {
				refreshes++
				// A spinning retry would never let the test end: stop answering it.
				if (refreshes > 500) return new Promise<null>(() => {})
				become(authServerIsUp ? 'fresh' : 'offline')
				return authServerIsUp ? token : null
			},
			getStoredClaims: async () => ({ sub: 'u1', dev: 'd1' }),
			onSessionChange: (listener: () => void) => {
				listeners.add(listener)
				return () => listeners.delete(listener)
			},
		}
		const app = open({ authClient: createKoraAuthSync({ authClient: authClient as never }) })
		await app.ready
		await app.sync?.connect()
		await streaming(app)
		last?.receive({
			type: 'error',
			messageId: 'e',
			code: 'AUTH_EXPIRED',
			message: 'expired',
			retriable: true,
		})
		await wait(1000)
		expect(refreshes).toBeGreaterThan(1)
		// Every 20 to 50 ms at most from the retry loop, and each may cause one auth event.
		expect(refreshes).toBeLessThan(110)
		authServerIsUp = true
		await streaming(app)
	})
})

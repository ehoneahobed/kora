import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineSchema, t } from '@korajs/core'
import { createSharedServer, createSqliteServerStore } from '@korajs/server'
import type { HostRuntimeConfig, ServerStore, SharedServer } from '@korajs/server'
import { WebSocketTransport } from '@korajs/sync'
import type { WebSocketTransportOptions } from '@korajs/sync'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { WebSocket } from 'ws'
import { TestDevice } from '../src/index'

/**
 * Several apps on one shared server, over real sockets: one is restored from an older backup and
 * reopened under a new history epoch, while the other goes on syncing and notices nothing.
 */
const schema = defineSchema({
	version: 1,
	collections: { sales: { fields: { title: t.string() } } },
})
type App = 'red' | 'blue'

let dir: string
let server: SharedServer
let port: number
const stores = new Map<App, ServerStore>()
const devices: TestDevice[] = []

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'kora-shared-epoch-'))
})
afterEach(async () => {
	for (const device of devices.splice(0)) await device.close()
	await server.stop({ timeoutMs: 500 })
	for (const store of stores.values()) await store.close()
	stores.clear()
	rmSync(dir, { recursive: true, force: true })
})

async function runtime(app: App, epoch: string, takeBack = false): Promise<HostRuntimeConfig> {
	const store = createSqliteServerStore({ filename: join(dir, `${app}.db`) })
	await store.setSchema(schema)
	stores.set(app, store)
	return {
		store,
		syncPath: '/kora-sync',
		syncOptions: {
			unscopedSharing: 'allow',
			historyEpoch: epoch,
			auth: {
				authenticate: async (token) => (token.startsWith(`${app}-`) ? { userId: token } : null),
			},
			...(takeBack ? { acceptResuppliedHistory: { until: new Date(Date.now() + 60_000) } } : {}),
		},
	}
}

async function closeApp(app: App): Promise<void> {
	await server.runtime(app).drain({ timeoutMs: 2_000 })
	await server.runtime(app).close()
	await stores.get(app)?.close()
	stores.delete(app)
}

async function device(app: App, name: string): Promise<TestDevice> {
	class Socket extends WebSocket {
		constructor() {
			super(`ws://127.0.0.1:${port}/kora-sync`, { headers: { Host: `${app}.example.com` } })
		}
	}
	const created = new TestDevice({
		name: `${app}-${name}`,
		schema,
		tmpDir: dir,
		user: `${app}-${name}`,
		server: { handleConnection: () => '' },
		createTransportPair: () => ({
			client: new WebSocketTransport({
				WebSocketImpl: Socket as unknown as WebSocketTransportOptions['WebSocketImpl'],
			}),
			serverTransport: null as never,
		}),
	})
	devices.push(created)
	await created.open()
	return created
}

const add = (on: TestDevice, title: string) => on.collection('sales').insert({ title })
const titlesOf = (rows: readonly Record<string, unknown>[]) =>
	rows.map((row) => String(row.title)).sort()

/** Reconnects as an app would, until the app's server and every given device hold exactly `want`. */
async function converge(app: App, on: TestDevice[], want: string[]): Promise<void> {
	await vi.waitFor(
		async () => {
			for (const each of on) {
				if (!each.isConnected()) await each.disconnect()
				await each.sync()
			}
			expect(titlesOf((await server.runtime(app).kora?.query('sales')) ?? [])).toEqual(want)
			for (const each of on) expect(titlesOf(await each.getState('sales'))).toEqual(want)
		},
		{ timeout: 20_000, interval: 50 },
	)
}

test('one app is restored under a new epoch while another goes on syncing', async () => {
	const host = (app: App, open: HostRuntimeConfig) => ({
		id: app,
		hosts: [`${app}.example.com`],
		staticDir: dir,
		unavailable: { status: 503 as const, code: 'RESTORING', retryAfterSeconds: 1 },
		runtime: open,
	})
	server = createSharedServer({
		port: 0,
		operationalAuth: { mode: 'disabled' },
		platform: { hosts: [], readinessPath: '/ready', ready: () => true },
		hosts: [
			host('red', await runtime('red', 'red-1')),
			host('blue', await runtime('blue', 'blue-1')),
		],
	})
	port = Number(new URL(await server.start()).port)

	const [stays, gone, blue] = [
		await device('red', 'stays'),
		await device('red', 'gone'),
		await device('blue', 'till'),
	]
	const blueRebases: unknown[] = []
	await add(stays, 'kept')
	await add(blue, 'blue 1')
	await converge('red', [stays, gone], ['kept'])
	await converge('blue', [blue], ['blue 1'])
	blue.emitter.on('sync:history-rebase', (event) => void blueRebases.push(event))

	await closeApp('red')
	copyFileSync(join(dir, 'red.db'), join(dir, 'red.backup'))
	await server.runtime('red').open(await runtime('red', 'red-1'))
	await add(stays, 'lost, its author stays')
	await add(gone, 'lost, its author is gone')
	const all = ['kept', 'lost, its author is gone', 'lost, its author stays']
	await converge('red', [stays, gone], all)
	await gone.close()
	devices.splice(devices.indexOf(gone), 1)

	await closeApp('red')
	await add(blue, 'blue 2')
	for (const suffix of ['', '-wal', '-shm']) {
		const file = join(dir, `red.db${suffix}`)
		if (existsSync(file)) rmSync(file)
	}
	copyFileSync(join(dir, 'red.backup'), join(dir, 'red.db'))
	await server.runtime('red').open(await runtime('red', 'red-2', true))
	expect(titlesOf((await server.runtime('red').kora?.query('sales')) ?? [])).toEqual(['kept'])

	await converge('red', [stays], all)
	expect(blue.isConnected()).toBe(true)
	await converge('blue', [blue], ['blue 1', 'blue 2'])
	expect(blueRebases).toEqual([])
	expect(await stays.getRejectedOperations()).toEqual([])
})

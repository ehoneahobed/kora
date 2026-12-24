import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	HybridLogicalClock,
	type KoraEvent,
	type Operation,
	createOperation,
	defineSchema,
	t,
} from '@korajs/core'
import { createSqliteServerStore } from '@korajs/server'
import type { ServerStore, ServerTransport } from '@korajs/server'
import { createServerTransportPair } from '@korajs/server/internal'
import type { SyncMessage, SyncTransport } from '@korajs/sync'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import {
	TestDevice,
	type TestDeviceOptions,
	TestServer,
	type TestServerOptions,
} from '../src/index'

/**
 * A server database replaced by an older copy of itself, with a new `historyEpoch`: every
 * device must notice, take the whole history again and send back what the replacement lost,
 * whoever wrote it. Runs against a real SQLite server file, copied and put back.
 */
const schema = defineSchema({
	version: 1,
	collections: {
		sales: { fields: { title: t.string(), note: t.string().default('') } },
	},
})

type HistoryEvent = Extract<KoraEvent, { type: 'sync:history-rebase' }>
type CompletedEvent = Extract<HistoryEvent, { phase: 'completed' }>

let dir: string
let file: string
let epoch: string | undefined
let options: Partial<TestServerOptions<ServerStore>>
/** Whether the operator takes other devices' operations back, as after a restore. */
let takeBack: boolean
let server: TestServer<ServerStore> | null
const devices: TestDevice[] = []

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'kora-epoch-'))
	file = join(dir, 'server.db')
	epoch = 'epoch-1'
	options = {}
	takeBack = true
	server = null
})

afterEach(async () => {
	for (const device of devices.splice(0)) await device.close()
	await server?.close()
	rmSync(dir, { recursive: true, force: true })
})

function running(): TestServer<ServerStore> {
	if (!server) throw new Error('No server is running')
	return server
}

async function start(): Promise<void> {
	server = new TestServer<ServerStore>(schema, {
		...options,
		store: createSqliteServerStore({ filename: file, nodeId: 'server-node' }),
		...(epoch !== undefined ? { historyEpoch: epoch } : {}),
		...(takeBack ? { acceptResuppliedHistory: { until: new Date(Date.now() + 60_000) } } : {}),
	})
	await server.ready
}

async function stop(): Promise<void> {
	for (const device of devices) await device.disconnect()
	await server?.close()
	server = null
}

async function backup(name: string): Promise<void> {
	await stop()
	copyFileSync(file, join(dir, name))
	await start()
}

async function restore(name: string, newEpoch: string): Promise<void> {
	await stop()
	for (const suffix of ['', '-wal', '-shm']) {
		if (existsSync(file + suffix)) rmSync(file + suffix)
	}
	copyFileSync(join(dir, name), file)
	epoch = newEpoch
	await start()
}

/** Changes what a device puts on the wire; `null` drops the message. */
type Tamper = (message: SyncMessage, send: (message: SyncMessage) => void) => SyncMessage | null

async function device(
	name: string,
	extra: Partial<TestDeviceOptions> & { tamper?: Tamper } = {},
): Promise<TestDevice> {
	const { tamper, ...deviceOptions } = extra
	const created = new TestDevice({
		name,
		schema,
		server: { handleConnection: (transport) => running().handleConnection(transport) },
		tmpDir: dir,
		createTransportPair: () => {
			const pair = createServerTransportPair()
			const client = pair.client as unknown as SyncTransport
			if (tamper) {
				const send = client.send.bind(client)
				client.send = (message) => {
					const changed = tamper(message, send)
					if (changed) send(changed)
				}
			}
			return { client, serverTransport: pair.server as ServerTransport }
		},
		...deviceOptions,
	})
	devices.push(created)
	await created.open()
	return created
}

async function add(on: TestDevice, title: string): Promise<string> {
	const record = await on.collection('sales').insert({ title })
	return String(record.id)
}

async function titles(on: TestDevice): Promise<string[]> {
	return (await on.getState('sales')).map((record) => String(record.title)).sort()
}

async function serverTitles(): Promise<string[]> {
	const rows = await running().store.queryCollection('sales')
	return rows.map((record) => String(record.title)).sort()
}

function historyEvents(on: TestDevice): HistoryEvent[] {
	const events: HistoryEvent[] = []
	on.emitter.on('sync:history-rebase', (event) => {
		events.push(event)
	})
	return events
}

function completed(events: HistoryEvent[]): CompletedEvent | undefined {
	return events.findLast((event): event is CompletedEvent => event.phase === 'completed')
}

describe('a server whose history was replaced', () => {
	test('a device past the restore point receives what was written since, whatever its anchor says', async () => {
		await start()
		const [a, b, reader] = [await device('a'), await device('b'), await device('reader')]
		await add(a, 'kept')
		await a.sync()
		await backup('one')
		await a.sync()
		await add(a, 'lost a')
		await a.sync()
		await b.sync()
		await add(b, 'lost b')
		await b.sync()
		await reader.sync()

		await restore('one', 'epoch-2')
		const newcomer = await device('newcomer')
		await newcomer.sync()
		await add(newcomer, 'new')
		await newcomer.sync()
		// `b` puts its write back at the very position the reader last saw it at.
		await b.sync()
		await reader.sync()

		expect(await titles(reader)).toEqual(['kept', 'lost a', 'lost b', 'new'])
		expect(await serverTitles()).toEqual(['kept', 'lost a', 'lost b', 'new'])
	})

	test('writes of a device that never returns come back from one that had received them', async () => {
		await start()
		const [gone, reader] = [await device('gone'), await device('reader')]
		await add(gone, 'kept')
		await gone.sync()
		await backup('one')
		await gone.sync()
		const lost = await add(gone, 'lost')
		await gone.sync()
		await reader.sync()
		await reader.collection('sales').update(lost, { note: 'by the reader' })
		await reader.sync()

		await restore('one', 'epoch-2')
		const events = historyEvents(reader)
		await reader.sync()

		const newcomer = await device('newcomer')
		await newcomer.sync()
		expect(await titles(newcomer)).toEqual(['kept', 'lost'])
		const record = (await newcomer.getState('sales')).find((row) => row.id === lost)
		expect(record?.note).toBe('by the reader')
		expect(events[0]).toMatchObject({
			phase: 'started',
			epoch: 'epoch-2',
			previousEpoch: 'epoch-1',
		})
		expect(completed(events)).toMatchObject({ resupplied: 2, refused: 0, unrecoveredCount: 0 })

		// The author was not needed, and nothing goes wrong when it returns after all.
		await add(gone, 'later')
		await gone.sync()
		expect(await serverTitles()).toEqual(['kept', 'later', 'lost'])
		expect(await titles(gone)).toEqual(['kept', 'later', 'lost'])
		expect(await gone.getRejectedOperations()).toEqual([])
	})

	test('a device offline throughout keeps its unsent work and sends it', async () => {
		await start()
		const [a, offline] = [await device('a'), await device('offline')]
		await add(offline, 'offline kept')
		await offline.sync()
		await backup('one')
		await add(offline, 'unsent 1')
		await a.sync()
		await add(a, 'lost')
		await a.sync()
		await restore('one', 'epoch-2')
		await add(offline, 'unsent 2')
		await offline.sync()
		await a.sync()
		await offline.sync()
		const all = ['lost', 'offline kept', 'unsent 1', 'unsent 2']
		expect(await titles(offline)).toEqual(all)
		expect(await titles(a)).toEqual(all)
		expect(await serverTitles()).toEqual(all)
	})

	test('unsent work that builds on lost work arrives with it', async () => {
		await start()
		const a = await device('a')
		await add(a, 'kept')
		await a.sync()
		await backup('one')
		await a.sync()
		const lost = await add(a, 'lost')
		await a.sync()
		await stop()
		await a.collection('sales').update(lost, { note: 'unsent' })
		await start()
		await restore('one', 'epoch-2')
		await a.sync()
		const rows = await running().store.queryCollection('sales')
		expect(rows.find((row) => row.id === lost)).toMatchObject({ title: 'lost', note: 'unsent' })
	})

	test('two restores in a row lose nothing, even when the second interrupts the recovery', async () => {
		await start()
		let cutAfterRebase = false
		const [author, a] = [
			await device('author'),
			await device('a', {
				tamper: (message) => {
					// The connection fails as soon as the lost history is being sent back.
					if (!cutAfterRebase || message.type !== 'operation-batch') return message
					cutAfterRebase = false
					void a.getSyncEngine()?.stop()
					return null
				},
			}),
		]
		await add(author, 'kept')
		await author.sync()
		await backup('one')
		await author.sync()
		await add(author, 'lost by the author')
		await author.sync()
		await a.sync()
		await add(a, 'lost by a')
		await a.sync()

		await restore('one', 'epoch-2')
		cutAfterRebase = true
		await a.sync().catch(() => undefined)
		expect(cutAfterRebase).toBe(false)
		expect(a.getSyncEngine()?.getHistoryEpoch()).toMatchObject({
			epoch: 'epoch-2',
			recovering: { ownThrough: { [a.getNodeId()]: 1 } },
		})
		await add(a, 'later')
		await restore('one', 'epoch-3')
		await a.sync()
		const all = ['kept', 'later', 'lost by a', 'lost by the author']
		expect(await serverTitles()).toEqual(all)
		expect(await titles(a)).toEqual(all)

		await restore('one', 'epoch-4')
		await a.sync()
		expect(await serverTitles()).toEqual(all)
		expect(a.getSyncEngine()?.getHistoryEpoch()?.recovering).toBeNull()
	})

	test('two tabs of one database both catch up, whichever notices first', async () => {
		await start()
		const [other, first] = [await device('other'), await device('first', { dbFile: 'shared' })]
		await add(other, 'kept')
		await other.sync()
		await backup('one')
		await other.sync()
		await add(other, 'lost 1')
		await add(other, 'lost 2')
		await other.sync()
		await first.sync()
		const second = await device('second', { dbFile: 'shared' })
		await second.sync()
		await restore('one', 'epoch-2')
		const newcomer = await device('newcomer')
		await add(newcomer, 'new 1')
		await add(newcomer, 'new 2')
		await newcomer.sync()
		await first.sync()
		await first.disconnect()
		await add(newcomer, 'new 3')
		await newcomer.sync()
		await second.sync()
		const all = ['kept', 'lost 1', 'lost 2', 'new 1', 'new 2', 'new 3']
		expect(await titles(second)).toEqual(all)
		expect(await serverTitles()).toEqual(all)
	})

	test('compaction keeps the log while it may be the only copy of lost writes', async () => {
		await start()
		let block = false
		const a = await device('a', {
			tamper: (message) => (block && message.type === 'operation-batch' ? null : message),
		})
		await backup('one')
		await add(a, 'lost')
		await a.sync()
		await restore('one', 'epoch-2')
		block = true
		void a.sync().catch(() => undefined)
		await expect
			.poll(() => a.getSyncEngine()?.getHistoryEpoch())
			.toMatchObject({ epoch: 'epoch-2', recovering: {} })
		const strategy = {
			mode: 'after-ack' as const,
			serverVector: new Map([[a.getNodeId(), 1]]),
		}
		expect((await a.store.compact(strategy)).deletedCount).toBe(0)
		await a.disconnect()
		block = false
		await a.sync()
		expect(await serverTitles()).toEqual(['lost'])
		expect((await a.store.compact(strategy)).deletedCount).toBe(1)
	})

	test('what the server wrote itself is reported, not sent', async () => {
		await start()
		const a = await device('a')
		await add(a, 'kept')
		await a.sync()
		await backup('one')
		const result = await running()
			.getKoraContext()
			.apply({ collection: 'sales', type: 'insert', recordId: 'from-server', data: { title: 's' } })
		expect(result.ok).toBe(true)
		await a.sync()
		await restore('one', 'epoch-2')
		const events = historyEvents(a)
		await a.sync()
		expect(await serverTitles()).toEqual(['kept'])
		expect(completed(events)).toMatchObject({
			resupplied: 0,
			unrecoveredCount: 1,
			unrecovered: [{ collection: 'sales', recordId: 'from-server', reason: 'server-authored' }],
		})
		expect(a.getSyncEngine()?.getHistoryEpoch()?.report?.unrecoveredCount).toBe(1)
	})

	test.each([
		['refuses for now', { action: 'reject', code: 'LATER', message: 'later', retriable: true }],
		['throws on', null],
	] as const)(
		"one returned write the validator %s doesn't hold back the others",
		async (_name, decision) => {
			await start()
			const [first, second, peer] = [
				await device('first'),
				await device('second'),
				await device('peer'),
			]
			for (const each of [first, second, peer]) await each.sync()
			await backup('one')
			await add(first, 'not yet')
			await add(second, 'good 1')
			await add(first, 'good 2')
			await add(peer, 'own')
			for (const each of [first, second, peer]) await each.sync()
			await peer.sync()
			expect(await titles(peer)).toEqual(['good 1', 'good 2', 'not yet', 'own'])

			options = {
				validateOperation: async (op) => {
					if (op.data?.title !== 'not yet') return { action: 'accept' }
					if (decision === null) throw new Error('broken')
					return decision
				},
			}
			await restore('one', 'epoch-2')
			const events = historyEvents(peer)
			await peer.sync()

			await vi.waitFor(async () => {
				expect(await serverTitles()).toEqual(['good 1', 'good 2', 'own'])
			})
			// It is still owed: a later session sends it once the server takes it.
			expect(completed(events)).toBeUndefined()
			options = {}
			await stop()
			await start()
			await peer.sync()
			await vi.waitFor(async () => {
				expect(await serverTitles()).toEqual(['good 1', 'good 2', 'not yet', 'own'])
			})
		},
	)

	test('a lost write the server refuses now is listed, and its author may still send it', async () => {
		await start()
		const [author, reader] = [
			await device('author', { user: 'ama' }),
			await device('reader', { user: 'kofi' }),
		]
		options = {
			auth: true,
			validateOperation: async (op, { auth }) =>
				auth?.userId === 'kofi' && op.data?.title === 'lost'
					? { action: 'reject', code: 'NOT_YOURS', message: 'Only ama may sell this.' }
					: { action: 'accept' },
		}
		await stop()
		await start()
		await backup('one')
		await author.sync()
		await add(author, 'lost')
		await author.sync()
		await reader.sync()
		await restore('one', 'epoch-2')
		const events = historyEvents(reader)
		await reader.sync()
		expect(await serverTitles()).toEqual([])
		expect(completed(events)).toMatchObject({ resupplied: 0, refused: 1 })
		expect(await reader.getRejectedOperations()).toMatchObject([
			{ code: 'NOT_YOURS', collection: 'sales' },
		])
		await author.sync()
		expect(await serverTitles()).toEqual(['lost'])
	})

	test("a validator's `ignore` of a returned write is not held against its author", async () => {
		await start()
		const [author, reader] = [
			await device('author', { user: 'ama' }),
			await device('reader', { user: 'kofi' }),
		]
		const judged: Array<string | undefined> = []
		options = {
			auth: true,
			validateOperation: async (_op, { auth }) => {
				judged.push(auth?.userId)
				return { action: auth?.userId === 'kofi' ? 'ignore' : 'accept' }
			},
		}
		await stop()
		await start()
		await backup('one')
		await add(author, 'lost')
		await author.sync()
		await reader.sync()
		await restore('one', 'epoch-2')
		judged.length = 0
		const events = historyEvents(reader)
		await reader.sync()
		expect(completed(events)).toBeDefined()
		expect(await serverTitles()).toEqual([])
		await author.sync()
		expect(await serverTitles()).toEqual(['lost'])
		// Once for each device: neither is asked to judge the same write twice.
		expect(judged).toEqual(['kofi', 'ama'])
	})

	test("the author's own `ignore` settles a lost write once", async () => {
		await start()
		const author = await device('author')
		await backup('one')
		await add(author, 'handled elsewhere')
		await author.sync()
		let judged = 0
		options = {
			validateOperation: async () => {
				judged += 1
				return { action: 'ignore' }
			},
		}
		await restore('one', 'epoch-2')
		const events = historyEvents(author)
		await author.sync()
		expect(completed(events)).toBeDefined()
		await author.disconnect()
		await author.sync()
		expect(judged).toBe(1)
	})
})

describe('with sign-in', () => {
	beforeEach(() => {
		options = { auth: true }
	})

	test('a device enrolled after the backup can still claim its node once a peer sent its writes back', async () => {
		await start()
		const [late, reader] = [
			await device('late', { user: 'ama' }),
			await device('reader', { user: 'kofi' }),
		]
		await backup('one')
		await add(late, 'lost')
		await late.sync()
		const node = late.getNodeId()
		await reader.sync()
		await restore('one', 'epoch-2')
		await reader.sync()
		expect(await serverTitles()).toEqual(['lost'])
		await add(late, 'later')
		await late.sync()
		expect(late.getNodeId()).toBe(node)
		expect(await serverTitles()).toEqual(['later', 'lost'])
	})

	test('a revoked device stays out, and what it had synced comes back from a peer', async () => {
		const revoked = new Set<string>()
		options = {
			auth: {
				authenticate: async (token) => (token && !revoked.has(token) ? { userId: token } : null),
			},
		}
		await start()
		const [thief, reader] = [
			await device('thief', { user: 'thief' }),
			await device('reader', { user: 'kofi' }),
		]
		await backup('one')
		await add(thief, 'synced before')
		await thief.sync()
		await reader.sync()
		revoked.add('thief')
		await restore('one', 'epoch-2')
		await add(thief, 'after the revocation')
		const refusals: string[] = []
		thief.emitter.on('sync:auth-failed', (event) => {
			refusals.push(event.reason)
		})
		await thief.sync()
		expect(refusals).toHaveLength(1)
		expect(await serverTitles()).toEqual([])
		await reader.sync()
		await thief.sync()
		expect(await serverTitles()).toEqual(['synced before'])
		// Its own work is still on it, for whoever is given the device next.
		expect(await titles(thief)).toEqual(['after the revocation', 'synced before'])
	})
})

describe('what a device may see and send', () => {
	test('a scoped device sends back only what it may write, and names what it may only read', async () => {
		// Kofi reads both shops and writes one.
		options = {
			auth: {
				authenticate: async (token) =>
					token === 'kofi'
						? {
								userId: 'kofi',
								downlinkScopes: { sales: { note: { $in: ['shop 1', 'shop 2'] } } },
								uplinkScopes: { sales: { note: 'shop 1' } },
							}
						: { userId: token, scopes: { sales: { note: token } } },
			},
		}
		await start()
		const [one, two] = [
			await device('one', { user: 'shop 1' }),
			await device('two', { user: 'shop 2' }),
		]
		const kofi = await device('kofi', { user: 'kofi' })
		await backup('one')
		await one.collection('sales').insert({ title: 'in 1', note: 'shop 1' })
		await two.collection('sales').insert({ title: 'in 2', note: 'shop 2' })
		await one.sync()
		await two.sync()
		await kofi.sync()
		expect(await titles(kofi)).toEqual(['in 1', 'in 2'])
		await restore('one', 'epoch-2')
		const events = historyEvents(kofi)
		await kofi.sync()
		expect(await serverTitles()).toEqual(['in 1'])
		expect(completed(events)).toMatchObject({
			resupplied: 1,
			refused: 0,
			unrecovered: [{ nodeId: two.getNodeId(), reason: 'out-of-scope' }],
		})
		await two.sync()
		expect(await serverTitles()).toEqual(['in 1', 'in 2'])
		expect(await titles(one)).toEqual(['in 1'])
	})

	test.each(['its author', 'the device that sends it back'])(
		'a change by %s to a record put off for a moment is not refused for good',
		async (who) => {
			options = {
				auth: {
					authenticate: async () => ({ userId: 'ama', scopes: { sales: { note: 'shop' } } }),
				},
			}
			await start()
			const [gone, other, peer] = [
				await device('gone', { user: 'ama' }),
				await device('other', { user: 'ama' }),
				await device('peer', { user: 'ama' }),
			]
			for (const each of [gone, other, peer]) await each.sync()
			await backup('one')
			const record = await gone.collection('sales').insert({ title: 'v1', note: 'shop' })
			await gone.sync()
			await peer.sync()
			await (who === 'its author' ? gone : peer)
				.collection('sales')
				.update(String(record.id), { title: 'v2' })
			await other.collection('sales').insert({ title: 'another', note: 'shop' })
			for (const each of [gone, other, peer]) await each.sync()
			await peer.sync()
			expect(await titles(peer)).toEqual(['another', 'v2'])

			let failures = 1
			options = {
				...options,
				validateOperation: async (op) => {
					if (op.data?.title === 'v1' && failures-- > 0) throw new Error('not reachable')
					return { action: 'accept' }
				},
			}
			await restore('one', 'epoch-2')
			const events = historyEvents(peer)
			await peer.sync()
			await vi.waitFor(async () => expect(await serverTitles()).toEqual(['another', 'v2']))
			expect(completed(events)).toMatchObject({ resupplied: 3, refused: 0 })
			expect(await titles(peer)).toEqual(['another', 'v2'])
			expect(await peer.getRejectedOperations()).toEqual([])
		},
	)

	test("a device's own write put off does not hold back the lost writes of others", async () => {
		await start()
		const [gone, peer] = [await device('gone'), await device('peer')]
		await gone.sync()
		await peer.sync()
		await backup('one')
		await add(peer, 'own, not yet')
		await peer.sync()
		await gone.sync()
		await add(gone, 'lost')
		await add(peer, 'own, later')
		await gone.sync()
		await peer.sync()
		let accept = false
		options = {
			validateOperation: async (op) =>
				accept || op.data?.title !== 'own, not yet'
					? { action: 'accept' }
					: { action: 'reject', code: 'LATER', message: 'later', retriable: true },
		}
		await restore('one', 'epoch-2')
		await peer.sync()
		await vi.waitFor(async () => expect(await serverTitles()).toContain('lost'))
		expect(await serverTitles()).not.toContain('own, not yet')
		accept = true
		await peer.disconnect()
		await peer.sync()
		await vi.waitFor(async () =>
			expect(await serverTitles()).toEqual(['lost', 'own, later', 'own, not yet']),
		)
		expect(await peer.getRejectedOperations()).toEqual([])
	})

	test('two writes put off and then refused are both refused in the end', async () => {
		await start()
		const [gone, peer] = [await device('gone'), await device('peer')]
		await gone.sync()
		await peer.sync()
		await backup('one')
		for (const title of ['bad 1', 'bad 2', 'good']) await add(gone, title)
		await gone.sync()
		await peer.sync()
		const seen = new Set<string>()
		options = {
			validateOperation: async (op) => {
				const title = String(op.data?.title)
				if (!title.startsWith('bad')) return { action: 'accept' }
				const retriable = !seen.has(title)
				seen.add(title)
				return { action: 'reject', code: 'NO', message: 'no', retriable }
			},
		}
		await restore('one', 'epoch-2')
		const events = historyEvents(peer)
		await peer.sync()
		await vi.waitFor(() => expect(completed(events)).toMatchObject({ resupplied: 1, refused: 2 }))
		expect(await serverTitles()).toEqual(['good'])
	})

	test('with end-to-end encryption each device sends back its own writes', async () => {
		const encryption = {
			config: { enabled: true, key: 'a shared passphrase' },
			salt: new Uint8Array(16).fill(7),
			iterations: 1000,
		}
		await start()
		const [a, b] = [await device('a', { encryption }), await device('b', { encryption })]
		await backup('one')
		await add(a, 'by a')
		await a.sync()
		await b.sync()
		await add(b, 'by b')
		await b.sync()
		await restore('one', 'epoch-2')
		const events = historyEvents(b)
		await b.sync()
		expect(completed(events)).toMatchObject({
			resupplied: 1,
			unrecovered: [{ nodeId: a.getNodeId(), reason: 'encrypted' }],
		})
		await a.sync()
		const newcomer = await device('newcomer', { encryption })
		await newcomer.sync()
		expect(await titles(newcomer)).toEqual(['by a', 'by b'])
	})
})

describe('what the server enforces', () => {
	test('refuses an upload until the device confirmed that it rebased', async () => {
		await start()
		const errors: string[] = []
		let silent = false
		const a = await device('a', {
			tamper: (message) =>
				silent && message.type === 'acknowledgment' && message.historyEpoch !== undefined
					? null
					: message,
		})
		a.emitter.on('sync:disconnected', (event) => {
			errors.push(event.reason)
		})
		await add(a, 'kept')
		await a.sync()
		await backup('one')
		await add(a, 'unsent')
		await restore('one', 'epoch-2')
		silent = true
		await a.sync().catch(() => undefined)
		expect(errors.join()).toContain('Rebase')
		expect(await serverTitles()).toEqual(['kept'])
		silent = false
		await a.sync()
		expect(await serverTitles()).toEqual(['kept', 'unsent'])
	})

	/** A write `peer` makes up under another device's node, with a valid id. */
	async function forgery(nodeId: string, sequenceNumber: number, title: string) {
		const forged = await createOperation(
			{
				nodeId,
				type: 'insert',
				collection: 'sales',
				recordId: `forged-${title}`,
				data: { title, note: '' },
				previousData: null,
				sequenceNumber,
				causalDeps: [],
				schemaVersion: 1,
			},
			new HybridLogicalClock(nodeId),
		)
		return JSON.parse(JSON.stringify(forged)) as Operation
	}

	/** A signed-in device that sends `forged` instead of its own write, offering it first if told. */
	async function attack(
		forged: Operation,
		how: { offer?: boolean; resupply?: boolean; epoch?: string } = {},
	): Promise<string[]> {
		const codes: string[] = []
		const peer: TestDevice = await device(`peer-${devices.length}`, {
			user: 'kofi',
			tamper: (message, send) => {
				if (message.type !== 'operation-batch' || message.operations.length === 0) return message
				if (how.offer) {
					send({
						type: 'history-offer',
						messageId: 'made-up',
						offered: { [forged.nodeId]: [forged.id] },
					})
				}
				return {
					...message,
					...(how.resupply === false ? {} : { resupply: true }),
					operations: [forged as never],
				}
			},
		})
		peer.emitter.on('sync:operation-rejected', (event) => {
			codes.push(event.code)
		})
		await add(peer, 'mine')
		await peer.sync({ timeoutMs: 1000 }).catch(() => undefined)
		await peer.disconnect()
		return codes
	}

	async function victimWith(title: string): Promise<TestDevice> {
		options = { auth: true }
		await start()
		const victim = await device('victim', { user: 'ama' })
		await add(victim, title)
		await victim.sync()
		await victim.disconnect()
		return victim
	}

	/** The victim still sells: two writes, and both reach the server. */
	async function sellsOn(victim: TestDevice): Promise<void> {
		await victim.sync()
		await victim.disconnect()
		await add(victim, 'after 1')
		await victim.sync()
		await add(victim, 'after 2')
		await victim.sync()
		expect(await serverTitles()).toEqual(expect.arrayContaining(['after 1', 'after 2', 'real']))
	}

	test.each([2, 50, Number.MAX_SAFE_INTEGER])(
		"without a restore nobody stores a write under another device's node (sequence %d)",
		async (sequence) => {
			takeBack = false
			const victim = await victimWith('real')
			const forged = await forgery(victim.getNodeId(), sequence, 'forged')
			expect(await attack(forged)).toContain('NODE_ID_MISMATCH')
			expect(await attack(forged, { offer: true })).toContain('NODE_ID_MISMATCH')
			expect(await serverTitles()).toEqual(['real'])
			await sellsOn(victim)
		},
	)

	test('while writes are taken back, one the server was not asked about is refused', async () => {
		const victim = await victimWith('real')
		const forged = await forgery(victim.getNodeId(), 2, 'forged')
		expect(await attack(forged)).toContain('HISTORY_NOT_ACCEPTED')
		expect(await attack(forged, { offer: true, resupply: false })).toContain('NODE_ID_MISMATCH')
		expect(await serverTitles()).toEqual(['real'])
	})

	test("a returned write can't use up its author's sequence numbers", async () => {
		const victim = await victimWith('real')
		for (const sequence of [Number.MAX_SAFE_INTEGER, 1_000_002]) {
			const forged = await forgery(victim.getNodeId(), sequence, 'forged')
			expect(await attack(forged, { offer: true })).toContain('IMPLAUSIBLE_SEQUENCE')
		}
		expect(await serverTitles()).toEqual(['real'])
		await sellsOn(victim)
	})

	test('a device goes on selling even when a made-up write took its next number', async () => {
		const victim = await victimWith('real')
		await add(victim, 'unsent')
		await attack(await forgery(victim.getNodeId(), 2, 'forged'), { offer: true })
		expect(await serverTitles()).toEqual(['forged', 'real'])
		await sellsOn(victim)
		expect(await serverTitles()).toContain('unsent')
		expect(await victim.getRejectedOperations()).toEqual([])
	})

	test('a returned write whose content does not match its id is refused', async () => {
		const victim = await victimWith('real')
		const forged = await forgery(victim.getNodeId(), 2, 'forged')
		expect(
			await attack({ ...forged, data: { title: 'altered', note: '' } }, { offer: true }),
		).toContain('INVALID_OPERATION_ID')
		expect(await serverTitles()).toEqual(['real'])
	})

	test('a server without an epoch ignores the resupply flag', async () => {
		epoch = undefined
		const victim = await victimWith('real')
		const forged = await forgery(victim.getNodeId(), 2, 'forged')
		expect(await attack(forged, { offer: true })).toContain('NODE_ID_MISMATCH')
		expect(await serverTitles()).toEqual(['real'])
	})

	test("unless the operator says so, a device sends back only its own writes and names the others'", async () => {
		takeBack = false
		await start()
		const [gone, reader] = [await device('gone'), await device('reader')]
		await backup('one')
		await add(gone, 'by another device')
		await gone.sync()
		await reader.sync()
		await add(reader, 'own')
		await reader.sync()
		await restore('one', 'epoch-2')
		const events = historyEvents(reader)
		await reader.sync()
		expect(await serverTitles()).toEqual(['own'])
		expect(completed(events)).toMatchObject({
			resupplied: 1,
			refused: 0,
			unrecovered: [{ nodeId: gone.getNodeId(), reason: 'author-only' }],
		})
		expect(await reader.getRejectedOperations()).toEqual([])

		// The operator decides otherwise later: a new epoch asks every device again.
		takeBack = true
		await stop()
		epoch = 'epoch-3'
		await start()
		await reader.sync()
		expect(await serverTitles()).toEqual(['by another device', 'own'])
	})

	test('one device with a huge sequence number does not stop the others from recovering', async () => {
		await start()
		const odd = await device('odd', {
			tamper: (message) =>
				message.type === 'operation-batch' && message.operations.length > 0
					? { ...message, operations: [huge as never] }
					: message,
		})
		const huge = await forgery(odd.getNodeId(), Number.MAX_SAFE_INTEGER, 'odd')
		const other = await device('other')
		await backup('one')
		await add(other, 'lost')
		await other.sync()
		await add(odd, 'x')
		await odd.sync({ timeoutMs: 1000 }).catch(() => undefined)
		await odd.disconnect()
		await other.sync()
		expect(await titles(other)).toEqual(['lost', 'odd'])
		await restore('one', 'epoch-2')
		const events = historyEvents(other)
		await other.sync()
		expect(completed(events)).toMatchObject({ resupplied: 1, refused: 1 })
		expect(await serverTitles()).toEqual(['lost'])
	})
})

describe('older clients and servers', () => {
	const older: Tamper = (message) => {
		if (message.type !== 'handshake') return message
		const { supportsHistoryEpoch: _flag, historyEpoch: _epoch, ...rest } = message
		return rest
	}

	test('an older client syncs with a server that declares an epoch, before and after a restore', async () => {
		await start()
		const [old, current] = [await device('old', { tamper: older }), await device('current')]
		await add(old, 'kept')
		await old.sync()
		await backup('one')
		await old.sync()
		await add(old, 'lost')
		await old.sync()
		await restore('one', 'epoch-2')
		const events = historyEvents(old)
		await old.sync()
		await current.sync()
		expect(await titles(current)).toEqual(['kept', 'lost'])
		expect(events).toEqual([])
	})

	test.each([
		['an older', true],
		['a current', false],
	])(
		'%s author still sends everything after a scoped peer sent some of it back first',
		async (_name, isOlder) => {
			options = {
				auth: {
					authenticate: async (token) =>
						token === 'owner'
							? { userId: 'owner' }
							: { userId: token, scopes: { sales: { note: 'shop 1' } } },
				},
			}
			await start()
			const author = await device('author', {
				user: 'owner',
				...(isOlder ? { tamper: older } : {}),
			})
			const peer = await device('peer', { user: 'peer' })
			await author.collection('sales').insert({ title: 'kept', note: 'shop 2' })
			await author.sync()
			await backup('one')
			await author.collection('sales').insert({ title: 'lost in 2', note: 'shop 2' })
			await author.collection('sales').insert({ title: 'lost in 1', note: 'shop 1' })
			await author.sync()
			await peer.sync()
			await restore('one', 'epoch-2')
			await peer.sync()
			expect(await serverTitles()).toEqual(['kept', 'lost in 1'])
			// What the server remembers about the author survives its restart.
			await stop()
			await start()
			await author.sync()
			expect(await serverTitles()).toEqual(['kept', 'lost in 1', 'lost in 2'])
			expect(await running().store.getAuthorThrough?.(author.getNodeId())).toBeNull()
			const behind: string[] = []
			author.emitter.on('sync:local-node', (event) => {
				behind.push(event.action)
			})
			await author.disconnect()
			await add(author, 'later')
			await author.sync()
			expect(behind).toEqual([])
			expect(await serverTitles()).toEqual(['kept', 'later', 'lost in 1', 'lost in 2'])
			expect(await author.getRejectedOperations()).toEqual([])
		},
	)

	test('a server without an epoch leaves the client as it was, and what it last followed stands', async () => {
		await start()
		const a = await device('a')
		await add(a, 'one')
		await a.sync()
		epoch = undefined
		await stop()
		await start()
		const events = historyEvents(a)
		await add(a, 'two')
		await a.sync()
		expect(await serverTitles()).toEqual(['one', 'two'])
		expect(a.getSyncEngine()?.getHistoryEpoch()?.epoch).toBe('epoch-1')
		epoch = 'epoch-1'
		await stop()
		await start()
		await a.sync()
		expect(events).toEqual([])
	})

	test('a new device adopts the epoch without rebasing, also after a restart', async () => {
		await start()
		const a = await device('a')
		const events = historyEvents(a)
		await add(a, 'one')
		await a.sync()
		await a.disconnect()
		await a.sync()
		expect(events).toEqual([])
		expect(a.getSyncEngine()?.getHistoryEpoch()).toEqual({
			epoch: 'epoch-1',
			recovering: null,
			report: null,
		})
	})
})

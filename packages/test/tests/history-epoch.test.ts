import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type KoraEvent, type Operation, defineSchema, t } from '@korajs/core'
import { createSqliteServerStore } from '@korajs/server'
import type { ServerStore, ServerTransport } from '@korajs/server'
import { createServerTransportPair } from '@korajs/server/internal'
import type { SyncMessage, SyncTransport } from '@korajs/sync'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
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
let server: TestServer<ServerStore> | null
const devices: TestDevice[] = []

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'kora-epoch-'))
	file = join(dir, 'server.db')
	epoch = 'epoch-1'
	options = {}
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
type Tamper = (message: SyncMessage) => SyncMessage | null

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
					const changed = tamper(message)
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

	test("a validator's `ignore` settles a lost write once", async () => {
		await start()
		const [gone, reader] = [await device('gone'), await device('reader')]
		await backup('one')
		await add(gone, 'handled elsewhere')
		await gone.sync()
		await reader.sync()
		let judged = 0
		options = {
			validateOperation: async () => {
				judged += 1
				return { action: 'ignore' }
			},
		}
		await restore('one', 'epoch-2')
		const events = historyEvents(reader)
		await reader.sync()
		expect(completed(events)).toBeDefined()
		await gone.sync()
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

	/** `peer` tries to store a write under another device's node, as `flags` says. */
	async function forge(flags: { resupply?: true }): Promise<string[]> {
		const victim = await device('victim')
		await add(victim, 'real')
		const [stolen] = await victim.store.getOperationRange(victim.getNodeId(), 1, 1)
		if (!stolen) throw new Error('The victim wrote nothing')
		const codes: string[] = []
		const peer = await device('peer', {
			tamper: (message) =>
				message.type === 'operation-batch' && message.operations.length > 0
					? {
							...message,
							...flags,
							operations: message.operations.map((op) => ({
								...op,
								...(JSON.parse(JSON.stringify(stolen)) as Operation),
								...(flags.resupply && altered ? { data: { title: 'forged' } } : {}),
							})),
						}
					: message,
		})
		peer.emitter.on('sync:operation-rejected', (event) => {
			codes.push(event.code)
		})
		await add(peer, 'mine')
		await peer.sync({ timeoutMs: 1000 }).catch(() => undefined)
		return codes
	}
	let altered = false

	test("another device's write is refused unless it is resupplied", async () => {
		await start()
		expect(await forge({})).toContain('NODE_ID_MISMATCH')
		expect(await serverTitles()).toEqual([])
	})

	test('a resupplied write whose content does not match its id is refused', async () => {
		altered = true
		await start()
		expect(await forge({ resupply: true })).toContain('INVALID_OPERATION_ID')
		altered = false
		expect(await serverTitles()).toEqual([])
	})

	test('a server without an epoch ignores the resupply flag', async () => {
		epoch = undefined
		await start()
		expect(await forge({ resupply: true })).toContain('NODE_ID_MISMATCH')
		expect(await serverTitles()).toEqual([])
	})

	test("acceptResuppliedHistory: false takes back only a device's own writes", async () => {
		options = { acceptResuppliedHistory: false }
		await start()
		const [gone, reader] = [await device('gone'), await device('reader')]
		await backup('one')
		await add(gone, 'lost with its device')
		await gone.sync()
		await reader.sync()
		await add(reader, 'own')
		await reader.sync()
		await restore('one', 'epoch-2')
		const events = historyEvents(reader)
		await reader.sync()
		expect(await serverTitles()).toEqual(['own'])
		expect(completed(events)).toMatchObject({ resupplied: 1, refused: 1 })
		expect(await reader.getRejectedOperations()).toMatchObject([{ code: 'NODE_ID_MISMATCH' }])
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

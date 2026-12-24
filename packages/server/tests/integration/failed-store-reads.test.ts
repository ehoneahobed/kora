/**
 * A store read that fails is not an answer. While the server judges an upload, "the
 * database did not answer" must never be read as "the record is not there" (which refuses
 * the write for good, so the device undoes it); while it streams to a device, never as
 * "not in this device's scope" (which moves the device past an operation it lacks).
 */
import { KoraError, defineSchema, t } from '@korajs/core'
import { createS3BlobBackend } from '@korajs/store/blob-object'
import type { SyncMessage } from '@korajs/sync'
import { describe, expect, test, vi } from 'vitest'
import { TokenAuthProvider } from '../../src/auth/token-auth'
import { createRouteContext } from '../../src/server/route-context'
import type { MemoryServerStore } from '../../src/store/memory-server-store'
import {
	type TestClient,
	batch,
	createHarness,
	deliveredOpIds,
	makeOp,
	sendAndAwaitAck,
} from '../repro/rt-fixture'

const schema = defineSchema({
	version: 1,
	collections: {
		projects: { fields: { name: t.string(), userId: t.string() } },
		comments: {
			fields: { body: t.string(), userId: t.string(), projectId: t.string().optional() },
		},
	},
	relations: {
		commentProject: {
			from: 'comments',
			to: 'projects',
			type: 'many-to-one',
			field: 'projectId',
			onDelete: 'cascade',
		},
	},
})

const scopes = { projects: { userId: 'ann' }, comments: { userId: 'ann' } }
const auth = new TokenAuthProvider({ validate: async () => ({ userId: 'ann', scopes }) })

const project = () =>
	makeOp('ann-1', 1, {
		collection: 'projects',
		recordId: 'p1',
		data: { name: 'Site', userId: 'ann' },
	})
const comment = (projectId = 'p1') =>
	makeOp('ann-1', 2, {
		collection: 'comments',
		recordId: 'c1',
		data: { body: 'hello', userId: 'ann', projectId },
	})

const rejections = (client: TestClient) =>
	client.messages.flatMap((m) => (m.type === 'operation-rejected' ? [m] : []))
const errors = (client: TestClient) =>
	client.messages.flatMap((m) => (m.type === 'error' ? [m] : []))

/** The next call of `method` whose arguments `matches` accepts fails; every other call works. */
function failOnce(
	store: MemoryServerStore,
	method: 'queryCollection' | 'findStoredOperations' | 'findOperationResolutions',
	matches: (...args: unknown[]) => boolean = () => true,
): { failed: () => boolean } {
	const original = (store[method] as (...args: unknown[]) => Promise<unknown>).bind(store)
	let failed = false
	vi.spyOn(store, method as 'queryCollection').mockImplementation((async (...args: unknown[]) => {
		if (!failed && matches(...args)) {
			failed = true
			throw new Error('Connection terminated unexpectedly')
		}
		return original(...args)
	}) as never)
	return { failed: () => failed }
}

async function expectSentAgain(client: TestClient, failed: () => boolean): Promise<void> {
	await vi.waitFor(() => expect(failed()).toBe(true))
	await vi.waitFor(() => expect(client.client.isConnected()).toBe(false))
	expect(rejections(client)).toEqual([])
	expect(errors(client).map((e) => [e.code, e.retriable])).toEqual([['SYNC_ERROR', true]])
	expect(client.messages.some((m) => m.type === 'acknowledgment')).toBe(false)
}

describe('an upload judged while the store fails', () => {
	test('a reference that cannot be read ends the session, and the write lands when sent again', async () => {
		const { store, login } = await createHarness(schema, auth)
		const parent = project()
		await sendAndAwaitAck(await login('t', 'ann-1'), [parent])
		const child = comment()
		const client = await login('t', 'ann-1')
		const { failed } = failOnce(store, 'queryCollection', (name) => name === 'projects')
		client.send(batch([child]))
		await expectSentAgain(client, failed)

		const again = await login('t', 'ann-1')
		await sendAndAwaitAck(again, [child])
		expect(rejections(again)).toEqual([])
		expect(await store.findRecord('comments', 'c1')).toMatchObject({ body: 'hello' })
	})

	test('a stored record that cannot be read is not taken as absent', async () => {
		const { store, login } = await createHarness(schema, auth)
		await sendAndAwaitAck(await login('t', 'ann-1'), [project()])
		const rename = makeOp('ann-1', 2, {
			type: 'update',
			collection: 'projects',
			recordId: 'p1',
			data: { name: 'New site' },
			previousData: { name: 'Site' },
		})
		const client = await login('t', 'ann-1')
		const { failed } = failOnce(store, 'queryCollection', (name) => name === 'projects')
		client.send(batch([rename]))
		await expectSentAgain(client, failed)

		await sendAndAwaitAck(await login('t', 'ann-1'), [rename])
		expect(await store.findRecord('projects', 'p1')).toMatchObject({ name: 'New site' })
	})

	test('an operation the server holds is not refused because the lookup failed', async () => {
		const { store, login } = await createHarness(schema, auth)
		const parent = project()
		await sendAndAwaitAck(await login('t', 'ann-1'), [parent])
		// Another device echoes back what the server delivered to it.
		const client = await login('t', 'ann-2')
		const { failed } = failOnce(store, 'findStoredOperations')
		client.send(batch([parent]))
		await expectSentAgain(client, failed)

		const again = await login('t', 'ann-2')
		await sendAndAwaitAck(again, [parent])
		expect(rejections(again)).toEqual([])
	})

	test('an earlier decision that cannot be read is not decided again', async () => {
		const { store, login } = await createHarness(schema, auth)
		const client = await login('t', 'ann-1')
		const { failed } = failOnce(store, 'findOperationResolutions')
		client.send(batch([project()]))
		await expectSentAgain(client, failed)
	})

	test('a reference that no store can hold is still refused for good, without ending the session', async () => {
		const { store, login } = await createHarness(schema, auth)
		const query = store.queryCollection.bind(store)
		vi.spyOn(store, 'queryCollection').mockImplementation(async (name, options) => {
			if (String(options?.where?.id).includes('\u0000')) throw new Error('invalid byte sequence')
			return query(name, options)
		})
		const client = await login('t', 'ann-1')
		await sendAndAwaitAck(client, [project(), comment('p\u0000')])
		expect(rejections(client).map((r) => [r.code, r.retriable])).toEqual([
			['SCOPE_VIOLATION', false],
		])
		expect(errors(client)).toEqual([])
	})

	test('a scoped route write fails instead of being answered as out of scope', async () => {
		const { store, server, login } = await createHarness(schema, auth)
		await sendAndAwaitAck(await login('t', 'ann-1'), [project()])
		const kora = createRouteContext(server, store)
		const write = () =>
			kora.apply(
				{
					collection: 'comments',
					type: 'insert',
					recordId: 'c9',
					data: { body: 'hi', userId: 'ann', projectId: 'p1' },
				},
				{ scope: scopes },
			)
		failOnce(store, 'queryCollection', (name) => name === 'projects')
		await expect(write()).rejects.toThrow('Connection terminated')
		expect(await write()).toMatchObject({ ok: true })
	})
})

test("an error of Kora's own from the server's insides is not passed on to the device", async () => {
	const { store, login } = await createHarness(schema, auth)
	const client = await login('t', 'ann-1')
	vi.spyOn(store, 'queryCollection').mockRejectedValue(
		new KoraError('Could not reach db.internal.test:5432/app', 'SERVER_STORE_UNAVAILABLE'),
	)
	client.send(batch([comment()]))
	await vi.waitFor(() => expect(errors(client).map((e) => e.retriable)).toEqual([true]))
	expect(JSON.stringify(errors(client))).not.toContain('db.internal.test')
})

describe('a delivery decided while the store fails', () => {
	test('a caught-up device gets the end of its download although nothing new comes', async () => {
		const levels: string[] = []
		// No delivery poll: nothing but the failed push itself can bring the next one.
		const { store, server, login } = await createHarness(schema, null, {
			deliveryPollIntervalMs: 0,
			logger: {
				log: (entry) => {
					if (entry.event === 'session.delivery_push_failed') levels.push(entry.level)
				},
			},
		})
		await sendAndAwaitAck(await login('t', 'ann-1'), [project()])
		const watermark = (await store.getMaxDeliverySequence?.()) ?? 0
		expect(watermark).toBeGreaterThan(0)
		let failed = 0
		for (const method of ['getOperationsAfterDelivery', 'getOperationsAfterDeliveryIn'] as const) {
			const read = (store[method] as (...args: unknown[]) => Promise<unknown>).bind(store)
			vi.spyOn(store, method as 'getOperationsAfterDelivery').mockImplementation((async (
				...args: unknown[]
			) => {
				// More than once, so a retry that fails is retried too.
				if (failed < 4 && new Error().stack?.includes('streamDelivery')) {
					failed += 1
					throw new Error('Connection terminated unexpectedly')
				}
				return read(...args)
			}) as never)
		}
		const reader = await login('t', 'ann-2', {
			lastDeliverySequence: watermark,
		} as Partial<SyncMessage>)
		await vi.waitFor(
			() => expect(lastWatermark(reader.messages)).toEqual([{ max: watermark, final: true }]),
			{ timeout: 15_000 },
		)
		expect(failed).toBe(4)
		// One that goes on failing is no passing hiccup.
		expect(levels).toEqual(['warn', 'warn', 'warn', 'error'])
		await server.stop()
	}, 20_000)

	test('a relay that cannot be judged sends a client without a delivery stream to reconnect', async () => {
		const { store, login } = await createHarness(schema, auth)
		const writer = await login('t', 'ann-1')
		const legacy = await login('t', 'ann-2')
		vi.spyOn(store, 'getOperationScopeSnapshots').mockRejectedValueOnce(
			new Error('Connection terminated unexpectedly'),
		)
		await sendAndAwaitAck(writer, [project()])
		await vi.waitFor(() => expect(legacy.client.isConnected()).toBe(false))
		expect(errors(legacy).map((e) => [e.code, e.retriable])).toEqual([['SYNC_ERROR', true]])
		const again = await login('t', 'ann-2')
		await vi.waitFor(() => expect(deliveredOpIds(again.messages)).toHaveLength(1))
	})

	const lastWatermark = (messages: SyncMessage[]) =>
		messages.flatMap((m) =>
			m.type === 'operation-batch' && m.maxDeliverySequence !== undefined
				? [{ max: m.maxDeliverySequence, final: m.isFinal }]
				: [],
		)

	test('the device is not moved past an operation whose record could not be read', async () => {
		const { store, server, login } = await createHarness(schema, auth, {
			deliveryPollIntervalMs: 20,
		})
		const writer = await login('t', 'ann-1')
		await sendAndAwaitAck(writer, [project()])
		// Judged per operation: no batched read and no snapshot to decide on.
		Object.assign(store, { findRecordsByIds: undefined, getOperationsAfterDeliveryIn: undefined })
		const read = store.getOperationsAfterDelivery.bind(store)
		vi.spyOn(store, 'getOperationsAfterDelivery').mockImplementation(async (...args) =>
			(await read(...args)).map((delivered) => ({ ...delivered, scopeSnapshot: null })),
		)
		// The handshake's own visibility probe reads nothing, so the stream meets the failure.
		Object.assign(store, { getNodeIdsAfterDelivery: async () => [] })
		const rename = makeOp('ann-1', 2, {
			type: 'update',
			collection: 'projects',
			recordId: 'p1',
			data: { name: 'New site' },
			previousData: { name: 'Site' },
		})
		await sendAndAwaitAck(writer, [rename])
		const { failed } = failOnce(store, 'queryCollection', (name) => name === 'projects')
		const reader = await login('t', 'ann-2', { lastDeliverySequence: 0 } as Partial<SyncMessage>)
		await vi.waitFor(() => expect(failed()).toBe(true))
		await vi.waitFor(() => expect(lastWatermark(reader.messages).at(-1)?.final).toBe(true))
		await server.whenIdle()
		expect(deliveredOpIds(reader.messages)).toContain(rename.id)
		await server.stop()
	})
})

describe('a file whose manifest cannot be read', () => {
	const files = defineSchema({
		version: 1,
		collections: { files: { fields: { owner: t.string(), doc: t.blob().optional() } } },
	})
	const perUser = new TokenAuthProvider({
		validate: async (token) => ({ userId: token, scopes: { files: { owner: token } } }),
	})
	const manifestHash = 'b'.repeat(64)
	const file = (node: string, seq: number, id: string, owner: string, manifest?: string) =>
		makeOp(node, seq, {
			collection: 'files',
			recordId: id,
			data: {
				owner,
				...(manifest
					? {
							doc: {
								hash: 'a'.repeat(64),
								size: 3,
								mimeType: 'a/b',
								filename: 'f',
								manifestHash: manifest,
							},
						}
					: {}),
			},
		})
	const serverWithFileOf = async (owner: string) => {
		const unreadable: unknown[] = []
		const harness = await createHarness(files, perUser, {
			resolveBlobChunk: async () => {
				throw new Error('403')
			},
			logger: {
				log: (entry) => {
					if (entry.event === 'blob.manifest_unreadable') unreadable.push(entry.details)
				},
			},
		})
		await harness.store.applyRemoteOperation(file('other', 1, 'f1', owner, manifestHash))
		const client = await harness.login('ann', 'ann-1')
		client.send(
			batch([file('ann-1', 1, 'f2', 'ann', 'c'.repeat(64)), file('ann-1', 2, 'f3', 'ann')]),
		)
		return { ...harness, client, unreadable }
	}

	test('the device is not told where the files are kept; the log is', async () => {
		const backend = createS3BlobBackend({
			bucket: 'private-bucket',
			endpoint: 'https://files.internal.test:9000',
			accessKeyId: 'a',
			secretAccessKey: 'b',
			fetch: async () => new Response('', { status: 403 }),
			sleep: async () => undefined,
		})
		const logged: string[] = []
		const { store, login } = await createHarness(files, perUser, {
			resolveBlobChunk: (hash) => backend.get(`${hash.slice(0, 2)}/${hash}`),
			logger: { log: (entry) => logged.push(JSON.stringify(entry)) },
		})
		await store.applyRemoteOperation(file('other', 1, 'f1', 'ann', manifestHash))
		const client = await login('ann', 'ann-1')
		const before = client.messages.length
		client.send(batch([file('ann-1', 1, 'f2', 'ann', 'c'.repeat(64))]))
		await vi.waitFor(() =>
			expect(errors(client).map((e) => [e.code, e.retriable])).toEqual([['SYNC_ERROR', true]]),
		)
		const told = JSON.stringify(client.messages.slice(before))
		for (const secret of ['files.internal.test', 'private-bucket', manifestHash]) {
			expect(told).not.toContain(secret)
			expect(logged.join()).toContain(secret)
		}
	})

	test("of another user's does not hold up a device's uploads", async () => {
		const { store, client, unreadable } = await serverWithFileOf('bob')
		await vi.waitFor(async () => expect(await store.findRecord('files', 'f3')).not.toBeNull())
		expect(rejections(client)).toHaveLength(1)
		expect(errors(client)).toEqual([])
		expect(unreadable).toEqual([])
	})

	test("of the device's own user has it send again, and the log names the manifest", async () => {
		const { client, unreadable } = await serverWithFileOf('ann')
		await vi.waitFor(() => expect(errors(client).map((e) => e.retriable)).toEqual([true]))
		expect(rejections(client)).toEqual([])
		expect(unreadable).toEqual([{ manifestHash }])
	})
})

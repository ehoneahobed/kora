/**
 * Full downloads under access rules go out in pages: a new device, a device whose rules key is
 * out of date and one that joined a large group all get what they may read in messages of a
 * bounded size, one at a time, and can be cut off anywhere without starting over.
 *
 * Runs on the memory store, or on Postgres with KORA_REPRO_STORE=postgres.
 */
import { anyone, defineSchema, member, memberOfKey, or, owner, t, where } from '@korajs/core'
import { recordMatchesCollectionScope } from '@korajs/core/internal'
import type { SyncMessage } from '@korajs/sync'
import { scopeViewKey } from '@korajs/sync/internal'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { decodeRescopeProgress } from '../../src/session/rescope-token'
import type { MemoryServerStore } from '../../src/store/memory-server-store'
import { createSqliteServerStore } from '../../src/store/sqlite-server-store'
import {
	type Harness,
	type TestClient,
	createHarness,
	makeOp,
	sendAndAwaitAck,
} from '../repro/rt-fixture'
import { FRESH, auth, controlClock, pollDelivery, schema } from './access-review/shared'

const PAGE = 10_000
const COMMENTS = 60
const PROVISIONAL = 'kora:partial:'

/** The view bob's sessions stream under: access collections look unrestricted to a client. */
const VIEW = scopeViewKey({ comments: {}, documents: {}, members: {} })

type DownloadBatch = Extract<SyncMessage, { type: 'operation-batch' }>

const batchesOf = (messages: SyncMessage[]): DownloadBatch[] =>
	messages.filter((m): m is DownloadBatch => m.type === 'operation-batch')

const bytesOf = (message: DownloadBatch): number =>
	message.operations.reduce((sum, op) => sum + Buffer.byteLength(JSON.stringify(op)), 0)

/** What a device keeps between sessions, and how it answers. */
interface Device {
	readonly name: string
	watermark: number
	rulesKey: string | undefined
	/** Everything it was sent and stored, over all its sessions. */
	readonly stored: SyncMessage[]
}

const newDevice = (name = 'bob-node'): Device => ({
	name,
	watermark: 0,
	rulesKey: undefined,
	stored: [],
})

/**
 * Connect `device` as bob: it stores batches as the released client does (whole, when they start
 * at its watermark), keeps the rules key and acknowledges. `stopAfter`: go silent after storing
 * that many batches, the last one unacknowledged. `stopAt`: go silent at that watermark.
 * `answerAfter`: what the acknowledgment of a batch waits for.
 */
function connect(
	harness: Harness,
	device: Device,
	options: {
		stopAfter?: number
		stopAt?: number
		answerAfter?: (batch: DownloadBatch) => Promise<void> | undefined
		handshake?: Partial<SyncMessage>
	} = {},
): TestClient {
	const c = harness.connect()
	let stored = 0
	c.client.onMessage((m) => {
		c.messages.push(m)
		if (m.type !== 'operation-batch' || m.maxDeliverySequence === undefined) return
		if (options.stopAfter !== undefined && stored >= options.stopAfter) return
		if (options.stopAt !== undefined && device.watermark >= options.stopAt) return
		const base = m.baseDeliverySequence ?? 0
		if (base > device.watermark) return
		const below = base < device.watermark && m.maxDeliverySequence <= device.watermark
		if (!below) {
			device.stored.push(m)
			device.watermark = Math.max(device.watermark, m.maxDeliverySequence)
			if (m.accessRulesKey) device.rulesKey = m.accessRulesKey
			stored += 1
			if (stored === options.stopAfter) return
		}
		void Promise.resolve(options.answerAfter?.(m)).then(() =>
			c.send({
				type: 'acknowledgment',
				messageId: `ack-${Math.random()}`,
				acknowledgedMessageId: m.messageId,
				lastSequenceNumber: 0,
				deliverySequence: device.watermark,
			} as SyncMessage),
		)
	})
	c.send({
		type: 'handshake',
		protocolVersion: 2,
		messageId: `hs-${Math.random()}`,
		nodeId: device.name,
		versionVector: {},
		schemaVersion: 1,
		authToken: 'bob',
		...FRESH,
		orderedRetractions: true,
		lastDeliverySequence: device.watermark,
		acceptedScopeKey: VIEW,
		acceptedScopeWatermark: device.watermark,
		...(device.rulesKey ? { accessRulesKey: device.rulesKey } : {}),
		...options.handshake,
	} as SyncMessage)
	return c
}

const finished = (c: TestClient): Promise<void> =>
	vi.waitFor(() => expect(batchesOf(c.messages).some((m) => m.isFinal)).toBe(true), {
		timeout: 10_000,
	})

/** The server learns that bob's device has a fast line: the first batches to it are small. */
const lineKnown = (): Promise<void> => finished(connect(harness, newDevice()))

/** The records a device holds after everything it stored; its own membership rows aside. */
function holds(device: Device): string[] {
	const held = new Map<string, Record<string, unknown>>()
	for (const m of batchesOf(device.stored)) {
		for (const [collection, scope] of Object.entries(m.accessNarrowing ?? {})) {
			for (const [key, values] of held) {
				if (!key.startsWith(`${collection}/`)) continue
				if (scope === null || !recordMatchesCollectionScope(values, scope)) held.delete(key)
			}
		}
		for (const [index, op] of m.operations.entries()) {
			for (const r of m.retractions ?? []) {
				if (r.afterOperations === index) held.delete(`${r.collection}/${r.recordId}`)
			}
			const key = `${op.collection}/${op.recordId}`
			// A place for a record another one names: a device keeps it hidden.
			if (op.id.startsWith('scope-entry-parent-')) continue
			if (op.type === 'delete') held.delete(key)
			else held.set(key, { ...held.get(key), ...op.data, id: op.recordId })
		}
		for (const r of m.retractions ?? []) {
			if ((r.afterOperations ?? 0) >= m.operations.length) {
				held.delete(`${r.collection}/${r.recordId}`)
			}
		}
	}
	return [...held.keys()].filter((key) => !key.startsWith('members/')).sort()
}

const commentKeys = (document: string, count = COMMENTS): string[] =>
	Array.from({ length: count }, (_, i) => `comments/${document}-c${String(i).padStart(3, '0')}`)

let sequence = 0
let harness: Harness

/** Upload as ann, on a connection of its own: she is not the device under test. */
async function write(ops: Parameters<typeof makeOp>[2][]): Promise<void> {
	for (let i = 0; i < ops.length; i += 50) {
		// Not `harness.login`: it waits for the whole server, and a download under test may be
		// waiting for its device.
		const ann = harness.connect()
		ann.send({
			type: 'handshake',
			protocolVersion: 2,
			messageId: `hs-${sequence}`,
			nodeId: 'ann-node',
			versionVector: {},
			schemaVersion: 1,
			authToken: 'ann',
			...FRESH,
			lastDeliverySequence: await harness.store.getMaxDeliverySequence(),
		} as SyncMessage)
		await vi.waitFor(() =>
			expect(ann.messages.some((m) => m.type === 'handshake-response')).toBe(true),
		)
		await sendAndAwaitAck(
			ann,
			ops.slice(i, i + 50).map((op) => makeOp('ann-node', ++sequence, op)),
		)
		ann.client.disconnect()
	}
}

/** Ann's document with `count` comments of about 300 bytes. */
async function makeDocument(id: string, count = COMMENTS): Promise<void> {
	await write([{ collection: 'documents', recordId: id, data: { title: id, ownerId: 'ann' } }])
	await write(
		Array.from({ length: count }, (_, i) => ({
			collection: 'comments',
			recordId: `${id}-c${String(i).padStart(3, '0')}`,
			data: { documentId: id, body: 'x'.repeat(300), authorId: 'ann' },
		})),
	)
}

/** Only the server may move a record between groups. */
const moveComment = (recordId: string, documentId: string): Promise<unknown> =>
	harness.server
		.getKoraContext()
		.apply({ type: 'update', collection: 'comments', recordId, data: { documentId } })

const grant = (id: string): Promise<unknown> =>
	harness.server.access.grant({ userId: 'bob', group: ['documents', id], role: 'view' })
const revoke = (id: string): Promise<unknown> =>
	harness.server.access.revoke({ userId: 'bob', group: ['documents', id] })

async function setup(options: Parameters<typeof createHarness>[2] = {}): Promise<void> {
	sequence = 0
	harness = await createHarness(schema, auth, { deliveryBatchBytes: PAGE, ...options })
	await makeDocument('d1')
}

afterEach(async () => {
	await harness.server.stop()
	vi.restoreAllMocks()
})

describe('a full download', () => {
	test('goes out in pages no larger than the limit, and ends with what the device may read', async () => {
		await setup()
		await grant('d1')
		const bob = newDevice()
		const c = connect(harness, bob)
		await finished(c)
		const batches = batchesOf(c.messages)
		expect(batches.length).toBeGreaterThan(5)
		for (const m of batches) expect(bytesOf(m)).toBeLessThanOrEqual(PAGE)
		expect(holds(bob)).toEqual([...commentKeys('d1'), 'documents/d1'].sort())
		expect(bob.rulesKey).toMatch(/^[0-9a-f]{32}$/)
	})

	test('says that it is not complete with every page but the last batch', async () => {
		await setup()
		await grant('d1')
		const c = connect(harness, newDevice())
		await finished(c)
		const batches = batchesOf(c.messages)
		const real = batches.findIndex((m) => m.accessRulesKey?.startsWith(PROVISIONAL) !== true)
		// The real key comes with the batch that takes the device past the pages, not before.
		expect(real).toBeGreaterThan(5)
		for (const m of batches.slice(0, real)) {
			expect(m.isFinal).toBe(false)
		}
	})

	test('sends the next page only after the one before was acknowledged', async () => {
		await setup()
		await grant('d1')
		const c = connect(harness, newDevice(), { stopAfter: 3 })
		await vi.waitFor(() => expect(batchesOf(c.messages)).toHaveLength(3))
		await new Promise((resolve) => setTimeout(resolve, 300))
		expect(batchesOf(c.messages)).toHaveLength(3)
	})

	test('sends a record larger than the limit alone', async () => {
		await setup()
		await write([
			{
				collection: 'comments',
				recordId: 'd1-big',
				data: { documentId: 'd1', body: 'y'.repeat(PAGE * 3), authorId: 'ann' },
			},
		])
		await grant('d1')
		const bob = newDevice()
		const c = connect(harness, bob)
		await finished(c)
		const large = batchesOf(c.messages).filter((m) => bytesOf(m) > PAGE)
		expect(large.length).toBeGreaterThan(0)
		for (const m of large) expect(m.operations).toHaveLength(1)
		expect(holds(bob)).toContain('comments/d1-big')
	})

	test('reads the store in bulk, not once per record', async () => {
		await setup()
		await grant('d1')
		const store = harness.store
		const perRecord = [
			vi.spyOn(store, 'getRecordFieldVersions'),
			vi.spyOn(store, 'getRecordFoldState'),
		]
		await finished(connect(harness, newDevice()))
		for (const spy of perRecord) expect(spy).not.toHaveBeenCalled()
	})

	test('waits for one batch when everything fits: small devices see no difference', async () => {
		await setup({ deliveryBatchBytes: 1024 * 1024 })
		await grant('d1')
		await lineKnown()
		const bob = newDevice()
		const c = connect(harness, bob, { stopAfter: 0 })
		await finished(c)
		expect(holds(bob)).toEqual([])
		expect(batchesOf(c.messages)[0]?.operations.length).toBeGreaterThan(COMMENTS)
	})
})

describe('a download that is cut off', () => {
	test('goes on from the page the device stored last, at any page', async () => {
		await setup()
		await grant('d1')
		const whole = newDevice('whole')
		const all = connect(harness, whole)
		await finished(all)
		const pages = batchesOf(all.messages).filter((m) => m.maxDeliverySequence === 0).length
		for (let cutAt = 1; cutAt <= pages; cutAt++) {
			const bob = newDevice(`cut-${cutAt}`)
			const first = connect(harness, bob, { stopAfter: cutAt })
			await vi.waitFor(() => expect(bob.stored).toHaveLength(cutAt))
			first.client.disconnect()
			const second = connect(harness, bob)
			await finished(second)
			const again = batchesOf(second.messages).filter((m) => m.maxDeliverySequence === 0)
			expect(again).toHaveLength(pages - cutAt)
			expect(holds(bob)).toEqual(holds(whole))
			expect(bob.rulesKey).toBe(whole.rulesKey)
		}
	})

	test('makes progress when every connection dies after one page', async () => {
		await setup()
		await grant('d1')
		const bob = newDevice()
		let sessions = 0
		while (bob.rulesKey === undefined || bob.rulesKey.startsWith(PROVISIONAL)) {
			sessions += 1
			expect(sessions).toBeLessThan(200)
			const before = bob.stored.length
			const c = connect(harness, bob, { stopAfter: 1 })
			await vi.waitFor(() => expect(bob.stored.length).toBeGreaterThan(before))
			c.client.disconnect()
		}
		expect(holds(bob)).toEqual([...commentKeys('d1'), 'documents/d1'].sort())
	})

	test('goes on with changes made while the device was away', async () => {
		await setup()
		await grant('d1')
		const bob = newDevice()
		const first = connect(harness, bob, { stopAfter: 4 })
		await vi.waitFor(() => expect(bob.stored).toHaveLength(4))
		first.client.disconnect()
		await makeDocument('d2', 1)
		await write([
			{ type: 'delete', collection: 'comments', recordId: 'd1-c000', data: null },
			{ type: 'delete', collection: 'comments', recordId: 'd1-c059', data: null },
			{
				collection: 'comments',
				recordId: 'd1-a-new',
				data: { documentId: 'd1', body: 'new', authorId: 'ann' },
			},
		])
		await finished(connect(harness, bob))
		expect(holds(bob)).toEqual(
			[...commentKeys('d1').slice(1, -1), 'comments/d1-a-new', 'documents/d1'].sort(),
		)
	})

	test('drops what was taken away meanwhile, and starts over for the rest', async () => {
		await setup()
		await makeDocument('d2', 30)
		await grant('d1')
		await grant('d2')
		const bob = newDevice()
		const first = connect(harness, bob, { stopAfter: 5 })
		await vi.waitFor(() => expect(bob.stored).toHaveLength(5))
		first.client.disconnect()
		expect(holds(bob).some((key) => key.startsWith('comments/d1-'))).toBe(true)
		await revoke('d1')
		await finished(connect(harness, bob))
		expect(holds(bob)).toEqual([...commentKeys('d2', 30), 'documents/d2'].sort())
	})

	test('does not start over when a group is joined meanwhile', async () => {
		await setup()
		await makeDocument('d2', 3)
		await grant('d1')
		const bob = newDevice()
		const first = connect(harness, bob, { stopAfter: 8 })
		await vi.waitFor(() => expect(bob.stored).toHaveLength(8))
		first.client.disconnect()
		await grant('d2')
		const second = connect(harness, bob)
		await finished(second)
		expect(batchesOf(second.messages)[0]?.accessNarrowing?.documents).toBeUndefined()
		expect(holds(bob)).toEqual(
			[...commentKeys('d1'), ...commentKeys('d2', 3), 'documents/d1', 'documents/d2'].sort(),
		)
	})

	test('leaves nothing behind when the group is taken away below the join', async () => {
		// The unit gives the device records of a group it joined above its watermark. Cut off
		// there, its watermark says that it never was a member.
		await setup({ deliveryBatchBytes: 1024 * 1024, batchSize: 5 })
		await grant('d1')
		await lineKnown()
		const bob = newDevice()
		const first = connect(harness, bob, { stopAfter: 1 })
		await vi.waitFor(() => expect(bob.stored).toHaveLength(1))
		first.client.disconnect()
		expect(holds(bob)).toContain('documents/d1')
		await revoke('d1')
		await finished(connect(harness, bob))
		expect(holds(bob)).toEqual([])
	})

	test('keeps nothing of an abandoned download that left the group before a new grant', async () => {
		await setup()
		await makeDocument('d2', 1)
		await grant('d1')
		const bob = newDevice()
		const first = connect(harness, bob, { stopAfter: 4 })
		await vi.waitFor(() => expect(bob.stored).toHaveLength(4))
		first.client.disconnect()
		expect(holds(bob)).toContain('comments/d1-c000')
		await moveComment('d1-c000', 'd2')
		await revoke('d1')
		await grant('d1')
		await finished(connect(harness, bob))
		expect(holds(bob)).toEqual([...commentKeys('d1').slice(1), 'documents/d1'].sort())
	})

	test('loses a record that moved to a group it joined next and lost before hearing of it', async () => {
		await setup({ batchSize: 1 })
		await makeDocument('d2', 1)
		await grant('d1')
		const bob = newDevice()
		const first = connect(harness, bob, { stopAfter: 4 })
		await vi.waitFor(() => expect(bob.stored).toHaveLength(4))
		first.client.disconnect()
		expect(holds(bob)).toContain('comments/d1-c000')
		await moveComment('d1-c000', 'd2')
		const moved = await harness.store.getMaxDeliverySequence()
		await grant('d2')
		// The download goes on as it was planned, and is cut off between the move and the join.
		const second = connect(harness, bob, { stopAt: moved })
		await vi.waitFor(() => expect(bob.watermark).toBe(moved), { timeout: 5_000 })
		second.client.disconnect()
		await revoke('d2')
		await finished(connect(harness, bob))
		expect(holds(bob)).toEqual([...commentKeys('d1').slice(1), 'documents/d1'].sort())
	})

	test('has a record that moved from the group it joined to one it had, whenever it was cut', async () => {
		await setup()
		await makeDocument('d2', 5)
		await grant('d1')
		const bob = newDevice()
		const first = connect(harness, bob)
		await finished(first)
		first.client.disconnect()
		// While it is away it joins d2, and a comment moves from there to d1. The unit for d2 is
		// read afterwards: the comment is not in d2 any more, and d1 is not sent again.
		await grant('d2')
		await moveComment('d2-c003', 'd1')
		await finished(connect(harness, bob))
		expect(holds(bob)).toContain('comments/d2-c003')
		const bodies = batchesOf(bob.stored)
			.flatMap((m) => m.operations)
			.filter((op) => op.recordId === 'd2-c003' && op.data?.body !== undefined)
		expect(bodies.length).toBeGreaterThan(0)
	})

	test('does not trust a made-up position', async () => {
		await setup()
		await grant('d1')
		for (const rulesKey of [
			'kora:partial:restart',
			'kora:partial:page:',
			`kora:partial:tail:${Buffer.from('{"d":"x","k":"y","b":0,"t":0}').toString('base64url')}`,
			`kora:partial:page:${Buffer.from('null').toString('base64url')}`,
			`kora:partial:page:${'A'.repeat(100_000)}`,
		]) {
			const bob = newDevice(`forged-${Math.random()}`)
			bob.rulesKey = rulesKey
			await finished(connect(harness, bob))
			expect(holds(bob)).toEqual([...commentKeys('d1'), 'documents/d1'].sort())
		}
	})
})

describe('while a download runs', () => {
	test('a grant taken away stops it before the next page', async () => {
		await setup()
		await grant('d1')
		const bob = newDevice()
		const c = connect(harness, bob, { stopAfter: 3 })
		await vi.waitFor(() => expect(batchesOf(c.messages)).toHaveLength(3))
		await revoke('d1')
		const sent = c.messages.length
		c.send({
			type: 'acknowledgment',
			messageId: 'late',
			acknowledgedMessageId: batchesOf(c.messages)[2]?.messageId ?? '',
			lastSequenceNumber: 0,
			deliverySequence: 0,
		} as SyncMessage)
		await vi.waitFor(() =>
			expect(c.messages.slice(sent)).toEqual([
				expect.objectContaining({ type: 'error', code: 'SCOPE_CHANGED', retriable: true }),
			]),
		)
		await finished(connect(harness, bob))
		expect(holds(bob)).toEqual([])
	})

	test('an expired membership stops it too', async () => {
		await setup()
		const clock = controlClock()
		await harness.server.access.grant({
			userId: 'bob',
			group: ['documents', 'd1'],
			role: 'view',
			expiresAt: Date.now() + 60_000,
		})
		const bob = newDevice()
		const c = connect(harness, bob, { stopAfter: 3 })
		await vi.waitFor(() => expect(batchesOf(c.messages)).toHaveLength(3))
		clock.advance(120_000)
		c.send({
			type: 'acknowledgment',
			messageId: 'late',
			acknowledgedMessageId: batchesOf(c.messages)[2]?.messageId ?? '',
			lastSequenceNumber: 0,
			deliverySequence: 0,
		} as SyncMessage)
		await vi.waitFor(() =>
			expect(c.messages).toContainEqual(expect.objectContaining({ code: 'SCOPE_CHANGED' })),
		)
		await finished(connect(harness, bob))
		expect(holds(bob)).toEqual([])
	})

	test('a page nobody answered is not sent again once its group is taken away', async () => {
		await setup()
		await grant('d1')
		const clock = controlClock()
		const c = connect(harness, newDevice(), { stopAfter: 2 })
		await vi.waitFor(() => expect(batchesOf(c.messages)).toHaveLength(2))
		await revoke('d1')
		const before = c.messages.length
		for (let i = 0; i < 8; i++) {
			clock.advance(61_000)
			await new Promise((resolve) => setTimeout(resolve, 300))
		}
		expect(batchesOf(c.messages.slice(before)).flatMap((m) => m.operations)).toEqual([])
	})

	test('a page that got lost is sent again', async () => {
		await setup()
		await grant('d1')
		const clock = controlClock()
		const bob = newDevice()
		const c = connect(harness, bob, { stopAfter: 2 })
		await vi.waitFor(() => expect(batchesOf(c.messages)).toHaveLength(2))
		const lost = batchesOf(c.messages)[1]?.messageId
		clock.advance(6_000)
		await vi.waitFor(
			() =>
				expect(batchesOf(c.messages).map((m) => m.messageId)).toEqual([
					expect.any(String),
					lost,
					lost,
				]),
			{ timeout: 2_000 },
		)
	})

	// A proxy that answers pings itself says at once that a page arrived, on however slow a line.
	test('after a page that had to be sent again, the next ones are smaller', async () => {
		await setup()
		await grant('d1')
		const clock = controlClock()
		const bob = newDevice()
		let pages = 0
		const c = connect(harness, bob, {
			answerAfter: () => (++pages === 2 ? new Promise<void>(() => {}) : undefined),
		})
		await vi.waitFor(() => expect(batchesOf(c.messages)).toHaveLength(2))
		const slow = batchesOf(c.messages)[1]
		expect(bytesOf(slow as DownloadBatch)).toBeGreaterThan(PAGE / 2)
		clock.advance(20_000)
		await finished(c)
		const again = batchesOf(c.messages).slice(2)
		expect(again[0]?.messageId).toBe(slow?.messageId)
		expect(bytesOf(again[1] as DownloadBatch)).toBeLessThanOrEqual(PAGE / 2)
	})

	test('and so are batches of the stream', async () => {
		await setup()
		await makeDocument('d2')
		await grant('d1')
		await lineKnown()
		const bob = newDevice()
		let silent = false
		const c = connect(harness, bob, {
			answerAfter: () => (silent ? new Promise<void>(() => {}) : undefined),
		})
		await finished(c)
		const clock = controlClock()
		const before = c.messages.length
		silent = true
		const edit = (body: string) =>
			write(
				Array.from({ length: 50 }, (_, i) => ({
					collection: 'comments',
					recordId: `d1-${body[0]}${i}`,
					data: { documentId: 'd1', body, authorId: 'ann' },
				})),
			)
		await edit('y'.repeat(300))
		const sizes = (from: number): number[] =>
			batchesOf(c.messages.slice(from)).map((m) => bytesOf(m))
		await vi.waitFor(() => expect(Math.max(...sizes(before))).toBeGreaterThan(PAGE / 2))
		const sent = c.messages.length
		clock.advance(20_000)
		silent = false
		await vi.waitFor(() => expect(sizes(sent).length).toBeGreaterThan(0), 10_000)
		await vi.waitFor(async () =>
			expect(bob.watermark).toBe(await harness.store.getMaxDeliverySequence()),
		)
		const after = c.messages.length
		await edit('z'.repeat(300))
		await vi.waitFor(() => expect(sizes(after).length).toBeGreaterThan(0))
		expect(sizes(after)[0]).toBeLessThanOrEqual(PAGE / 2)
	})

	test('a large group joined by a connected device comes in pages', async () => {
		await setup()
		await makeDocument('d2')
		await grant('d1')
		const bob = newDevice()
		const c = connect(harness, bob)
		await finished(c)
		await grant('d2')
		await vi.waitFor(() =>
			expect(c.messages).toContainEqual(
				expect.objectContaining({ code: 'SCOPE_CHANGED', retriable: true }),
			),
		)
		const second = connect(harness, bob)
		await finished(second)
		for (const m of [...batchesOf(c.messages), ...batchesOf(second.messages)]) {
			expect(bytesOf(m)).toBeLessThanOrEqual(PAGE)
		}
		// Only what was gained: the first group is not sent again.
		expect(JSON.stringify(second.messages)).not.toContain('d1-c0')
		expect(holds(bob)).toEqual(
			[...commentKeys('d1'), ...commentKeys('d2'), 'documents/d1', 'documents/d2'].sort(),
		)
	})
})

describe('a released client', () => {
	test('is told to store the pages of a new device at once', async () => {
		await setup()
		await grant('d1')
		const c = connect(harness, newDevice())
		await finished(c)
		const atStart = batchesOf(c.messages).filter((m) => m.baseDeliverySequence === 0)
		expect(atStart.length).toBeGreaterThan(5)
		// It would keep them in memory until the end of the stream without a narrowing.
		for (const m of atStart) expect(m.accessNarrowing).toBeDefined()
	})

	test('a client that knows about pages needs no telling', async () => {
		await setup()
		await grant('d1')
		const c = connect(harness, newDevice(), {
			handshake: { pagedDownload: true } as Partial<SyncMessage>,
		})
		await finished(c)
		const atStart = batchesOf(c.messages).filter((m) => m.baseDeliverySequence === 0)
		expect(atStart.filter((m) => m.accessNarrowing !== undefined)).toHaveLength(1)
	})
})

describe('ordinary batches', () => {
	test('are bounded by bytes as well', async () => {
		await setup()
		await grant('d1')
		const bob = newDevice()
		const before = connect(harness, bob)
		await finished(before)
		before.client.disconnect()
		await write(
			Array.from({ length: 40 }, (_, i) => ({
				collection: 'comments',
				recordId: `d1-later-${i}`,
				data: { documentId: 'd1', body: 'z'.repeat(1_000), authorId: 'ann' },
			})),
		)
		const c = connect(harness, bob)
		await finished(c)
		const batches = batchesOf(c.messages)
		expect(batches.length).toBeGreaterThan(5)
		for (const m of batches) expect(bytesOf(m)).toBeLessThanOrEqual(PAGE)
		expect(holds(bob)).toHaveLength(COMMENTS + 1 + 40)
	})
})

describe('downloads take turns', () => {
	test('one at a time with a limit of one, while ordinary sync goes on', async () => {
		await setup({ fullDownloads: { maxConcurrent: 1 } })
		await grant('d1')
		const settled = newDevice('settled')
		const live = connect(harness, settled)
		await finished(live)
		const slow = connect(harness, newDevice('slow'), { stopAfter: 2 })
		await vi.waitFor(() => expect(batchesOf(slow.messages)).toHaveLength(2))
		const next = newDevice('next')
		const waiting = connect(harness, next)
		await write([
			{
				collection: 'comments',
				recordId: 'd1-live',
				data: { documentId: 'd1', body: 'live', authorId: 'ann' },
			},
		])
		// The connected device gets the change while both downloads are under way.
		await vi.waitFor(() => expect(holds(settled)).toContain('comments/d1-live'))
		// Only what tells it to drop what it may not read, and that more is to come.
		expect(batchesOf(waiting.messages).flatMap((m) => m.operations)).toEqual([])
		slow.client.disconnect()
		await finished(waiting)
		expect(holds(next)).toEqual(holds(settled))
	})

	test('a device that stopped answering gives its turn away', async () => {
		await setup({ fullDownloads: { maxConcurrent: 1 } })
		await grant('d1')
		const clock = controlClock()
		const slow = connect(harness, newDevice('slow'), { stopAfter: 2 })
		await vi.waitFor(() => expect(batchesOf(slow.messages)).toHaveLength(2))
		const waiting = connect(harness, newDevice('next'))
		await new Promise((resolve) => setTimeout(resolve, 100))
		// Only what tells it to drop what it may not read, and that more is to come.
		expect(batchesOf(waiting.messages).flatMap((m) => m.operations)).toEqual([])
		clock.advance(11_000)
		await finished(waiting)
	})

	test('devices that answer slowly do not keep every turn', async () => {
		await setup({ fullDownloads: { maxConcurrent: 2 } })
		await grant('d1')
		const clock = controlClock()
		const slow = [newDevice('slow-1'), newDevice('slow-2')].map((device) =>
			connect(harness, device, { stopAfter: 2 }),
		)
		for (const c of slow) await vi.waitFor(() => expect(batchesOf(c.messages)).toHaveLength(2))
		const waiting = connect(harness, newDevice('next'))
		// Each answers every page just before its turn would count as stalled.
		for (let round = 0; round < 6; round++) {
			clock.advance(9_000)
			for (const c of slow) {
				const seen = batchesOf(c.messages)
				if (seen.at(-1)?.isFinal) continue
				c.send({
					type: 'acknowledgment',
					messageId: `ack-${round}-${Math.random()}`,
					acknowledgedMessageId: seen.at(-1)?.messageId ?? '',
					lastSequenceNumber: 0,
					deliverySequence: 0,
				})
			}
			await new Promise((resolve) => setTimeout(resolve, 100))
		}
		await finished(waiting)
		for (const c of slow) expect(batchesOf(c.messages).some((m) => m.isFinal)).toBe(false)
	})

	// On a server that is written to all the time there is always more to stream, and a slow device
	// would lose each turn to it again.
	for (const when of ['while it had its turn', 'while its turn came'] as const) {
		test(`a device that lost its turn to the stream (${when}) gets its next page first`, async () => {
			await setup({ fullDownloads: { maxConcurrent: 1 } })
			await makeDocument('d2')
			await grant('d1')
			const bob = newDevice()
			await finished(connect(harness, bob))
			await grant('d2')
			const clock = controlClock()
			const change = (recordId: string) =>
				write([
					{
						collection: 'comments',
						recordId,
						data: { documentId: 'd1', body: 'new', authorId: 'ann' },
					},
				])
			const carries = (m: DownloadBatch, id: string): boolean =>
				m.operations.some(({ recordId }) => recordId === id)
			let answer = (): void => {}
			const answered = new Promise<void>((resolve) => {
				answer = resolve
			})
			let turnBefore: TestClient | null = null
			if (when === 'while its turn came') {
				turnBefore = connect(harness, newDevice('before'), { stopAfter: 2 })
				await vi.waitFor(() => expect(batchesOf(turnBefore?.messages ?? [])).toHaveLength(2))
			}
			let paged = 0
			const c = connect(harness, bob, {
				answerAfter: (m) => {
					if (carries(m, 'd1-slow')) return answered
					// The change is there before the page is answered, so it comes before the next one.
					if (turnBefore || !m.operations.some(({ recordId }) => recordId.startsWith('d2'))) return
					paged += 1
					return paged === 1 ? change('d1-slow') : undefined
				},
			})
			if (turnBefore) {
				await vi.waitFor(() => expect(batchesOf(c.messages).length).toBeGreaterThan(0))
				await change('d1-slow')
			}
			await vi.waitFor(() => expect(holds(bob)).toContain('comments/d1-slow'))
			// One that keeps the turn once it has it.
			const other = connect(harness, newDevice('other'), { stopAfter: 2 })
			await vi.waitFor(() => expect(batchesOf(other.messages).length).toBeGreaterThan(0))
			turnBefore?.client.disconnect()
			await new Promise((resolve) => setTimeout(resolve, 300))
			clock.advance(11_000)
			await vi.waitFor(() => expect(batchesOf(other.messages)).toHaveLength(2), { timeout: 5_000 })
			const pagesBefore = holds(bob).filter((key) => key.startsWith('comments/d2')).length
			answer()
			await change('d1-next')
			await new Promise((resolve) => setTimeout(resolve, 500))
			expect(holds(bob)).not.toContain('comments/d1-next')
			// Its next page is the first thing it gets.
			other.client.disconnect()
			await vi.waitFor(() =>
				expect(holds(bob).filter((key) => key.startsWith('comments/d2')).length).toBeGreaterThan(
					pagesBefore,
				),
			)
			await finished(c)
			expect(holds(bob)).toContain('comments/d1-next')
		})
	}

	test('a device goes on receiving its other groups while a large new one waits and comes', async () => {
		await setup({ fullDownloads: { maxConcurrent: 1 } })
		await makeDocument('d2')
		await grant('d1')
		const bob = newDevice()
		const before = connect(harness, bob)
		await finished(before)
		const slow = connect(harness, newDevice('slow'), { stopAfter: 2 })
		await vi.waitFor(() => expect(batchesOf(slow.messages)).toHaveLength(2))
		await grant('d2')
		await vi.waitFor(() =>
			expect(before.messages).toContainEqual(expect.objectContaining({ code: 'SCOPE_CHANGED' })),
		)
		const c = connect(harness, bob)
		const change = (recordId: string) =>
			write([
				{
					collection: 'comments',
					recordId,
					data: { documentId: 'd1', body: 'new', authorId: 'ann' },
				},
			])
		for (const name of ['d1-live-1', 'd1-live-2']) {
			await change(name)
			await vi.waitFor(() => expect(holds(bob)).toContain(`comments/${name}`), { timeout: 2_000 })
		}
		// All of it while the new group has not begun, and without a claim to be complete.
		expect(holds(bob).filter((key) => key.startsWith('comments/d2'))).toEqual([])
		expect(batchesOf(c.messages).some((m) => m.isFinal)).toBe(false)
		expect(bob.rulesKey).toMatch(/^kora:partial:/)
		slow.client.disconnect()
		await finished(c)
		expect(holds(bob)).toEqual(
			[
				...commentKeys('d1'),
				...commentKeys('d2'),
				'comments/d1-live-1',
				'comments/d1-live-2',
				'documents/d1',
				'documents/d2',
			].sort(),
		)
	})
})

describe('what the last pages leave open', () => {
	test('the real rules key comes when the device got to where the download was planned', async () => {
		await setup()
		await grant('d1')
		// Written after the grant, so that the stream brings it too, in several batches.
		await write(
			Array.from({ length: 80 }, (_, i) => ({
				collection: 'comments',
				recordId: `d1-later-${i}`,
				data: { documentId: 'd1', body: 'z'.repeat(1_000), authorId: 'ann' },
			})),
		)
		const through = await harness.store.getMaxDeliverySequence()
		const c = connect(harness, newDevice())
		await finished(c)
		const below = batchesOf(c.messages).filter((m) => (m.maxDeliverySequence ?? 0) < through)
		// Of the pages, and of the stream after them.
		expect(below.filter((m) => m.maxDeliverySequence === 0).length).toBeGreaterThan(3)
		expect(below.filter((m) => m.maxDeliverySequence !== 0).length).toBeGreaterThan(3)
		for (const m of below) expect(m.accessRulesKey).toMatch(/^kora:partial:/)
		const last = batchesOf(c.messages).at(-1)
		expect(last?.isFinal).toBe(true)
		expect(last?.accessRulesKey).toMatch(/^[0-9a-f]{32}$/)
	})

	test('a record is not shown in a group before the device is told of the group', async () => {
		await setup()
		await makeDocument('d2', 1)
		await makeDocument('d3', 1)
		await grant('d1')
		const bob = newDevice()
		const c = connect(harness, bob)
		await finished(c)
		const before = c.messages.length
		// It passes through his group on its way to one he joins afterwards. Written by another
		// server on the same data, so that this one finds all of it at once.
		const other = await createHarness(schema, auth, {}, harness.store)
		const kora = other.server.getKoraContext()
		for (const documentId of ['d1', 'd2']) {
			await kora.apply({
				type: 'update',
				collection: 'comments',
				recordId: 'd3-c000',
				data: { documentId },
			})
		}
		await other.server.access.grant({ userId: 'bob', group: ['documents', 'd2'], role: 'view' })
		await pollDelivery(harness.server)
		await vi.waitFor(() => expect(holds(bob)).toContain('documents/d2'))
		const operations = batchesOf(c.messages.slice(before)).flatMap((m) => m.operations)
		const newGroup = operations.findIndex((op) => op.recordId === 'd2-c000')
		expect(newGroup).toBeGreaterThan(0)
		// It comes with the group, not with the write that took it past his.
		const shown = operations.flatMap((op, index) =>
			op.recordId === 'd3-c000' && op.data?.documentId === 'd2' ? [index] : [],
		)
		expect(shown).toHaveLength(1)
		expect(shown[0]).toBeGreaterThan(newGroup)
		expect(holds(bob)).toContain('comments/d3-c000')
	})

	test('a write the device made before a re-scope, and sent after it, comes back', async () => {
		await setup()
		await makeDocument('d2')
		await grant('d1')
		const bob = newDevice()
		const before = connect(harness, bob)
		await finished(before)
		before.client.disconnect()
		const write = makeOp('bob-node', 1, {
			collection: 'comments',
			recordId: 'mine',
			data: { documentId: 'd1', body: 'offline', authorId: 'bob' },
		})
		// He leaves the group and joins it again: his device drops the group's records, and
		// this one with them once the server has the write.
		await revoke('d1')
		await grant('d1')
		const c = connect(harness, bob)
		await finished(c)
		await sendAndAwaitAck(c, [write])
		await pollDelivery(harness.server)
		await vi.waitFor(() => expect(holds(bob)).toContain('comments/mine'))
	})
})

/** Records that name one of their own kind, in a group of bob's. */
const chainSchema = defineSchema({
	version: 1,
	relations: {
		previous: {
			from: 'comments',
			field: 'previousId',
			to: 'comments',
			type: 'many-to-one',
			onDelete: 'no-action',
		},
	},
	access: {
		memberships: 'members',
		roles: ['view', 'manage'],
		groups: { documents: { owner: 'ownerId', role: 'manage' } },
	},
	collections: {
		members: {
			fields: { userId: t.string(), group: t.string(), role: t.string() },
			access: { read: memberOfKey('group', 'manage') },
		},
		documents: {
			fields: { title: t.string(), ownerId: t.string().stamp('userId') },
			access: { read: member('id'), create: owner('ownerId') },
		},
		comments: {
			fields: {
				documentId: t.string(),
				previousId: t.string().optional(),
				body: t.string(),
				open: t.boolean().default(false),
			},
			access: {
				read: or(member('documentId', 'manage', { group: 'documents' }), where({ open: true })),
				write: anyone({ writes: true }),
			},
		},
	},
})

/** Ann's document d1 with the comments of `rows`, on a fresh SQLite store. */
async function setupChain(
	bytes: number,
	rows: Iterable<{ id: string; data: Record<string, unknown> }>,
): Promise<void> {
	sequence = 0
	harness = await createHarness(
		chainSchema,
		auth,
		{ deliveryBatchBytes: bytes },
		createSqliteServerStore({ filename: ':memory:' }) as unknown as MemoryServerStore,
	)
	const kora = harness.server.getKoraContext()
	const insert = (collection: string, recordId: string, data: Record<string, unknown>) =>
		kora.apply({ type: 'insert', collection, recordId, data })
	await insert('documents', 'd1', { title: 'd1', ownerId: 'ann' })
	for (const { id, data } of rows) await insert('comments', id, { documentId: 'd1', ...data })
}

describe('records that name each other', () => {
	for (const order of ['forward', 'backward'] as const) {
		test(`a chain of 2,000 with its ids ${order} costs one read a page and holds up nothing`, async () => {
			const count = 2_000
			const id = (i: number): string =>
				`c${String(order === 'forward' ? i : count - i).padStart(6, '0')}`
			await setupChain(
				100_000,
				Array.from({ length: count }, (_, i) => ({
					id: id(i),
					data: { body: 'x'.repeat(200), ...(i > 0 ? { previousId: id(i - 1) } : {}) },
				})),
			)
			await harness.server.access.grant({
				userId: 'bob',
				group: ['documents', 'd1'],
				role: 'manage',
			})
			const pages = vi.spyOn(harness.store, 'readCollectionPage')
			let stall = 0
			let last = performance.now()
			const watch = setInterval(() => {
				stall = Math.max(stall, performance.now() - last)
				last = performance.now()
			}, 10)
			const bob = newDevice()
			const c = connect(harness, bob, { handshake: { acceptedScopeKey: undefined } })
			await finished(c)
			clearInterval(watch)
			expect(holds(bob).filter((key) => key.startsWith('comments/'))).toHaveLength(count)
			const sent = batchesOf(c.messages).length
			expect(sent).toBeGreaterThan(10)
			expect(pages.mock.calls.length).toBeLessThan(sent * 2)
			for (const m of batchesOf(c.messages)) expect(bytesOf(m)).toBeLessThanOrEqual(110_000)
			// Walking the chain for each of its records took minutes.
			expect(stall).toBeLessThan(1_000)
		}, 60_000)
	}

	test('the position kept by the device names no record its user may not read', async () => {
		await setupChain(1_000, [
			...Array.from({ length: 1_050 }, (_, i) => ({
				id: `hidden-${String(i).padStart(6, '0')}`,
				data: { body: 'secret' },
			})),
			...Array.from({ length: 10 }, (_, i) => ({
				id: `open-${i}`,
				data: { body: 'x'.repeat(200), open: true, previousId: 'hidden-000001' },
			})),
		])
		const bob = newDevice()
		const c = connect(harness, bob, { handshake: { acceptedScopeKey: undefined } })
		await finished(c)
		const cursors = batchesOf(c.messages).map(
			(m) => decodeRescopeProgress(m.accessRulesKey ?? null)?.cursor,
		)
		expect(cursors.filter((cursor) => cursor && cursor !== 'done').length).toBeGreaterThan(2)
		expect(JSON.stringify(cursors)).not.toContain('hidden')
		// The one a record of his names, by its name alone.
		const hidden = batchesOf(c.messages)
			.flatMap((m) => m.operations)
			.filter((op) => op.recordId.startsWith('hidden'))
		expect(hidden.map((op) => [op.recordId, op.data])).toEqual([['hidden-000001', {}]])
	}, 60_000)
})

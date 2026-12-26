/**
 * Full downloads on a server that hosts several stores: they share one limit, take turns between
 * stores, and hold up nothing else.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { anyone, defineSchema, member, t } from '@korajs/core'
import type { SyncMessage } from '@korajs/sync'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest'
import {
	type HostEntryConfig,
	type SharedServer,
	createSharedServer,
} from '../../src/server/shared-server'
import type { FullDownloadLimits } from '../../src/session/download-turns'
import { MemoryServerStore } from '../../src/store/memory-server-store'
import { WireClient, request, tokenAuth } from '../fixtures/shared-server-client'

const schema = defineSchema({
	version: 1,
	access: {
		memberships: 'members',
		roles: ['view', 'manage'],
		groups: { boxes: { owner: 'ownerId', role: 'manage' } },
	},
	collections: {
		members: {
			fields: { userId: t.string(), group: t.string(), role: t.string() },
			access: { read: anyone() },
		},
		boxes: {
			fields: { ownerId: t.string().stamp('userId') },
			access: { read: member('id') },
		},
		things: {
			fields: { boxId: t.string(), body: t.string() },
			access: { read: member('boxId', 'view', { group: 'boxes' }) },
		},
	},
})

let dist: string
beforeAll(() => {
	dist = mkdtempSync(join(tmpdir(), 'kora-downloads-'))
	writeFileSync(join(dist, 'index.html'), '<!doctype html><title>The app</title>')
})
afterAll(() => rmSync(dist, { recursive: true, force: true }))

let server: SharedServer | undefined
let clients: WireClient[] = []
afterEach(async () => {
	for (const client of clients) client.close()
	clients = []
	await server?.stop({ timeoutMs: 0 })
	server = undefined
})

/** `ids` as hosted stores, each with one box of 40 things of 1 KB that `user` may read. */
async function start(ids: string[], fullDownloads: FullDownloadLimits): Promise<number> {
	const hosts: HostEntryConfig[] = []
	for (const id of ids) {
		const store = new MemoryServerStore(id)
		await store.setSchema(schema)
		hosts.push({
			id,
			hosts: [`${id}.example.com`],
			staticDir: dist,
			unavailable: { status: 503, code: 'PAUSED', retryAfterSeconds: 7 },
			runtime: {
				store,
				syncOptions: { auth: tokenAuth({ token: 'user' }), deliveryBatchBytes: 8_000 },
				httpRoutes: [
					{
						path: '/fill',
						handle: async ({ kora }) => {
							await kora.apply({
								type: 'insert',
								collection: 'boxes',
								recordId: 'box',
								data: { ownerId: 'user' },
							})
							for (let i = 0; i < 40; i++) {
								await kora.apply({
									type: 'insert',
									collection: 'things',
									recordId: `t${i}`,
									data: { boxId: 'box', body: 'x'.repeat(1_000) },
								})
							}
							return { status: 200, body: {} }
						},
					},
				],
			},
		})
	}
	server = createSharedServer({
		port: 0,
		operationalAuth: { mode: 'disabled' },
		platform: { hosts: ['ops.example.com'], readinessPath: '/ready', ready: () => true },
		logger: { log: () => {} },
		hosts,
		fullDownloads,
	})
	const port = Number(new URL(await server.start()).port)
	for (const id of ids) {
		expect((await request(port, `${id}.example.com`, '/fill')).status).toBe(200)
	}
	return port
}

async function connect(port: number, id: string, node: string): Promise<WireClient> {
	const client = await WireClient.connect(port, `${id}.example.com`, node, 'token', {
		supportsScopeDisjunction: true,
		orderedRetractions: true,
		lastDeliverySequence: 0,
	})
	clients.push(client)
	await client.next((message) => message.type === 'handshake-response')
	return client
}

/** Whether it has records in it: the one that begins a download is empty and waits for no turn. */
const holding = (message: SyncMessage): boolean =>
	message.type === 'operation-batch' && message.operations.length > 0

/** Batches with records in them. */
const batches = (client: WireClient): number => client.received.filter(holding).length

/** Acknowledge everything until the final batch. */
async function finish(client: WireClient): Promise<void> {
	let watermark = 0
	for (let i = 0; ; i++) {
		const message = await client.next(
			(m) =>
				m.type === 'operation-batch' && client.received.filter((x) => x.type === m.type)[i] === m,
		)
		if (message?.type !== 'operation-batch') throw new Error('closed before the end')
		watermark = Math.max(watermark, message.maxDeliverySequence ?? 0)
		client.send({
			type: 'acknowledgment',
			messageId: `ack-${i}`,
			acknowledgedMessageId: message.messageId,
			lastSequenceNumber: 0,
			deliverySequence: watermark,
		})
		if (message.isFinal) return
	}
}

/** Acknowledge the batch that begins the download, and nothing after it. */
async function answerFirst(client: WireClient): Promise<void> {
	const first = await client.next((message) => message.type === 'operation-batch')
	if (first?.type !== 'operation-batch') throw new Error('closed before the first batch')
	client.send({
		type: 'acknowledgment',
		messageId: 'ack-first',
		acknowledgedMessageId: first.messageId,
		lastSequenceNumber: 0,
		deliverySequence: first.maxDeliverySequence ?? 0,
	})
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('full downloads on a shared server', () => {
	test('share one limit, and the next store gets its turn when one ends', async () => {
		const port = await start(['red', 'blue'], { maxConcurrent: 1 })
		const red = await connect(port, 'red', 'red-1')
		await answerFirst(red)
		await red.next(holding)
		const blue = await connect(port, 'blue', 'blue-1')
		await answerFirst(blue)
		await pause(150)
		expect(batches(blue)).toBe(0)
		await finish(red)
		await finish(blue)
		expect(new Set(blue.recordIds()).size).toBe(41)
	})

	test('one store cannot take every turn', async () => {
		const port = await start(['red', 'blue'], { maxConcurrent: 3, maxPerStore: 2 })
		const reds = [
			await connect(port, 'red', 'red-1'),
			await connect(port, 'red', 'red-2'),
			await connect(port, 'red', 'red-3'),
		]
		// The first answer of each is to the empty batch, and asks for a turn.
		for (const red of reds) await answerFirst(red)
		await pause(150)
		expect(reds.map(batches)).toEqual([1, 1, 0])
		await finish(await connect(port, 'blue', 'blue-1'))
	})

	test('a closed connection gives its turn back', async () => {
		const port = await start(['red', 'blue'], { maxConcurrent: 1 })
		const red = await connect(port, 'red', 'red-1')
		await answerFirst(red)
		await red.next(holding)
		const blue = await connect(port, 'blue', 'blue-1')
		red.close()
		await finish(blue)
	})

	test('a limit that makes no sense is refused at start', () => {
		expect(() =>
			createSharedServer({
				port: 0,
				operationalAuth: { mode: 'disabled' },
				platform: { hosts: [], readinessPath: '/ready', ready: () => true },
				hosts: [],
				fullDownloads: { maxConcurrent: 0 },
			}),
		).toThrow(/fullDownloads\.maxConcurrent/)
	})
})

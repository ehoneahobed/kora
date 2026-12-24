import { type Operation, defineSchema, hashBlob, t } from '@korajs/core'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { MemoryServerStore } from '../store/memory-server-store'
import { BlobAccessIndex } from './blob-access-index'

const schema = defineSchema({
	version: 1,
	collections: {
		files: { fields: { owner: t.string(), doc: t.blob().optional() } },
		notes: { fields: { owner: t.string() } },
	},
})

const enc = (text: string) => new TextEncoder().encode(text)

let seq = 0
function op(overrides: Partial<Operation>): Operation {
	seq += 1
	return {
		id: `op-${seq}`,
		nodeId: 'n',
		type: 'insert',
		collection: 'files',
		recordId: `r-${seq}`,
		data: {},
		previousData: null,
		timestamp: { wallTime: 1000 + seq, logical: 0, nodeId: 'n' },
		sequenceNumber: seq,
		causalDeps: [],
		schemaVersion: 1,
		...overrides,
	}
}

async function chunked() {
	const chunks = [enc('part one'), enc('part two')]
	const chunkHashes = await Promise.all(chunks.map((c) => hashBlob(c)))
	const manifest = enc(JSON.stringify({ blobHash: 'x', size: 16, chunkSize: 8, chunkHashes }))
	const manifestHash = await hashBlob(manifest)
	const blobHash = await hashBlob(enc('part onepart two'))
	return { chunkHashes, manifest, manifestHash, blobHash }
}

async function storeWith(ref: Record<string, unknown>, owner = 'alice') {
	const store = new MemoryServerStore('s')
	await store.setSchema(schema)
	await store.applyRemoteOperation(op({ recordId: 'f1', data: { owner, doc: ref } }))
	return store
}

const alice = { files: { owner: 'alice' }, notes: { owner: 'alice' } }
const bob = { files: { owner: 'bob' }, notes: { owner: 'bob' } }

describe('a manifest that cannot be read', () => {
	const setup = async () => {
		const { chunkHashes, manifest, manifestHash, blobHash } = await chunked()
		const store = await storeWith({ hash: blobHash, size: 16, manifestHash })
		let failing = true
		const resolve = vi.fn(async (hash: string) => {
			if (failing) throw new Error('blob store unreachable')
			return hash === manifestHash ? manifest : null
		})
		const chunk = chunkHashes[0] ?? ''
		return {
			index: new BlobAccessIndex(store, resolve, 60_000),
			chunk,
			manifestHash,
			recover: () => {
				failing = false
			},
		}
	}

	test('its chunks are neither allowed nor refused, and are known once it can be', async () => {
		const { index, chunk, manifestHash, recover } = await setup()
		const reference = { hash: chunk, scopes: alice, owner: 'alice' }
		// What the blob store said is for the operator: the error itself may reach a device.
		const failure = await index.authorizeReference(reference).then(
			() => null,
			(error: unknown) => error,
		)
		expect(failure).toMatchObject({
			code: 'BLOB_MANIFEST_UNREADABLE',
			cause: { message: 'blob store unreachable' },
		})
		expect(String(failure)).not.toContain('unreachable')
		// What does not depend on it is answered.
		expect(await index.isReferenced(alice, manifestHash)).toBe(true)
		expect(await index.isReferenced(bob, chunk)).toBe(false)
		recover()
		// Within the time a scope's set is kept: the failure was not kept with it.
		expect(await index.authorizeReference(reference)).toBe(true)
	})

	test("another tenant's does not hold up a reference that is refused either way", async () => {
		const { index, chunk } = await setup()
		const unknown = await hashBlob(enc('never pushed'))
		for (const hash of [unknown, chunk]) {
			expect(await index.authorizeReference({ hash, scopes: bob, owner: 'bob' })).toBe(false)
		}
	})

	test('reading stops at it, reports it, and still gets to the ones that can be read', async () => {
		const store = new MemoryServerStore('s')
		await store.setSchema(schema)
		const refs: Array<{ manifestHash: string; manifest: Uint8Array; chunk: string }> = []
		for (let i = 0; i < 5; i++) {
			const chunk = await hashBlob(enc(`chunk ${i}`))
			const manifest = enc(JSON.stringify({ blobHash: 'x', size: 1, chunkHashes: [chunk] }))
			const manifestHash = await hashBlob(manifest)
			refs.push({ manifestHash, manifest, chunk })
			const doc = { hash: await hashBlob(enc(`blob ${i}`)), size: 1, manifestHash }
			await store.applyRemoteOperation(op({ data: { owner: 'alice', doc } }))
		}
		const broken = refs[1]?.manifestHash
		const reads: string[] = []
		const resolve = async (hash: string) => {
			reads.push(hash)
			if (hash === broken) throw new Error('403')
			return refs.find((ref) => ref.manifestHash === hash)?.manifest ?? null
		}
		const reported: string[] = []
		const index = new BlobAccessIndex(store, resolve, 60_000, undefined, (hash) =>
			reported.push(hash),
		)
		// The last one is behind the broken one: it is reached all the same.
		expect(await index.isReferenced(alice, refs[4]?.chunk ?? '')).toBe(true)
		reads.length = 0
		await expect(index.isReferenced(alice, 'a'.repeat(64))).rejects.toMatchObject({
			cause: { message: '403' },
		})
		expect(reads).toEqual([broken])
		expect(reported).toEqual([broken])
	})

	test.each([2, 5])(
		'%i that stay unreadable do not hide a readable one from a busy scope',
		async (n) => {
			const { chunkHashes, manifest, manifestHash, blobHash } = await chunked()
			const store = new MemoryServerStore('s')
			await store.setSchema(schema)
			for (let i = 0; i < n; i++) {
				const hash = await hashBlob(enc(`broken ${i}`))
				const doc = { hash, size: 1, manifestHash: hash }
				await store.applyRemoteOperation(op({ data: { owner: 'alice', doc } }))
			}
			const doc = { hash: blobHash, size: 16, manifestHash }
			await store.applyRemoteOperation(op({ recordId: 'z', data: { owner: 'alice', doc } }))
			const index = new BlobAccessIndex(store, async (hash) => {
				if (hash === manifestHash) return manifest
				throw new Error('403')
			})
			const ask = () =>
				index.isReferenced(alice, chunkHashes[0] ?? '').then(
					(answer) => answer,
					() => 'try again',
				)
			// A write between the questions has the scope's set built anew each time.
			const answers: unknown[] = []
			for (let i = 0; i < n; i++) {
				answers.push(await ask())
				index.invalidate(['files'])
			}
			expect(answers.at(-1)).toBe(true)
		},
	)

	test('while nothing can be read, a question costs one read more than the first', async () => {
		const store = new MemoryServerStore('s')
		await store.setSchema(schema)
		for (let i = 0; i < 20; i++) {
			const hash = await hashBlob(enc(`manifest ${i}`))
			const doc = { hash, size: 1, manifestHash: hash }
			await store.applyRemoteOperation(op({ data: { owner: 'alice', doc } }))
		}
		const resolve = vi.fn(async () => {
			throw new Error('blob store unreachable')
		})
		const index = new BlobAccessIndex(store, resolve, 60_000)
		await expect(index.isReferenced(alice, 'a'.repeat(64))).rejects.toMatchObject({
			cause: { message: 'blob store unreachable' },
		})
		expect(resolve).toHaveBeenCalledTimes(2)
	})

	test('a writer that pushed the bytes is not held up by it', async () => {
		const { index } = await setup()
		const bytes = enc('mine')
		const hash = await hashBlob(bytes)
		await index.recordPush(hash, bytes, 'alice')
		expect(await index.authorizeReference({ hash, scopes: alice, owner: 'alice' })).toBe(true)
	})
})

describe('BlobAccessIndex (RT-1)', () => {
	test('a hash is referenced only for scopes containing a live record that uses it', async () => {
		const { blobHash } = await chunked()
		const store = await storeWith({ hash: blobHash, size: 16 })
		const index = new BlobAccessIndex(store, null)
		expect(await index.isReferenced(alice, blobHash)).toBe(true)
		expect(await index.isReferenced(bob, blobHash)).toBe(false)
		expect(await index.isReferenced(undefined, blobHash)).toBe(true)
		expect(await index.isReferenced({ notes: {} }, blobHash)).toBe(false)
		expect(await index.isReferenced(alice, 'a'.repeat(64))).toBe(false)
		expect(await index.isReferenced(alice, 'not-a-hash')).toBe(false)
	})

	test('a deleted record no longer grants access after invalidation', async () => {
		const { blobHash } = await chunked()
		const store = await storeWith({ hash: blobHash, size: 16 })
		const index = new BlobAccessIndex(store, null)
		expect(await index.isReferenced(alice, blobHash)).toBe(true)
		await store.applyRemoteOperation(op({ type: 'delete', recordId: 'f1', data: null }))
		index.invalidate()
		expect(await index.isReferenced(alice, blobHash)).toBe(false)
	})

	test('chunks of a referenced manifest are referenced (manifest read from the central store)', async () => {
		const { chunkHashes, manifest, manifestHash, blobHash } = await chunked()
		const store = await storeWith({ hash: blobHash, size: 16, manifestHash })
		const index = new BlobAccessIndex(store, async (h) => (h === manifestHash ? manifest : null))
		expect(await index.isReferenced(alice, manifestHash)).toBe(true)
		for (const chunk of chunkHashes) {
			expect(await index.isReferenced(alice, chunk)).toBe(true)
			expect(await index.isReferenced(bob, chunk)).toBe(false)
		}
	})

	test('chunks are learned from verified manifest bytes in relay mode', async () => {
		const { chunkHashes, manifest, manifestHash, blobHash } = await chunked()
		const store = await storeWith({ hash: blobHash, size: 16, manifestHash })
		const index = new BlobAccessIndex(store, null)
		expect(await index.isReferenced(alice, chunkHashes[0] as string)).toBe(false)
		index.observeVerifiedBytes(manifestHash, manifest)
		expect(await index.isReferenced(alice, chunkHashes[0] as string)).toBe(true)
	})

	test('a manifest from the store that does not hash to its key is not trusted', async () => {
		const { chunkHashes, manifestHash, blobHash } = await chunked()
		const store = await storeWith({ hash: blobHash, size: 16, manifestHash })
		const forged = enc(JSON.stringify({ chunkHashes: ['c'.repeat(64)] }))
		const index = new BlobAccessIndex(store, async () => forged)
		expect(await index.isReferenced(alice, 'c'.repeat(64))).toBe(false)
		expect(await index.isReferenced(alice, chunkHashes[0] as string)).toBe(false)
	})
})

describe('BlobAccessIndex scope sets stay bounded', () => {
	afterEach(() => vi.useRealTimers())
	const cached = (index: BlobAccessIndex) =>
		(index as unknown as { byScope: Map<string, unknown> }).byScope
	const scopeOf = (user: number) => ({ files: { owner: `u${user}` }, notes: { owner: `u${user}` } })

	test('10,000 distinct scopes keep at most the cap of sets', async () => {
		const { blobHash } = await chunked()
		const store = await storeWith({ hash: blobHash, size: 16 })
		const index = new BlobAccessIndex(store, null, 60_000, 500)
		for (let user = 0; user < 10_000; user++) await index.isReferenced(scopeOf(user), blobHash)
		expect(cached(index).size).toBeLessThanOrEqual(500)
		// The most recent scope is still cached; the first was evicted.
		expect(cached(index).has(JSON.stringify(scopeOf(0)))).toBe(false)
	})

	test('invalidating a collection drops the sets built from it at once', async () => {
		const { blobHash } = await chunked()
		const store = await storeWith({ hash: blobHash, size: 16 })
		const index = new BlobAccessIndex(store, null, 60_000)
		for (let user = 0; user < 100; user++) await index.isReferenced(scopeOf(user), blobHash)
		expect(cached(index).size).toBe(100)
		index.invalidate(['files'])
		expect(cached(index).size).toBe(0)
	})

	test('expired sets are swept as new ones are cached', async () => {
		vi.useFakeTimers({ toFake: ['Date'] })
		const { blobHash } = await chunked()
		const store = await storeWith({ hash: blobHash, size: 16 })
		const index = new BlobAccessIndex(store, null, 5_000)
		for (let user = 0; user < 100; user++) await index.isReferenced(scopeOf(user), blobHash)
		vi.setSystemTime(Date.now() + 10_000)
		await index.isReferenced(scopeOf(1_000), blobHash)
		expect(cached(index).size).toBe(1)
	})

	// Review of #297: a cache hit moves a set to the recently-used end, behind sets built after
	// it. Expiry follows build time, not use, so a set read once and then left alone must still
	// be swept when it expires, wherever reads have moved it.
	test('a set moved behind newer ones by a read is still swept when it expires', async () => {
		vi.useFakeTimers({ toFake: ['Date'] })
		const { blobHash } = await chunked()
		const store = await storeWith({ hash: blobHash, size: 16 })
		const index = new BlobAccessIndex(store, null, 5_000)
		const start = Date.now()
		await index.isReferenced(scopeOf(1), blobHash) // A, built at 0
		vi.setSystemTime(start + 3_000)
		await index.isReferenced(scopeOf(2), blobHash) // B, built at 3 s
		await index.isReferenced(scopeOf(1), blobHash) // A read: now behind B in use order
		vi.setSystemTime(start + 6_000) // A expired (built 6 s ago), B fresh (3 s)
		await index.isReferenced(scopeOf(3), blobHash) // C cached: the sweep runs
		expect(cached(index).has(JSON.stringify(scopeOf(1)))).toBe(false)
		expect(cached(index).has(JSON.stringify(scopeOf(2)))).toBe(true)
		expect(cached(index).has(JSON.stringify(scopeOf(3)))).toBe(true)
	})
})

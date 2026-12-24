import { KoraError, hashBlob, isBlobRef } from '@korajs/core'
import {
	type ScopeMap,
	recordMatchesScopes,
	splitScopeForQuery,
} from '../scopes/server-scope-filter'
import type { ServerStore } from '../store/server-store'
import type { ResolveBlobChunk } from './blob-chunk-relay'

/** How long a scope's referenced-hash set is reused before it is rebuilt. */
export const DEFAULT_BLOB_ACCESS_CACHE_TTL_MS = 5_000
/** Most scope sets kept (least recently used first out): one per distinct download scope. */
const DEFAULT_MAX_SCOPE_SETS = 10_000
/** Most chunk lists remembered from manifests. */
const MAX_KNOWN_MANIFESTS = 10_000
/** Most manifests remembered as unreadable. */
const MAX_FAILED_MANIFESTS = 10_000
/** Most blob owners remembered when the store cannot persist them. */
const MAX_MEMORY_BLOB_OWNERS = 100_000
const HEX_HASH = /^[0-9a-f]{64}$/

/**
 * A manifest a decision depends on could not be read, so nothing is decided. The message says
 * only that: it can reach a device, and what the blob store reported (`cause`) names servers,
 * buckets and paths.
 */
export class BlobManifestUnreadableError extends KoraError {
	constructor(cause: unknown) {
		super(
			"A file's manifest could not be read from the blob store. Try again; the server's log names the manifest.",
			'BLOB_MANIFEST_UNREADABLE',
		)
		this.name = 'BlobManifestUnreadableError'
		;(this as { cause?: unknown }).cause = cause
	}
}

interface ScopeEntry {
	/** Blob and manifest hashes referenced by live records in the scope. */
	direct: Set<string>
	/** Referenced manifests whose chunk lists could not be read: see {@link BlobAccessIndex.isReferenced}. */
	unread: string[]
	builtAtMs: number
	/** The invalidation generations this set was built against. */
	stamp: GenerationStamp
}

interface GenerationStamp {
	global: number
	/** Generation of every blob collection the build scanned. */
	collections: Map<string, number>
}

/** Input to {@link BlobAccessIndex.authorizeReference}. */
export interface BlobReferenceRequest {
	/** The content hash (blob, manifest or chunk) the writer wants to reference. */
	hash: string
	/** The writer's download scope, or undefined for an unscoped writer. */
	scopes: ScopeMap | undefined
	/**
	 * Stable ownership key of the writer: the user id for a signed-in principal, the
	 * node-claim owner for an anonymous device, a `kora:route:` key for a scoped route.
	 */
	owner: string
	/** Hashes the written record already references as stored (unchanged references). */
	alreadyReferenced?: ReadonlySet<string>
}

/**
 * Answers "does a live record inside this download scope reference this blob
 * hash?" for the blob relay (RT-1), and "may this writer reference this hash?" at
 * ingest (RT-11).
 *
 * **A content hash is not a secret.** Hashes of well-known content can be computed
 * by anyone, and they travel in records, manifests and logs. So knowing a hash never
 * grants access: a write may reference a hash only when the writer can already read
 * a record that references it, or has proven possession of the bytes (pushed them).
 * Only in peer-relay mode (no central store, so nothing can be pre-claimed and then
 * read back from the server) may the first writer of a hash nobody references or
 * owns claim it by reference alone.
 *
 * A hash is referenced in a scope when a live (not deleted) record in scope has a
 * blob field whose `BlobRef.manifestHash` (or, for a bare reference without a
 * manifest, `BlobRef.hash`) equals it, or when it is a chunk listed in such a manifest and the chunk is unowned or shares an owner with
 * the manifest (so a crafted manifest listing someone else's chunk hashes exposes
 * nothing). Manifests are read through `resolveBlobChunk` (central store) or learned
 * from manifest bytes verified in transit.
 *
 * Cost: the referenced set of a scope is built by a scoped query over every
 * collection that declares a blob field (O(records in scope with blobs)). It is
 * cached per scope, rebuilt after a write to one of the blob collections it scanned
 * ({@link invalidate}) or after `ttlMs` (writes through another server instance),
 * and concurrent lookups for one scope share a single rebuild (RT-17). A full hash
 * index in the store would make this O(1); this is the interim, correctness-first
 * form.
 */
export class BlobAccessIndex {
	private readonly byScope = new Map<string, ScopeEntry>()
	/**
	 * The cached sets in build order, for expiry: reads reorder `byScope` (least recently used
	 * first), so its order says nothing about age. An entry whose set was evicted or rebuilt
	 * since is skipped when it reaches the front.
	 */
	private expiryOrder: Array<{ key: string; builtAtMs: number }> = []
	private expiryHead = 0
	/** Rebuilds in progress per scope key, shared by concurrent lookups (RT-17). */
	private readonly inflight = new Map<
		string,
		{ promise: Promise<ScopeEntry>; stamp: GenerationStamp }
	>()
	/** manifestHash -> chunk hashes it lists (only from bytes verified against the hash). */
	private readonly manifestChunks = new Map<string, string[]>()
	/**
	 * Manifests whose last read failed, longest ago first. They are read after the others, in
	 * this order, whichever scope asks: a few that stay unreadable never hide a readable one.
	 */
	private readonly failedManifests = new Set<string>()
	/** chunkHash -> manifests listing it. */
	private readonly chunkManifests = new Map<string, Set<string>>()
	/** Ownership fallback for stores without blob-owner persistence. */
	private readonly memoryOwners = new Map<string, Set<string>>()
	private globalGeneration = 0
	private readonly collectionGeneration = new Map<string, number>()

	constructor(
		private readonly store: ServerStore,
		private readonly resolveBlobChunk: ResolveBlobChunk | null,
		private readonly ttlMs: number = DEFAULT_BLOB_ACCESS_CACHE_TTL_MS,
		private readonly maxScopeSets: number = DEFAULT_MAX_SCOPE_SETS,
		private readonly onUnreadableManifest?: (manifestHash: string, error: unknown) => void,
	) {}

	/**
	 * Forget cached scope sets because records changed. With `collections`, only sets
	 * built from those collections are dropped (a write to a collection without blob
	 * fields drops nothing); without, every set is dropped (for example writes made
	 * through another server instance).
	 */
	invalidate(collections?: Iterable<string>): void {
		if (collections === undefined) {
			this.globalGeneration += 1
			this.byScope.clear()
			this.expiryOrder = []
			this.expiryHead = 0
			return
		}
		for (const collection of collections) {
			this.collectionGeneration.set(
				collection,
				(this.collectionGeneration.get(collection) ?? 0) + 1,
			)
		}
		// Sets built from those collections can never be used again: drop them now, not when
		// (if ever) their scope is read again.
		for (const [key, entry] of this.byScope) {
			if (!this.isCurrent(entry.stamp)) this.byScope.delete(key)
		}
	}

	/**
	 * True when a live record inside `scopes` references `hash`.
	 *
	 * Throws when that cannot be told: a manifest a record references could not be read, and
	 * `hash` may be a chunk it lists. The read is tried again on the next question.
	 *
	 * @param scopes - The session's download scope, or undefined for unscoped
	 * @param hash - The requested content hash
	 */
	async isReferenced(scopes: ScopeMap | undefined, hash: string): Promise<boolean> {
		if (!HEX_HASH.test(hash)) return false
		const entry = await this.scopeEntry(scopes)
		if (await this.reachable(entry.direct, hash)) return true
		if (entry.unread.length === 0) return false
		const { unread, failure } = await this.loadManifests(entry.unread)
		entry.unread = unread
		if (await this.reachable(entry.direct, hash)) return true
		if (!failure) return false
		this.onUnreadableManifest?.(failure.hash, failure.error)
		throw new BlobManifestUnreadableError(failure.error)
	}

	private async reachable(direct: ReadonlySet<string>, hash: string): Promise<boolean> {
		if (direct.has(hash)) return true
		const manifests = this.chunkManifests.get(hash)
		if (!manifests) return false
		const candidates = [...manifests].filter((manifest) => direct.has(manifest))
		if (candidates.length === 0) return false
		const owners = await this.ownersOf([hash, ...candidates])
		const chunkOwners = owners.get(hash) ?? []
		// An unowned chunk (peer-to-peer mode, nothing pushed) is trusted through any
		// referenced manifest listing it; an owned one only through a manifest that
		// shares an owner, so a crafted manifest cannot reach someone else's chunk.
		if (chunkOwners.length === 0) return true
		return candidates.some((manifest) =>
			(owners.get(manifest) ?? []).some((owner) => chunkOwners.includes(owner)),
		)
	}

	/**
	 * This index reading and recording through `store` (a store bound to a transaction,
	 * whose connection the original store's reads would wait for), with the same caches.
	 */
	withStore(store: ServerStore): BlobAccessIndex {
		if (store === this.store) return this
		const inflight: BlobAccessIndex['inflight'] = new Map()
		const view: BlobAccessIndex = new Proxy(this, {
			get: (target, property) => {
				if (property === 'store') return store
				// In-flight reads belong to the store that started them: a transaction view
				// must never wait for a read queued on another connection.
				if (property === 'inflight') return inflight
				const value: unknown = Reflect.get(target, property, target)
				return typeof value === 'function'
					? (value as (...args: unknown[]) => unknown).bind(view)
					: value
			},
			set: (target, property, value) => Reflect.set(target, property, value, target),
		})
		return view
	}

	/**
	 * Decide whether a writer may reference `hash` in a blob field (RT-11). Allowed
	 * when the record already referenced it, when a live record inside the writer's
	 * download scope references it, or when the writer owns it (pushed the bytes, or
	 * claimed it first). A hash nobody references or owns yet is claimed by the writer,
	 * atomically, so a later forger cannot; with a central blob store it is refused
	 * instead (RT-25): the writer must push the bytes first.
	 */
	async authorizeReference(request: BlobReferenceRequest): Promise<boolean> {
		const { hash, scopes, owner } = request
		if (!HEX_HASH.test(hash)) return false
		if (request.alreadyReferenced?.has(hash)) return true
		// Owners first: a writer that pushed the bytes needs no manifest read.
		const owners = (await this.ownersOf([hash])).get(hash) ?? []
		if (owners.includes(owner)) return true
		if (await this.isReferenced(scopes, hash)) return true
		if (owners.length > 0) return false
		// With a central store a bare reference never claims a hash (RT-25): the writer
		// must push the bytes first (the client's outbound preparer does), so a guessed
		// hash cannot be pre-claimed to read content another tenant uploads later, and
		// the answer is the same whether or not someone else holds the content. Nobody else's
		// records are looked at: a file of theirs that cannot be read is not this writer's.
		if (this.resolveBlobChunk) return false
		if (scopes !== undefined && (await this.isReferenced(undefined, hash))) return false
		return this.claim(hash, owner)
	}

	/** True when `owner` pushed (or first claimed) the bytes behind `hash`. */
	async isOwnedBy(hash: string, owner: string): Promise<boolean> {
		if (!HEX_HASH.test(hash)) return false
		const owners = (await this.ownersOf([hash])).get(hash) ?? []
		return owners.includes(owner)
	}

	/**
	 * Record that `owner` pushed bytes verified to hash to `hash` (proof of
	 * possession), and learn the chunk list when the bytes are a manifest.
	 */
	async recordPush(hash: string, bytes: Uint8Array, owner: string): Promise<void> {
		await this.addOwner(hash, owner)
		this.observeVerifiedBytes(hash, bytes)
	}

	/**
	 * When `bytes` are a manifest, true only if the pusher may reference every chunk
	 * it lists (the same rule as {@link authorizeReference}); true for non-manifest
	 * bytes. A manifest listing someone else's chunks is refused before it is stored.
	 */
	async authorizeManifestPush(
		bytes: Uint8Array,
		scopes: ScopeMap | undefined,
		owner: string,
	): Promise<boolean> {
		const chunks = parseManifestChunks(bytes)
		if (!chunks) return true
		for (const chunk of new Set(chunks)) {
			if (!(await this.authorizeReference({ hash: chunk, scopes, owner }))) return false
		}
		return true
	}

	/**
	 * Learn a manifest's chunk list from bytes already verified to hash to `hash`.
	 * Bytes that are not a manifest are ignored. Unowned chunks of an owned manifest
	 * are claimed for the manifest's owner, so a manifest crafted later cannot adopt
	 * them.
	 */
	observeVerifiedBytes(hash: string, bytes: Uint8Array): void {
		if (this.manifestChunks.has(hash)) return
		const chunks = parseManifestChunks(bytes)
		if (!chunks) return
		this.rememberManifest(hash, chunks)
		void this.claimChunksForManifestOwner(hash, chunks).catch(() => {
			// Best effort: an unowned chunk stays reachable only through manifests in scope.
		})
	}

	private async claimChunksForManifestOwner(manifest: string, chunks: string[]): Promise<void> {
		const manifestOwners = (await this.ownersOf([manifest])).get(manifest) ?? []
		const first = manifestOwners[0]
		if (first === undefined) return
		const owners = await this.ownersOf(chunks)
		for (const chunk of new Set(chunks)) {
			if ((owners.get(chunk) ?? []).length === 0) await this.claim(chunk, first)
		}
	}

	private currentStamp(collections: string[]): GenerationStamp {
		return {
			global: this.globalGeneration,
			collections: new Map(collections.map((c) => [c, this.collectionGeneration.get(c) ?? 0])),
		}
	}

	private isCurrent(stamp: GenerationStamp): boolean {
		if (stamp.global !== this.globalGeneration) return false
		for (const [collection, generation] of stamp.collections) {
			if ((this.collectionGeneration.get(collection) ?? 0) !== generation) return false
		}
		return true
	}

	private blobCollections(
		scopes: ScopeMap | undefined,
	): Array<{ collection: string; fields: string[] }> {
		const schema = this.store.getSchema()
		const result: Array<{ collection: string; fields: string[] }> = []
		for (const [collection, definition] of Object.entries(schema?.collections ?? {})) {
			const fields = Object.entries(definition.fields)
				.filter(([, field]) => field.kind === 'blob')
				.map(([name]) => name)
			if (fields.length === 0) continue
			if (scopes && !scopes[collection]) continue
			result.push({ collection, fields })
		}
		return result
	}

	private async scopeEntry(scopes: ScopeMap | undefined): Promise<ScopeEntry> {
		const partitionKey = scopes ? stableKey(scopes) : '*'
		const collections = this.blobCollections(scopes)
		const cached = this.byScope.get(partitionKey)
		if (cached) {
			if (this.isCurrent(cached.stamp) && Date.now() - cached.builtAtMs < this.ttlMs) {
				// Most recently used last: the cap evicts from the front.
				this.byScope.delete(partitionKey)
				this.byScope.set(partitionKey, cached)
				return cached
			}
			this.byScope.delete(partitionKey)
		}
		const running = this.inflight.get(partitionKey)
		if (running && this.isCurrent(running.stamp)) return running.promise

		const stamp = this.currentStamp(collections.map((c) => c.collection))
		const promise = this.build(scopes, collections).then(({ direct, unread }) => ({
			direct,
			unread,
			builtAtMs: Date.now(),
			stamp,
		}))
		const building = { promise, stamp }
		this.inflight.set(partitionKey, building)
		try {
			const entry = await promise
			// Only cache a set nothing invalidated while it was being built.
			if (this.isCurrent(stamp)) this.remember(partitionKey, entry)
			return entry
		} finally {
			if (this.inflight.get(partitionKey) === building) this.inflight.delete(partitionKey)
		}
	}

	/**
	 * Cache a scope set: expired sets are swept first (a departed user's scope is never read
	 * again), then the least recently used go past the cap.
	 */
	private remember(key: string, entry: ScopeEntry): void {
		// Oldest built first, until a set still within its time: as much work as there is to
		// drop. A queued set that was evicted or rebuilt meanwhile is only skipped.
		const now = Date.now()
		while (this.expiryHead < this.expiryOrder.length) {
			const oldest = this.expiryOrder[this.expiryHead]
			if (oldest === undefined || now - oldest.builtAtMs < this.ttlMs) break
			this.expiryHead++
			if (this.byScope.get(oldest.key)?.builtAtMs === oldest.builtAtMs) {
				this.byScope.delete(oldest.key)
			}
		}
		this.byScope.delete(key)
		this.byScope.set(key, entry)
		this.expiryOrder.push({ key, builtAtMs: entry.builtAtMs })
		// Skipped entries pile up at the front: drop them, and rebuild from the cache when the
		// queue holds far more than it (sets evicted by the cap stay queued until they expire).
		if (this.expiryHead > 1024 && this.expiryHead * 2 > this.expiryOrder.length) {
			this.expiryOrder = this.expiryOrder.slice(this.expiryHead)
			this.expiryHead = 0
		}
		if (this.expiryOrder.length - this.expiryHead > 4 * this.maxScopeSets + 1024) {
			this.expiryOrder = [...this.byScope]
				.map(([other, cached]) => ({ key: other, builtAtMs: cached.builtAtMs }))
				.sort((a, b) => a.builtAtMs - b.builtAtMs)
			this.expiryHead = 0
		}
		while (this.byScope.size > this.maxScopeSets) {
			const oldest = this.byScope.keys().next().value
			if (oldest === undefined) break
			this.byScope.delete(oldest)
		}
	}

	private async build(
		scopes: ScopeMap | undefined,
		collections: Array<{ collection: string; fields: string[] }>,
	): Promise<{ direct: Set<string>; unread: string[] }> {
		const direct = new Set<string>()
		const manifests: string[] = []
		for (const { collection, fields } of collections) {
			const collectionScope = scopes ? (scopes[collection] ?? {}) : {}
			const { equality } = splitScopeForQuery(collectionScope)
			const rows = await this.store.queryCollection(collection, { where: equality })
			for (const row of rows) {
				if (row._deleted === 1 || row._deleted === true) continue
				if (scopes && !recordMatchesScopes(collection, row, scopes)) continue
				for (const field of fields) {
					const ref = asBlobRef(row[field])
					if (!ref) continue
					for (const hash of referencedHashes(ref)) direct.add(hash)
					if (ref.manifestHash) manifests.push(ref.manifestHash)
				}
			}
		}
		const { unread } = await this.loadManifests(manifests)
		return { direct, unread }
	}

	/**
	 * Read unknown manifests from the central store, verifying them against their hash.
	 * Stops at the first read that fails: when the store is down, the others would fail as well,
	 * one timeout each. Those that failed before are read last (see `failedManifests`). Returns
	 * what is left to read (not what the store does not hold).
	 */
	private async loadManifests(
		manifestHashes: string[],
	): Promise<{ unread: string[]; failure?: { hash: string; error: unknown } }> {
		if (!this.resolveBlobChunk) return { unread: [] }
		const wanted = new Set(manifestHashes.filter((hash) => !this.manifestChunks.has(hash)))
		const order = [
			...[...wanted].filter((hash) => !this.failedManifests.has(hash)),
			...[...this.failedManifests].filter((hash) => wanted.has(hash)),
		]
		for (const [index, manifestHash] of order.entries()) {
			let bytes: Uint8Array | null = null
			try {
				bytes = await this.resolveBlobChunk(manifestHash)
			} catch (error) {
				this.rememberFailed(manifestHash)
				return { unread: order.slice(index), failure: { hash: manifestHash, error } }
			}
			this.failedManifests.delete(manifestHash)
			if (bytes === null) continue
			if ((await hashBlob(bytes)) !== manifestHash) continue
			this.observeVerifiedBytes(manifestHash, bytes)
		}
		return { unread: [] }
	}

	/** Behind the others that failed; past the cap, the one that failed longest ago is forgotten. */
	private rememberFailed(manifestHash: string): void {
		this.failedManifests.delete(manifestHash)
		this.failedManifests.add(manifestHash)
		if (this.failedManifests.size <= MAX_FAILED_MANIFESTS) return
		const oldest = this.failedManifests.values().next().value
		if (oldest !== undefined) this.failedManifests.delete(oldest)
	}

	private async ownersOf(hashes: string[]): Promise<Map<string, string[]>> {
		if (this.store.getBlobOwners) return this.store.getBlobOwners(hashes)
		const result = new Map<string, string[]>()
		for (const hash of hashes) result.set(hash, [...(this.memoryOwners.get(hash) ?? [])])
		return result
	}

	private async addOwner(hash: string, owner: string): Promise<void> {
		if (this.store.recordBlobOwner) {
			await this.store.recordBlobOwner(hash, owner)
			return
		}
		this.rememberMemoryOwner(hash, owner)
	}

	private async claim(hash: string, owner: string): Promise<boolean> {
		if (this.store.claimBlobIfUnowned) return this.store.claimBlobIfUnowned(hash, owner)
		const owners = this.memoryOwners.get(hash)
		if (owners && owners.size > 0) return owners.has(owner)
		this.rememberMemoryOwner(hash, owner)
		return true
	}

	private rememberMemoryOwner(hash: string, owner: string): void {
		let owners = this.memoryOwners.get(hash)
		if (!owners) {
			if (this.memoryOwners.size >= MAX_MEMORY_BLOB_OWNERS) {
				const oldest = this.memoryOwners.keys().next().value
				if (oldest !== undefined) this.memoryOwners.delete(oldest)
			}
			owners = new Set()
			this.memoryOwners.set(hash, owners)
		}
		owners.add(owner)
	}

	private rememberManifest(manifestHash: string, chunks: string[]): void {
		if (this.manifestChunks.size >= MAX_KNOWN_MANIFESTS) {
			const oldest = this.manifestChunks.keys().next().value
			if (oldest !== undefined) this.forgetManifest(oldest)
		}
		this.manifestChunks.set(manifestHash, chunks)
		for (const chunk of chunks) {
			let owners = this.chunkManifests.get(chunk)
			if (!owners) {
				owners = new Set()
				this.chunkManifests.set(chunk, owners)
			}
			owners.add(manifestHash)
		}
	}

	private forgetManifest(manifestHash: string): void {
		for (const chunk of this.manifestChunks.get(manifestHash) ?? []) {
			const owners = this.chunkManifests.get(chunk)
			owners?.delete(manifestHash)
			if (owners && owners.size === 0) this.chunkManifests.delete(chunk)
		}
		this.manifestChunks.delete(manifestHash)
	}
}

/** Deterministic key for a scope map (sorted keys at every level). */
function stableKey(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`
	if (value && typeof value === 'object') {
		const record = value as Record<string, unknown>
		return `{${Object.keys(record)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${stableKey(record[key])}`)
			.join(',')}}`
	}
	return JSON.stringify(value) ?? 'undefined'
}

/**
 * The content hashes a blob reference makes readable. A reference with a manifest
 * is read through the manifest (then its chunks), never by the whole-blob hash, so
 * only `manifestHash` counts: the whole-blob `hash` cannot be verified against the
 * manifest without reassembling every chunk, and must not act as a capability for
 * whatever content hashes to it. A bare reference (no manifest) is read by `hash`.
 *
 * @param ref - A blob reference
 * @returns The hashes a reader of the reference may request
 */
export function referencedHashes(ref: { hash: string; manifestHash?: string }): string[] {
	return ref.manifestHash ? [ref.manifestHash] : [ref.hash]
}

/**
 * The blob reference a field value holds (a `BlobRef`, or its JSON string as some
 * stores keep it), or null.
 */
export function asBlobRef(value: unknown): { hash: string; manifestHash?: string } | null {
	let candidate = value
	if (typeof candidate === 'string') {
		try {
			candidate = JSON.parse(candidate)
		} catch {
			return null
		}
	}
	return isBlobRef(candidate) ? candidate : null
}

/** The chunk hashes of a canonical blob manifest, or null when the bytes are not one. */
export function parseManifestChunks(bytes: Uint8Array): string[] | null {
	if (bytes.byteLength > 4 * 1024 * 1024) return null
	let parsed: unknown
	try {
		parsed = JSON.parse(new TextDecoder().decode(bytes))
	} catch {
		return null
	}
	if (typeof parsed !== 'object' || parsed === null) return null
	const chunkHashes = (parsed as { chunkHashes?: unknown }).chunkHashes
	if (!Array.isArray(chunkHashes)) return null
	if (!chunkHashes.every((h): h is string => typeof h === 'string' && HEX_HASH.test(h))) return null
	return chunkHashes
}

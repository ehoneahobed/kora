import { KoraError } from '@korajs/core'
import { STORE_IDENTITY, type ServerStore, storeIdentity } from '../store/server-store'

/** What a call through an ended lease gets. */
export class RuntimeClosedError extends KoraError {
	constructor(readonly method: string) {
		super(`The runtime using this store was closed; ${method}() was not run.`, 'RUNTIME_CLOSED', {
			method,
			fix: 'Open the runtime again, or call the store directly.',
		})
		this.name = 'RuntimeClosedError'
	}
}

/** One runtime's use of a store it did not open: it can be ended without closing the store. */
export interface StoreLease {
	/** The store as the runtime sees it. */
	readonly store: ServerStore
	/**
	 * End the lease: from now on nothing the runtime still has under way reaches the store.
	 * Resolves once calls already made have settled, or after `timeoutMs`.
	 *
	 * @returns How many calls were still running then
	 */
	end(timeoutMs: number): Promise<number>
}

/**
 * Methods that answer from memory and return a value, not a promise. They stay available after
 * the lease ends: they touch no database, and a caller could not handle a rejection.
 */
const IN_MEMORY: ReadonlySet<PropertyKey> = new Set([
	'getNodeId',
	'getSchema',
	'getVersionVector',
	'getOperationTransforms',
	'getAuthoritativeNodeIds',
	'getRevokedAuthoritativeNodeIds',
	'getEverAuthoritativeNodeIds',
	'isAccessIndexReady',
	'accessIndexGeneration',
	'getDeliveryPartitionPlan',
	'reserveSequenceNumber',
])

/** Methods that only start work and return nothing: after the lease they do nothing. */
const STARTS_WORK: ReadonlySet<PropertyKey> = new Set(['requestLiveViewRebuild'])

/**
 * Lend `store` to a runtime. The caller keeps the store (and closes it): when the runtime is
 * closed, work it left behind, a timer or a session's last read, must not reach a store whose
 * pool the caller is about to end, or that another runtime has opened since.
 */
export function leaseStore(store: ServerStore): StoreLease {
	let ended = false
	let running = 0
	let idle: (() => void) | null = null
	const methods = new Map<PropertyKey, { readonly of: unknown; readonly method: unknown }>()

	const settled = (): void => {
		running -= 1
		if (running === 0) idle?.()
	}

	const view = new Proxy(store, {
		get(target, property) {
			// State kept per store (the server node's clock, its sequence numbers) is the store's
			// own, so a runtime opened again on the same store goes on from it.
			if (property === STORE_IDENTITY) return storeIdentity(target)
			const value: unknown = Reflect.get(target, property, target)
			if (typeof value !== 'function') return value
			const known = methods.get(property)
			if (known?.of === value) return known.method
			const call = value as (...args: unknown[]) => unknown
			const method = (...args: unknown[]): unknown => {
				if (ended && !IN_MEMORY.has(property)) {
					if (STARTS_WORK.has(property)) return undefined
					return Promise.reject(new RuntimeClosedError(String(property)))
				}
				const result = call.apply(target, args)
				if (result instanceof Promise) {
					running += 1
					result.then(settled, settled)
				}
				return result
			}
			methods.set(property, { of: value, method })
			return method
		},
	})

	return {
		store: view,
		async end(timeoutMs) {
			ended = true
			if (running === 0) return 0
			let timer: ReturnType<typeof setTimeout> | undefined
			await Promise.race([
				new Promise<void>((resolve) => {
					idle = resolve
				}),
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, timeoutMs)
				}),
			])
			clearTimeout(timer)
			return running
		},
	}
}

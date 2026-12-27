/**
 * What a device does once a server's history was replaced (its `historyEpoch` changed): find
 * the operations the replacement lost, and send them back.
 *
 * A device's log holds every operation it wrote or received, so it is the only copy of what
 * the server lost, including the operations of devices that are gone. The device names what the
 * server once stored, the server answers which it lacks, and those go back under their original
 * ids and authors, oldest first, so a record is never sent after something that depends on it.
 *
 * Writes that were never uploaded are not looked at here: they are uploaded as always.
 */
import type { Operation, VersionVector } from '@korajs/core'
import { HybridLogicalClock, isAuthoritativeNodeId } from '@korajs/core'
import { MAX_HISTORY_OFFER_IDS } from '../protocol/messages'
import type { UnrecoveredOperation } from '../types'

/** The prefix of node ids that belong to Kora itself. */
const RESERVED_NODE_PREFIX = 'kora:'

/** What the recovery needs from the engine. */
export interface HistoryRecoveryPort {
	/** The device's own version vector. */
	readonly vector: VersionVector
	/**
	 * For each node this database wrote under, the sequence up to which the replaced history
	 * had stored its operations. A node absent here is another device's: all of it was stored.
	 */
	readonly ownThrough: ReadonlyMap<string, number>
	/** The node this session uploads as. */
	readonly sessionNodeId: string
	/** Explicit server node ids; `kora:server:` ones are known by their prefix. */
	readonly authoritativeNodeIds: ReadonlySet<string>
	/** Whether the server takes back operations this session's node did not write. */
	readonly acceptsOthers: boolean
	/** Other devices' operations can't be sent back: the server can't check a sealed id. */
	readonly encrypted: boolean
	readonly batchSize: number
	/**
	 * The node's next operations above a sequence and up to another, in sequence order: about
	 * `limit`, every one of the last sequence included. Empty when there are none.
	 */
	readAfter(nodeId: string, after: number, through: number, limit: number): Promise<Operation[]>
	/** Of these ids, the ones the server refused for good before. */
	findRefused(operationIds: string[]): Promise<Set<string>>
	/** Whether this device may upload the operation. */
	mayUpload(op: Operation): Promise<boolean>
	/** The ids of those of these (at most {@link MAX_HISTORY_OFFER_IDS}) the server lacks. */
	askMissing(operations: Operation[]): Promise<string[]>
	/** Sends one batch and waits for the server to finish with it. Returns the ids it refused. */
	send(operations: Operation[]): Promise<ReadonlySet<string>>
}

/** Why a lost operation was not sent back as it is. */
type NotSentReason = Exclude<UnrecoveredOperation['reason'], 'counts-twice'>

export interface HistoryRecoveryOutcome {
	/** Operations sent back that the server now holds. */
	resupplied: number
	/** Operations sent back that the server refused for good. */
	refused: number
	/** Operations the server put off (a retriable refusal). Zero when the recovery is complete. */
	postponed: number
	/** Operations the server lost that this device holds but can't send back. */
	unrecovered: Array<UnrecoveredOperation & { readonly reason: NotSentReason }>
	/**
	 * By node this database wrote under, the lowest sequence the server lost and did not take
	 * back here. The ordinary upload of that node takes it from there.
	 */
	ownMissingFrom: ReadonlyMap<string, number>
}

export async function recoverLostHistory(
	port: HistoryRecoveryPort,
): Promise<HistoryRecoveryOutcome> {
	const { lost, notSent } = await findLostOperations(port)
	lost.sort((a, b) => HybridLogicalClock.compare(a.timestamp, b.timestamp))

	const refused = new Set<string>()
	let pending = lost
	while (pending.length > 0) {
		for (let start = 0; start < pending.length; start += port.batchSize) {
			for (const id of await port.send(pending.slice(start, start + port.batchSize)))
				refused.add(id)
		}
		const missing = await askInChunks(
			port,
			pending.filter((op) => !refused.has(op.id)),
		)
		// Every round must store or settle something; otherwise the server is putting it off.
		if (missing.length === pending.length) break
		pending = missing
	}

	const ownMissingFrom = new Map<string, number>()
	const absent = [
		...pending,
		...lost.filter((op) => refused.has(op.id)),
		...notSent.map(({ op }) => op),
	]
	for (const { nodeId, sequenceNumber } of absent) {
		if (nodeId !== port.sessionNodeId && !port.ownThrough.has(nodeId)) continue
		ownMissingFrom.set(
			nodeId,
			Math.min(ownMissingFrom.get(nodeId) ?? sequenceNumber, sequenceNumber),
		)
	}
	return {
		resupplied: lost.length - pending.length - refused.size,
		refused: refused.size,
		postponed: pending.length,
		// The session node's own go through the ordinary upload, which records why they can't.
		unrecovered: notSent
			.filter(({ op }) => op.nodeId !== port.sessionNodeId)
			.map(({ op, reason }) => ({
				operationId: op.id,
				nodeId: op.nodeId,
				collection: op.collection,
				recordId: op.recordId,
				reason,
			})),
		ownMissingFrom,
	}
}

async function findLostOperations(port: HistoryRecoveryPort): Promise<{
	lost: Operation[]
	notSent: Array<{ op: Operation; reason: NotSentReason }>
}> {
	const missing: Operation[] = []
	let waiting: Operation[] = []
	for (const [nodeId, localThrough] of port.vector) {
		// Scope entries and the like are made for one device and never stored on the server.
		if (nodeId.startsWith(RESERVED_NODE_PREFIX) && !writtenByServer(port, nodeId)) continue
		const through = Math.min(localThrough, port.ownThrough.get(nodeId) ?? localThrough)
		// From one operation in the log to the next: sequence numbers may have any gap.
		let after = 0
		while (after < through) {
			const page = await port.readAfter(nodeId, after, through, MAX_HISTORY_OFFER_IDS)
			const last = page[page.length - 1]
			if (last === undefined) break
			after = last.sequenceNumber
			const refusedBefore = await port.findRefused(page.map((op) => op.id))
			waiting.push(...page.filter((op) => !refusedBefore.has(op.id)))
			while (waiting.length >= MAX_HISTORY_OFFER_IDS) {
				missing.push(...(await askInChunks(port, waiting.slice(0, MAX_HISTORY_OFFER_IDS))))
				waiting = waiting.slice(MAX_HISTORY_OFFER_IDS)
			}
			// A long log must not hold up the app while it is read.
			await new Promise<void>((resolve) => setTimeout(resolve, 0))
		}
	}
	missing.push(...(await askInChunks(port, waiting)))

	const lost: Operation[] = []
	const notSent: Array<{ op: Operation; reason: NotSentReason }> = []
	for (const op of missing) {
		const reason = await whyNotSent(port, op)
		if (reason === null) lost.push(op)
		else notSent.push({ op, reason })
	}
	return { lost, notSent }
}

function writtenByServer(port: HistoryRecoveryPort, nodeId: string): boolean {
	return isAuthoritativeNodeId(nodeId, port.authoritativeNodeIds)
}

async function whyNotSent(port: HistoryRecoveryPort, op: Operation): Promise<NotSentReason | null> {
	if (writtenByServer(port, op.nodeId)) return 'server-authored'
	if (!port.acceptsOthers && op.nodeId !== port.sessionNodeId) return 'author-only'
	if (port.encrypted && op.nodeId !== port.sessionNodeId) return 'encrypted'
	return (await port.mayUpload(op)) ? null : 'out-of-scope'
}

/** The operations the server lacks, in the order given. A sequence may hold two (legacy pairs). */
async function askInChunks(
	port: HistoryRecoveryPort,
	operations: Operation[],
): Promise<Operation[]> {
	const missing = new Set<string>()
	for (let start = 0; start < operations.length; start += MAX_HISTORY_OFFER_IDS) {
		const chunk = operations.slice(start, start + MAX_HISTORY_OFFER_IDS)
		for (const id of await port.askMissing(chunk)) missing.add(id)
	}
	return operations.filter((op) => missing.has(op.id))
}

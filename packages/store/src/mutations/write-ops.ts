import type { AtomicOp, CollectionDefinition, FoldState, Operation } from '@korajs/core'
import {
	DEFAULT_MAX_OPERATION_BYTES,
	KoraError,
	OperationTooLargeError,
	createOperation,
	generateUUIDv7,
	measureOperationBytes,
	quoteIdent,
	validateRecord,
} from '@korajs/core'
import { RecordNotFoundError, StampedFieldError } from '../errors'
import { activePhaseTimers } from '../instrumentation/phase-timers'
import { stampFieldVersions } from '../lww/field-versions'
import { serializeRowVersion } from '../lww/row-version'
import { buildInsertQuery, buildSoftDeleteQuery, buildUpdateQuery } from '../query/sql-builder'
import { encodeRichtextFieldsForOpData } from '../serialization/op-data-encoding'
import { deserializeRecord, serializeOperation, serializeRecord } from '../serialization/serializer'
import { validateUpdateStateMachine } from '../state-machine/state-validator'
import { parseStamp } from '../store/clock-floor'
import { carriesDeviceTime } from '../store/device-time'
import type { CollectionRecord, RawCollectionRow } from '../types'
import { toAtRestWriteData } from './secret-write'
import { withoutUnchangedFields } from './unchanged-fields'
import type { WriteEnv, WriteScope } from './write-context'
import {
	type PreparedInsert,
	insertOperationData,
	patchForUpdate,
	recordForInsert,
	tombstone,
} from './write-shapes'

export type { PreparedInsert }

/*
 * THE local write path (W6). Every local operation — a single-record write, each
 * entry of an `app.transaction` / `app.mutation` commit, and every referential
 * cascade — is built and persisted by the functions in this file, inside the
 * storage transaction that commits it:
 *
 * 1. the current row is read through the transaction handle, so validation
 *    (existence, state machine) and atomic ops resolve against committed state;
 * 2. the sequence number comes from the transaction's SequenceBlock (reserved
 *    with UPSERT ... RETURNING on `_kora_version_vector` inside the transaction,
 *    end persisted before commit); transactions are serialized, so the numbers of
 *    one commit form one contiguous block and two commits can never share one;
 * 3. the operation is built only AFTER its sequence number is reserved, and is
 *    never re-stamped (protocol v2 hashes the sequence number into the id);
 * 4. the row is written with per-field version stamps and the operation row is
 *    appended, in the same transaction.
 */

/**
 * Validate insert data, fill auto fields and transform secrets. Pure with
 * respect to storage, so `app.transaction` can do it when the developer calls
 * `insert` (returning the new id immediately) and write it at commit.
 */
export async function prepareInsert(
	env: WriteEnv,
	collection: string,
	data: Record<string, unknown>,
	fixed?: { recordId?: string | undefined; at?: number | undefined },
): Promise<PreparedInsert> {
	const definition = requireDefinition(env, collection)
	const validated = validateRecord(collection, definition, data, 'insert')
	const now = fixed?.at ?? Date.now()
	for (const [fieldName, descriptor] of Object.entries(definition.fields)) {
		if (descriptor.auto && descriptor.kind === 'timestamp') {
			validated[fieldName] = now
		}
		if (descriptor.stamp === 'userId') stampUserField(env, collection, fieldName, validated)
	}
	// Secret fields reach their at-rest form BEFORE the operation is built, so
	// plaintext never enters the op log, the row, or the wire (STORE-4).
	const writeData = await toAtRestWriteData(validated, definition, env.secretKeyProvider)
	return {
		collection,
		recordId: fixed?.recordId ?? generateUUIDv7(),
		data: writeData,
		...(fixed?.recordId !== undefined ? { recordIdGiven: true } : {}),
	}
}

/**
 * Fill a `stamp('userId')` field with the signed-in user, as the server requires: the
 * server refuses an insert whose stamped field is missing or names another user.
 * Refusing here keeps the write from being made at all, rather than refused on upload.
 */
function stampUserField(
	env: WriteEnv,
	collection: string,
	fieldName: string,
	values: Record<string, unknown>,
): void {
	const user = env.signedInUser?.() ?? null
	const given = values[fieldName]
	if (user === null) {
		if (typeof given === 'string') return
		throw new StampedFieldError(
			`"${collection}.${fieldName}" is stamped with the signed-in user, but Kora does not know who is signed in. Configure sync with an authClient (or a principal) so the app knows the user before writing, or pass "${fieldName}" yourself.`,
			'STAMP_USER_UNKNOWN',
			{ collection, field: fieldName },
		)
	}
	if (given !== undefined && given !== null && given !== user) {
		throw new StampedFieldError(
			`"${collection}.${fieldName}" is stamped with the signed-in user ("${user}"); an insert cannot set it to "${String(given)}". Leave it out and Kora fills it.`,
			'STAMP_MISMATCH',
			{ collection, field: fieldName, user },
		)
	}
	values[fieldName] = user
}

/** Result of writing one local operation. */
export interface WriteResult {
	/** The operation, or null when the write turned out to be a no-op. */
	readonly operation: Operation | null
	/** The record as stored after the write. */
	readonly record: CollectionRecord
	/** Operations created as side effects (referential cascades), in creation order. */
	readonly sideEffects: Operation[]
	/**
	 * An update's record fold state as the merge read it, before the operation (record fold
	 * only). The overlay re-predicts an array write from it when it checks the commit.
	 */
	readonly priorFoldState?: FoldState
}

/**
 * Write a prepared insert inside `scope.tx`.
 */
export async function writeInsertInTx(
	env: WriteEnv,
	scope: WriteScope,
	insert: PreparedInsert,
	extraCausalDeps: readonly string[] = [],
): Promise<WriteResult> {
	const definition = requireDefinition(env, insert.collection)
	const operation = await buildLocalOperation(env, scope, {
		type: 'insert',
		collection: insert.collection,
		recordId: insert.recordId,
		data: insertOperationData(insert, definition),
		previousData: null,
		extraCausalDeps,
		recordVersion: insert.recordIdGiven ? await readRowVersion(scope, insert) : null,
	})

	if (env.fold) {
		// Append, then merge: the row is the materialization of the record's state.
		await appendOperationRow(scope, operation)
		await env.fold.applyInTx(scope.tx, operation, 'local')
	} else {
		const serialized = serializeRecord(insert.data, definition.fields)
		const version = serializeRowVersion(operation.timestamp)
		const row: Record<string, unknown> = {
			id: insert.recordId,
			...serialized,
			_created_at: operation.timestamp.wallTime,
			_updated_at: operation.timestamp.wallTime,
			_version: version,
			// Every inserted field is stamped with this operation's version, so later
			// per-field LWW compares against a real writer, not the row fallback.
			_field_versions: stampFieldVersions(null, Object.keys(serialized), version),
		}
		const rowInsert = buildInsertQuery(insert.collection, row)
		await scope.tx.execute(rowInsert.sql, rowInsert.params)
		await appendOperationRow(scope, operation)
	}

	return {
		operation,
		record: recordForInsert(insert, definition, operation.timestamp.wallTime),
		sideEffects: [],
	}
}

/**
 * Write a local update inside `scope.tx`.
 *
 * `data` must already be schema-validated (it may contain atomic op descriptors).
 * The state machine, atomic ops and `previousData` are all resolved against the
 * row read through the transaction, so concurrent writers serialize correctly
 * (STORE-9, NEW-STORE-2).
 */
export async function writeUpdateInTx(
	env: WriteEnv,
	scope: WriteScope,
	collection: string,
	id: string,
	data: Record<string, unknown>,
	extraCausalDeps: readonly string[] = [],
): Promise<WriteResult> {
	const definition = requireDefinition(env, collection)
	const currentRow = await readLiveRow(scope, collection, id)
	if (!currentRow) {
		throw new RecordNotFoundError(collection, id)
	}
	const currentRecord = deserializeRecord(currentRow, definition.fields)
	const allowed = withoutUnchangedFields(
		definition,
		currentRecord,
		validateUpdateStateMachine(collection, id, definition, currentRecord, data),
	)
	if (Object.keys(allowed).length === 0) {
		return { operation: null, record: currentRecord, sideEffects: [] }
	}

	const { previousData, resolved, atomicOps } = patchForUpdate(
		collection,
		definition,
		currentRecord,
		allowed,
	)
	// previousData already holds the stored (at-rest) values, so only the new
	// values need the secret transform.
	const writeData = await toAtRestWriteData(resolved, definition, env.secretKeyProvider)

	const operation = await buildLocalOperation(env, scope, {
		type: 'update',
		collection,
		recordId: id,
		data: encodeRichtextFieldsForOpData(writeData, definition.fields),
		previousData: encodeRichtextFieldsForOpData(previousData, definition.fields),
		extraCausalDeps,
		recordVersion: currentRow._version,
		...(Object.keys(atomicOps).length > 0 ? { atomicOps } : {}),
	})

	let priorFoldState: FoldState | undefined
	if (env.fold) {
		await appendOperationRow(scope, operation)
		priorFoldState = (await env.fold.applyInTx(scope.tx, operation, 'local')).priorState
	} else {
		const serializedChanges = serializeRecord(writeData, definition.fields)
		const version = serializeRowVersion(operation.timestamp)
		// A local edit is the newest writer of every field it touches (the HLC is past
		// every timestamp this device has seen), so each changed field gets its stamp.
		const rowUpdate = buildUpdateQuery(collection, id, {
			...serializedChanges,
			_updated_at: operation.timestamp.wallTime,
			_version: version,
			_field_versions: stampFieldVersions(
				currentRow._field_versions,
				Object.keys(serializedChanges),
				version,
			),
		})
		await scope.tx.execute(rowUpdate.sql, rowUpdate.params)
		await appendOperationRow(scope, operation)
	}

	const updatedRow = await readLiveRow(scope, collection, id)
	if (!updatedRow) {
		throw new RecordNotFoundError(collection, id)
	}
	return {
		operation,
		record: deserializeRecord(updatedRow, definition.fields),
		sideEffects: [],
		...(priorFoldState ? { priorFoldState } : {}),
	}
}

/** Options for {@link writeDeleteInTx}. */
export interface WriteDeleteOptions {
	/** Skip referential checks and cascades (the caller already applied them). */
	readonly skipReferentialEnforcement?: boolean
	/** Explicit causal parents (e.g. the delete that caused this cascade). */
	readonly extraCausalDeps?: readonly string[]
}

/**
 * Soft-delete a record inside `scope.tx`, then apply the schema's referential
 * policies (cascade, set-null, restrict) in the same transaction. Cascaded
 * operations are built through this same write path, after the parent, so their
 * sequence numbers follow the parent's in the commit's block (STORE-2).
 */
export async function writeDeleteInTx(
	env: WriteEnv,
	scope: WriteScope,
	collection: string,
	id: string,
	options: WriteDeleteOptions = {},
): Promise<WriteResult> {
	const definition = requireDefinition(env, collection)
	const currentRow = await readLiveRow(scope, collection, id)
	if (!currentRow) {
		throw new RecordNotFoundError(collection, id)
	}
	const operation = await buildLocalOperation(env, scope, {
		type: 'delete',
		collection,
		recordId: id,
		data: null,
		previousData: null,
		extraCausalDeps: options.extraCausalDeps ?? [],
		recordVersion: currentRow._version,
	})

	if (!options.skipReferentialEnforcement && env.beforeLocalDelete) {
		// A public hook: it gets a transaction where `await tx.execute(...)` still means
		// the statement ran, so a handler that catches an expected failure and carries on
		// keeps working (a buffered failure would surface later and abort the delete).
		await env.beforeLocalDelete(operation, scope.immediateTx)
	}

	// The row is tombstoned BEFORE side effects run, so a reference cycle
	// (self-referencing or mutually-referencing records) cannot cascade back
	// into this record.
	if (env.fold) {
		await appendOperationRow(scope, operation)
		await env.fold.applyInTx(scope.tx, operation, 'local')
	} else {
		const version = serializeRowVersion(operation.timestamp)
		const softDelete = buildSoftDeleteQuery(collection, id, operation.timestamp.wallTime, version)
		await scope.tx.execute(softDelete.sql, softDelete.params)
		await appendOperationRow(scope, operation)
	}

	const sideEffects: Operation[] = []
	if (!options.skipReferentialEnforcement && env.relationEnforcer) {
		const result = await env.relationEnforcer.enforceDelete(
			collection,
			id,
			scope,
			env,
			operation.id,
		)
		sideEffects.push(...result.operations)
	}

	return {
		operation,
		record: tombstone(definition, currentRow),
		sideEffects,
	}
}

interface LocalOperationInput {
	type: Operation['type']
	collection: string
	recordId: string
	data: Record<string, unknown> | null
	previousData: Record<string, unknown> | null
	extraCausalDeps: readonly string[]
	/**
	 * `_version` of the record as the transaction read it: the newest write the record's
	 * state holds. The operation must sort after it, or the change it makes to what the
	 * user saw would lose to the very value it replaces.
	 */
	recordVersion: unknown
	atomicOps?: Record<string, AtomicOp>
}

/**
 * Reserve the next sequence number through the transaction, THEN build the
 * operation. The order matters: the operation is final the moment it exists.
 */
async function buildLocalOperation(
	env: WriteEnv,
	scope: WriteScope,
	input: LocalOperationInput,
): Promise<Operation> {
	env.assertLocalWriteAllowed?.()
	const timers = activePhaseTimers()
	const sequenceStartedAt = timers ? performance.now() : 0
	const sequenceNumber = await scope.sequence.take()
	timers?.add('sequence', performance.now() - sequenceStartedAt)
	// After everything the database has seen (other tabs included), and after the record's
	// newest write in any case: the record's row outlives a compacted log and a lost mark.
	if (env.clockFollowsParent !== true) {
		for (const seen of [scope.sequence.clockMark, parseStamp(input.recordVersion)]) {
			if (seen !== null) env.clock.advanceTo(seen)
		}
	}
	const causalDeps = scope.causal.depsFor(input.collection, input.extraCausalDeps)
	if (env.clockFollowsParent !== true && carriesDeviceTime(env.clock)) {
		const time = env.clock.time
		const after = parseStamp(input.recordVersion) === null ? null : String(input.recordVersion)
		// Read first: a leap of the clock seen here begins the run the operation belongs to.
		const at = time.now()
		scope.sequence.noteTime(time, sequenceNumber, at, after)
	}
	const operation = await createOperation(
		{
			nodeId: env.nodeId,
			type: input.type,
			collection: input.collection,
			recordId: input.recordId,
			data: input.data,
			previousData: input.previousData,
			sequenceNumber,
			causalDeps,
			schemaVersion: env.schema.version,
			...(input.atomicOps !== undefined ? { atomicOps: input.atomicOps } : {}),
			...(env.transactionId !== undefined ? { transactionId: env.transactionId } : {}),
			...(env.mutationName !== undefined ? { mutationName: env.mutationName } : {}),
		},
		env.clock,
	)
	// Every operation must fit the server's maxOperationBytes (RT-86): refused here, in
	// the write's transaction (nothing is written), rather than accepted and then refused
	// by the server.
	const maxBytes = env.maxOperationBytes ?? DEFAULT_MAX_OPERATION_BYTES
	const bytes = measureOperationBytes(operation)
	if (bytes > maxBytes) {
		throw new OperationTooLargeError(input.collection, input.recordId, bytes, maxBytes)
	}
	scope.sequence.noteStamp(operation.timestamp)
	scope.causal.record(input.collection, operation.id)
	return operation
}

async function appendOperationRow(scope: WriteScope, operation: Operation): Promise<void> {
	const opInsert = buildInsertQuery(
		`_kora_ops_${operation.collection}`,
		serializeOperation(operation) as unknown as Record<string, unknown>,
	)
	await scope.tx.execute(opInsert.sql, opInsert.params)
}

/** `_version` of a record an insert names by id, which may exist already (deleted or not). */
async function readRowVersion(scope: WriteScope, insert: PreparedInsert): Promise<unknown> {
	const rows = await scope.tx.query<{ _version: unknown }>(
		`SELECT _version FROM ${quoteIdent(insert.collection)} WHERE id = ?`,
		[insert.recordId],
	)
	return rows[0]?._version ?? null
}

async function readLiveRow(
	scope: WriteScope,
	collection: string,
	id: string,
): Promise<RawCollectionRow | undefined> {
	const rows = await scope.tx.query<RawCollectionRow>(
		`SELECT * FROM ${quoteIdent(collection)} WHERE id = ? AND _deleted = 0`,
		[id],
	)
	return rows[0]
}

function requireDefinition(env: WriteEnv, collection: string): CollectionDefinition {
	const definition = env.schema.collections[collection]
	if (!definition) {
		throw new KoraError(
			`Unknown collection "${collection}". Available: ${Object.keys(env.schema.collections).join(', ')}`,
			'UNKNOWN_COLLECTION',
			{ collection },
		)
	}
	return definition
}

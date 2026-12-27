import {
	type Operation,
	type OperationTransform,
	type SchemaDefinition,
	createFoldState,
	materialize,
	mergeOp,
	operationSchemaView,
} from '@korajs/core'
import { planField } from '@korajs/core/internal'
import { mergeYjsUpdates } from './record-folder'

/**
 * Whether a replica that holds an operation would show something else once it also received a
 * copy of it: the same change at the same time, under another node and id. An increment adds
 * up again. Setting a value, inserting or deleting a record, and adding an element to an array
 * (elements are told apart by value and occurrence) end the same however often they are merged.
 *
 * @param op - The operation as it is in the log
 * @param schema - The schema it is merged with
 * @param transforms - The schema transforms the fold applies
 */
export function countsTwice(
	op: Operation,
	schema: SchemaDefinition,
	transforms: readonly OperationTransform[],
): boolean {
	// Sealed, nobody here can tell.
	if (op.encrypted !== undefined) return true
	const view = operationSchemaView(op, schema.version, transforms)
	if (view === null || view.type === 'delete') return false
	const collection = schema.collections[view.collection]
	const fields = Object.keys(view.data ?? {}).filter((field) => view.data?.[field] !== undefined)
	const kinds = fields.map((field) => planField(collection, field).kind)
	if (view.type === 'insert') {
		return kinds.includes('res') && insertResolvesAnew(view, schema)
	}
	return fields.some((field, index) => {
		const atomic = view.atomicOps?.[field]?.type
		switch (kinds[index]) {
			case 'reg':
				return atomic !== undefined && atomic !== 'max' && atomic !== 'min'
			case 'ctr':
				return true
			case 'res':
				// What an app's own resolver makes of the same write twice, nobody can tell.
				return true
			default:
				return false
		}
	})
}

/** Whether an app's resolver makes something else of a new record when it comes twice. */
function insertResolvesAnew(op: Operation, schema: SchemaDefinition): boolean {
	const once = mergeOp(createFoldState(op.collection, op.recordId), op, schema).state
	const twice = mergeOp(once, { ...op, id: `${op.id}:again` }, schema).state
	const shown = (state: typeof once): string =>
		JSON.stringify(materialize(state, { richtext: mergeYjsUpdates }))
	return shown(once) !== shown(twice)
}

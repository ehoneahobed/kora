/**
 * A server restored from a backup must never author under a (node, sequence) pair it
 * already handed out after that backup. Devices and peers that saw the post-backup
 * operations would refuse a different operation under the same pair
 * (SequenceConflictError), or shadow one with the other in delta sync.
 *
 * The node id and the counter that numbers it both lived in the restored database, so
 * the restored server picked the same node id and counted its sequences up again from
 * the restored vector. Every start now draws a fresh instance id, outside the database.
 */
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineSchema, t } from '@korajs/core'
import type { Operation, SchemaDefinition } from '@korajs/core'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, describe, expect, test } from 'vitest'
import { dropTrackedPgSchemas, trackPgSchema } from '../../tests/fixtures/pg-test-schemas'
import { PostgresServerStore } from './postgres-server-store'
import type { ServerStore } from './server-store'
import { createSqliteServerStore } from './sqlite-server-store'

afterAll(dropTrackedPgSchemas)
const PG_URL = process.env.KORA_PG_TEST_URL

const schema = defineSchema({
	version: 1,
	collections: { todos: { fields: { title: t.string() } } },
}) as unknown as SchemaDefinition

/** An operation the server authors under its own node, as a route write would. */
function serverOp(store: ServerStore, label: string): Operation {
	const nodeId = store.getNodeId()
	const sequenceNumber =
		store.reserveSequenceNumber?.() ?? (store.getVersionVector().get(nodeId) ?? 0) + 1
	return {
		id: `server-op-${label}`,
		nodeId,
		type: 'insert',
		collection: 'todos',
		recordId: `r-${label}`,
		data: { title: label },
		previousData: null,
		timestamp: { wallTime: 1_790_000_000_000 + sequenceNumber, logical: 0, nodeId },
		sequenceNumber,
		causalDeps: [],
		schemaVersion: 1,
	}
}

describe('SQLite: a restored file never reuses a (node, sequence) pair', () => {
	test('restore the file, restart: new server operations are accepted where the lost ones live', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'kora-restore-'))
		const live = join(dir, 'server.db')
		const backup = join(dir, 'backup.db')
		const peerFile = join(dir, 'peer.db')
		try {
			const first = createSqliteServerStore({ filename: live })
			await first.setSchema(schema)
			expect(await first.applyRemoteOperation(serverOp(first, 'before'))).toBe('applied')
			await first.close()
			copyFileSync(live, backup)

			// After the backup the server authors more; a peer (a device, a replica) keeps it.
			const second = createSqliteServerStore({ filename: live })
			await second.setSchema(schema)
			const lost = serverOp(second, 'lost')
			expect(await second.applyRemoteOperation(lost)).toBe('applied')
			await second.close()
			copyFileSync(live, peerFile)

			// Disaster: the live file is replaced by the backup and the server restarts.
			copyFileSync(backup, live)
			const restored = createSqliteServerStore({ filename: live })
			await restored.setSchema(schema)
			const next = serverOp(restored, 'after-restore')
			expect([next.nodeId, next.sequenceNumber]).not.toEqual([lost.nodeId, lost.sequenceNumber])

			const peer = createSqliteServerStore({ filename: peerFile })
			await peer.setSchema(schema)
			expect(await peer.applyRemoteOperation(next)).toBe('applied')
			// And the restored server takes the lost operation back without a conflict.
			expect(await restored.applyRemoteOperation(lost)).toBe('applied')
			await peer.close()
			await restored.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	test('every start draws a new node id in the same deployment', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'kora-restart-'))
		const filename = join(dir, 'server.db')
		try {
			const ids: string[] = []
			for (let i = 0; i < 3; i++) {
				const store = createSqliteServerStore({ filename })
				ids.push(store.getNodeId())
				await store.close()
			}
			expect(new Set(ids).size).toBe(3)
			expect(new Set(ids.map((id) => id.split(':')[2])).size).toBe(1)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
})

describe.skipIf(!PG_URL)(
	'Postgres: a restored database never reuses a (node, sequence) pair',
	() => {
		const clients: postgres.Sql[] = []
		afterAll(async () => {
			for (const client of clients) await client.end({ timeout: 5 })
		})
		let schemas = 0
		async function freshSchema(): Promise<{ open: () => PostgresServerStore; name: string }> {
			const name = `kora_restore_instance_${process.pid}_${schemas++}`
			const admin = postgres(PG_URL as string, { max: 1, onnotice: () => {} })
			await admin.unsafe(`CREATE SCHEMA ${name}`)
			trackPgSchema(name)
			await admin.end()
			return {
				name,
				open: () => {
					const client = postgres(PG_URL as string, {
						max: 2,
						onnotice: () => {},
						connection: { search_path: name },
					})
					clients.push(client)
					return new PostgresServerStore(drizzle(client))
				},
			}
		}

		test('roll the database back to a backup, restart: new server operations are accepted where the lost ones live', async () => {
			const { open, name } = await freshSchema()
			const peerSchema = await freshSchema()
			const admin = postgres(PG_URL as string, { max: 1, onnotice: () => {} })
			const tables = ['kora_server_meta', 'operations', 'sync_state']
			try {
				const first = open()
				await first.setSchema(schema)
				expect(await first.applyRemoteOperation(serverOp(first, 'before'))).toBe('applied')
				await first.close()
				// The backup: the server's tables as they stood.
				const snapshot = new Map<string, Record<string, unknown>[]>()
				for (const table of tables)
					snapshot.set(table, [...(await admin.unsafe(`SELECT * FROM ${name}.${table}`))])

				// After the backup the server restarts twice and authors each time; a peer keeps it all.
				const peer = peerSchema.open()
				await peer.setSchema(schema)
				const lost: Operation[] = []
				for (let i = 0; i < 2; i++) {
					const store = open()
					await store.setSchema(schema)
					const op = serverOp(store, `lost-${i}`)
					expect(await store.applyRemoteOperation(op)).toBe('applied')
					lost.push(op)
					await store.close()
				}
				for (const op of lost) expect(await peer.applyRemoteOperation(op)).toBe('applied')

				// Restore the tables from the backup and restart.
				for (const table of tables) {
					await admin.unsafe(`DELETE FROM ${name}.${table}`)
					for (const row of snapshot.get(table) ?? [])
						await admin`INSERT INTO ${admin(name)}.${admin(table)} ${admin(row)}`
				}
				const restored = open()
				await restored.setSchema(schema)
				const next = serverOp(restored, 'after-restore')
				for (const op of lost)
					expect([next.nodeId, next.sequenceNumber]).not.toEqual([op.nodeId, op.sequenceNumber])
				expect(await peer.applyRemoteOperation(next)).toBe('applied')
				await restored.close()
				await peer.close()
			} finally {
				await admin.end()
			}
		})

		test('a full restore on a running server keeps counting past what it already issued', async () => {
			const { open } = await freshSchema()
			const store = open()
			await store.setSchema(schema)
			expect(await store.applyRemoteOperation(serverOp(store, 'before'))).toBe('applied')
			const backup = await store.exportBackup()
			const lost = serverOp(store, 'lost')
			expect(await store.applyRemoteOperation(lost)).toBe('applied')

			await store.importBackup(backup)
			const next = serverOp(store, 'after-restore')
			expect(next.nodeId).toBe(lost.nodeId)
			expect(next.sequenceNumber).toBeGreaterThan(lost.sequenceNumber)
			// The lost operation, re-sent by a device that holds it, is taken back without a conflict.
			expect(await store.applyRemoteOperation(next)).toBe('applied')
			expect(await store.applyRemoteOperation(lost)).toBe('applied')
			await store.close()
		})
	},
)

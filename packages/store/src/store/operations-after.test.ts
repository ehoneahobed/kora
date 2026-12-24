import { describe, expect, test } from 'vitest'
import { fullSchema } from '../../tests/fixtures/test-schema'
import { BetterSqlite3Adapter } from '../adapters/better-sqlite3-adapter'
import { Store } from './store'

describe('getOperationsAfter', () => {
	test('pages through a log across collections, whatever the gaps', async () => {
		const adapter = new BetterSqlite3Adapter(':memory:')
		const store = new Store({ schema: fullSchema, adapter, nodeId: 'me' })
		await store.open()
		try {
			for (let i = 0; i < 4; i++) {
				await store.collection('todos').insert({ title: `t${i}` })
				await store.collection('projects').insert({ name: `p${i}` })
			}
			const last = Number.MAX_SAFE_INTEGER
			await adapter.execute(
				'UPDATE _kora_ops_projects SET sequence_number = ? WHERE sequence_number = 8',
				[last],
			)
			const pages: number[][] = []
			for (let after = 0; ; ) {
				const page = await store.getOperationsAfter('me', after, last, 3)
				if (page.length === 0) break
				pages.push(page.map((op) => op.sequenceNumber))
				after = pages.at(-1)?.at(-1) ?? last
			}
			expect(pages).toEqual([
				[1, 2, 3],
				[4, 5, 6],
				[7, last],
			])
			expect(await store.getOperationsAfter('me', 2, 4, 3)).toHaveLength(2)

			// Two operations under one sequence (a legacy pair) never end up on two pages.
			await adapter.execute(
				'UPDATE _kora_ops_projects SET sequence_number = 3 WHERE sequence_number = 4',
			)
			const pair = await store.getOperationsAfter('me', 0, last, 3)
			expect(pair.map((op) => op.sequenceNumber)).toEqual([1, 2, 3, 3])
		} finally {
			await store.close()
		}
	})
})

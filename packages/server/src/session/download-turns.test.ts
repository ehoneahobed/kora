import { describe, expect, test } from 'vitest'
import { DownloadTurns, type StoreDownloadTurns } from './download-turns'

const forever = new AbortController().signal

/** Ask for a turn and note its name in `order` when it comes. */
function ask(turns: StoreDownloadTurns, name: string, order: string[], signal = forever) {
	return turns.take(signal).then((turn) => {
		order.push(turn ? name : `${name} left`)
		return turn
	})
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

describe('download turns', () => {
	test('gives as many turns as allowed, and the next one when a turn comes back', async () => {
		const store = new DownloadTurns({ maxConcurrent: 2 }).forStore('a')
		const order: string[] = []
		const first = ask(store, '1', order)
		void ask(store, '2', order)
		void ask(store, '3', order)
		await settle()
		expect(order).toEqual(['1', '2'])
		const turn = await first
		turn?.release()
		turn?.release()
		await settle()
		expect(order).toEqual(['1', '2', '3'])
	})

	test('serves stores in turn: many devices of one do not hold up another', async () => {
		const turns = new DownloadTurns({ maxConcurrent: 1 })
		const [a, b, c] = ['a', 'b', 'c'].map((id) => turns.forStore(id)) as [
			StoreDownloadTurns,
			StoreDownloadTurns,
			StoreDownloadTurns,
		]
		const order: string[] = []
		const asked = ['a1', 'a2', 'a3', 'a4'].map((name) => ask(a, name, order))
		asked.push(ask(b, 'b1', order), ask(b, 'b2', order), ask(c, 'c1', order))
		for (let i = 0; i < asked.length; i++) {
			await settle()
			const turn = await asked.find((_, at) => {
				const names = ['a1', 'a2', 'a3', 'a4', 'b1', 'b2', 'c1']
				return names[at] === order[order.length - 1]
			})
			turn?.release()
		}
		// a2 was in line before the others came; from then on each store gets one turn a round.
		expect(order).toEqual(['a1', 'a2', 'b1', 'c1', 'a3', 'b2', 'a4'])
	})

	test('holds one store to its own limit while others go on', async () => {
		const turns = new DownloadTurns({ maxConcurrent: 3, maxPerStore: 1 })
		const order: string[] = []
		void ask(turns.forStore('a'), 'a1', order)
		void ask(turns.forStore('a'), 'a2', order)
		void ask(turns.forStore('b'), 'b1', order)
		await settle()
		expect(order).toEqual(['a1', 'b1'])
		expect(turns.forStore('a').contended()).toBe(true)
		// Store b would gain nothing for anyone by giving its turn up.
		expect(turns.forStore('b').contended()).toBe(false)
	})

	test('lets a closed session leave the line without taking a turn', async () => {
		const store = new DownloadTurns({ maxConcurrent: 1 }).forStore('a')
		const order: string[] = []
		const first = ask(store, '1', order)
		const gone = new AbortController()
		void ask(store, '2', order, gone.signal)
		void ask(store, '3', order)
		await settle()
		gone.abort()
		;(await first)?.release()
		await settle()
		expect(order).toEqual(['1', '2 left', '3'])
		expect(await store.take(AbortSignal.abort())).toBeNull()
	})

	test.each([0, -1, 1.5, Number.NaN])('refuses a limit of %s', (value) => {
		expect(() => new DownloadTurns({ maxConcurrent: value })).toThrow(/maxConcurrent/)
		expect(() => new DownloadTurns({ maxPerStore: value })).toThrow(/maxPerStore/)
	})
})

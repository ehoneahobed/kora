import { describe, expect, test } from 'vitest'
import {
	type OutboxCollection,
	type OutboxEntry,
	type OutboxResult,
	type OutboxState,
	createOutboxSender,
	defaultOutboxBackoff,
} from './outbox'

function memoryOutbox(entries: OutboxEntry[]): OutboxCollection & { rows: OutboxEntry[] } {
	const rows = entries.map((entry) => ({ ...entry }))
	return {
		rows,
		async list(states: readonly OutboxState[]) {
			return rows.filter((row) => states.includes(row.state)).map((row) => ({ ...row }))
		},
		async get(id: string) {
			const row = rows.find((candidate) => candidate.id === id)
			return row ? { ...row } : null
		},
		async update(id: string, data: Record<string, unknown>) {
			const row = rows.find((candidate) => candidate.id === id)
			if (row) Object.assign(row, data)
		},
	}
}

const entry = (id: string, extra: Partial<OutboxEntry> = {}): OutboxEntry => ({
	id,
	key: `key-${id}`,
	subjectId: `subject-${id}`,
	state: 'queued',
	attempts: 0,
	nextAttemptAt: 0,
	createdAt: Number(id.replace(/\D/g, '')) || 0,
	...extra,
})

function clock(start = 1_000): { now: () => number; advance: (ms: number) => void } {
	let at = start
	return {
		now: () => at,
		advance: (ms) => {
			at += ms
		},
	}
}

describe('createOutboxSender', () => {
	test('sends due entries in the order they were made and keeps the answer', async () => {
		const outbox = memoryOutbox([entry('e2'), entry('e1')])
		const sent: string[] = []
		const sender = createOutboxSender({
			entries: outbox,
			holder: 'hub-1',
			now: clock().now,
			send: async (e) => {
				sent.push(e.key)
				return { outcome: 'accepted', response: { authorityNumber: `GRA-${e.id}` } }
			},
		})
		expect(await sender.runOnce()).toEqual({
			attempted: 2,
			accepted: 2,
			rejected: 0,
			retrying: 0,
			failed: 0,
		})
		expect(sent).toEqual(['key-e1', 'key-e2'])
		const first = outbox.rows.find((row) => row.id === 'e1')
		expect(first?.state).toBe('accepted')
		expect(first?.responseJson).toBe('{"authorityNumber":"GRA-e1"}')
		expect(first?.leaseHolder).toBeNull()
		expect(await sender.oldestUnsentAt()).toBeNull()
	})

	test('a failed attempt is retried with backoff; a thrown error counts as a failure', async () => {
		const time = clock()
		const outbox = memoryOutbox([entry('e1')])
		let calls = 0
		const sender = createOutboxSender({
			entries: outbox,
			holder: 'hub-1',
			now: time.now,
			backoff: () => 10_000,
			send: async () => {
				calls++
				if (calls === 1) throw new Error('network down')
				return { outcome: 'accepted' }
			},
		})
		await sender.runOnce()
		expect(outbox.rows[0]).toMatchObject({
			state: 'queued',
			attempts: 1,
			lastError: 'send: network down',
			nextAttemptAt: 11_000,
		})
		expect((await sender.runOnce()).attempted).toBe(0)
		time.advance(10_000)
		await sender.runOnce()
		expect(outbox.rows[0]).toMatchObject({ state: 'accepted', attempts: 2 })
	})

	test('a rejection is final and keeps the reason', async () => {
		const outbox = memoryOutbox([entry('e1')])
		const sender = createOutboxSender({
			entries: outbox,
			holder: 'hub-1',
			now: clock().now,
			send: async (): Promise<OutboxResult> => ({ outcome: 'rejected', reason: 'TIN mismatch' }),
		})
		await sender.runOnce()
		expect(outbox.rows[0]).toMatchObject({ state: 'rejected', lastError: 'TIN mismatch' })
		expect((await sender.runOnce()).attempted).toBe(0)
	})

	test('an entry another sender holds is left alone until its lease runs out', async () => {
		const time = clock(1_000)
		const outbox = memoryOutbox([
			entry('e1', { state: 'sending', leaseHolder: 'hub-old', leaseUntil: 5_000 }),
		])
		const sent: string[] = []
		const sender = createOutboxSender({
			entries: outbox,
			holder: 'hub-new',
			now: time.now,
			send: async (e) => {
				sent.push(e.id)
				return { outcome: 'accepted' }
			},
		})
		await sender.runOnce()
		expect(sent).toEqual([])
		time.advance(4_000)
		await sender.runOnce()
		expect(sent).toEqual(['e1'])
	})

	test('an entry that may already have been sent is asked about before it is sent again', async () => {
		const outbox = memoryOutbox([
			entry('e1', { state: 'sending', leaseHolder: 'hub-1', leaseUntil: 0 }),
			entry('e2', { state: 'sending', leaseHolder: 'hub-1', leaseUntil: 0 }),
		])
		const sent: string[] = []
		const sender = createOutboxSender({
			entries: outbox,
			holder: 'hub-1',
			now: clock().now,
			// e1 reached the authority before the crash; e2 did not.
			status: async (e) =>
				e.id === 'e1' ? { outcome: 'accepted', response: { found: true } } : null,
			send: async (e) => {
				sent.push(e.id)
				return { outcome: 'accepted' }
			},
		})
		await sender.runOnce()
		expect(sent).toEqual(['e2'])
		expect(outbox.rows.find((row) => row.id === 'e1')?.responseJson).toBe('{"found":true}')
	})

	test('overlapping runs share one pass, so nothing is sent twice', async () => {
		const outbox = memoryOutbox([entry('e1'), entry('e2')])
		let sends = 0
		const sender = createOutboxSender({
			entries: outbox,
			holder: 'hub-1',
			now: clock().now,
			send: async () => {
				sends++
				return { outcome: 'accepted' }
			},
		})
		const [a, b] = await Promise.all([sender.runOnce(), sender.runOnce()])
		expect(a).toBe(b)
		expect(sends).toBe(2)
	})

	test('the oldest unsent entry is reported, for alarms', async () => {
		const outbox = memoryOutbox([
			entry('e7'),
			entry('e3'),
			entry('e9', { state: 'accepted' }),
			entry('x', { createdAt: null }),
		])
		const sender = createOutboxSender({
			entries: outbox,
			holder: 'h',
			send: async () => ({ outcome: 'retry', error: 'x' }),
		})
		expect(await sender.oldestUnsentAt()).toBe(3)
	})

	test('after a failed attempt, the next one asks status before sending again', async () => {
		const time = clock()
		const outbox = memoryOutbox([entry('e1')])
		const calls: string[] = []
		const sender = createOutboxSender({
			entries: outbox,
			holder: 'hub-1',
			now: time.now,
			backoff: () => 0,
			// The first send reached the authority, then the connection dropped.
			send: async () => {
				calls.push('send')
				if (calls.length === 1) throw new Error('timed out')
				return { outcome: 'accepted' }
			},
			status: async () => {
				calls.push('status')
				return { outcome: 'accepted', response: { found: true } }
			},
		})
		await sender.runOnce()
		await sender.runOnce()
		expect(calls).toEqual(['send', 'status'])
		expect(outbox.rows[0]).toMatchObject({ state: 'accepted', responseJson: '{"found":true}' })
	})

	test('a send that outlives its time limit counts as a retry', async () => {
		const outbox = memoryOutbox([entry('e1')])
		const sender = createOutboxSender({
			entries: outbox,
			holder: 'hub-1',
			now: clock().now,
			callTimeoutMs: 5,
			send: () => new Promise<OutboxResult>(() => undefined),
		})
		const summary = await sender.runOnce()
		expect(summary.retrying).toBe(1)
		expect(outbox.rows[0]?.lastError).toContain('took longer than 5 ms')
	})

	test('an answer that arrives after the lease was taken over is not written over the new holder', async () => {
		const outbox = memoryOutbox([entry('e1')])
		const sender = createOutboxSender({
			entries: outbox,
			holder: 'hub-1',
			now: clock().now,
			send: async (e) => {
				// Another sender took the entry while this call ran.
				Object.assign(outbox.rows[0] ?? {}, { leaseHolder: 'hub-2#x', leaseUntil: 999_999 })
				return { outcome: 'rejected', reason: `late ${e.id}` }
			},
		})
		const summary = await sender.runOnce()
		expect(summary.failed).toBe(1)
		expect(outbox.rows[0]).toMatchObject({ state: 'sending', leaseHolder: 'hub-2#x' })
	})

	test('a restarted sender with the same name leaves a live claim alone', async () => {
		const time = clock(1_000)
		const outbox = memoryOutbox([entry('e1')])
		let sends = 0
		const first = createOutboxSender({
			entries: outbox,
			holder: 'hub-1',
			now: time.now,
			send: () => new Promise<OutboxResult>(() => undefined),
			callTimeoutMs: 60_000,
		})
		void first.runOnce()
		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(outbox.rows[0]).toMatchObject({ state: 'sending', leaseHolder: first.holder })
		const second = createOutboxSender({
			entries: outbox,
			holder: 'hub-1',
			now: time.now,
			send: async () => {
				sends++
				return { outcome: 'accepted' }
			},
		})
		expect(second.holder).not.toBe(first.holder)
		await second.runOnce()
		expect(sends).toBe(0)
	})

	test('a settled entry is final, whatever its state says after a merge', async () => {
		const outbox = memoryOutbox([entry('e1', { state: 'queued', settledAt: 500 })])
		let sends = 0
		const sender = createOutboxSender({
			entries: outbox,
			holder: 'h',
			now: clock().now,
			send: async () => {
				sends++
				return { outcome: 'accepted' }
			},
		})
		await sender.runOnce()
		expect(sends).toBe(0)
		expect(await sender.oldestUnsentAt()).toBeNull()
	})

	test('a store failure on one entry does not hold back the rest', async () => {
		const outbox = memoryOutbox([entry('e1'), entry('e2')])
		const update = outbox.update
		outbox.update = async (id, data) => {
			if (id === 'e1') throw new Error('disk full')
			return update(id, data)
		}
		const errors: string[] = []
		const sender = createOutboxSender({
			entries: outbox,
			holder: 'h',
			now: clock().now,
			send: async () => ({ outcome: 'accepted' }),
			onRunError: (error, e) => errors.push(`${e?.id}: ${(error as Error).message}`),
		})
		const summary = await sender.runOnce()
		expect(summary).toMatchObject({ accepted: 1, failed: 1 })
		expect(errors).toEqual(['e1: disk full'])
	})

	test('batch size and strict order limit a run', async () => {
		const outbox = memoryOutbox([entry('e1', { nextAttemptAt: 99_999 }), entry('e2'), entry('e3')])
		const sent: string[] = []
		const send = async (e: OutboxEntry): Promise<OutboxResult> => {
			sent.push(e.id)
			return { outcome: 'accepted' }
		}
		await createOutboxSender({
			entries: outbox,
			holder: 'h',
			now: clock().now,
			send,
			strictOrder: true,
		}).runOnce()
		expect(sent).toEqual([])
		await createOutboxSender({
			entries: outbox,
			holder: 'h',
			now: clock().now,
			send,
			batchSize: 1,
		}).runOnce()
		expect(sent).toEqual(['e2'])
	})

	test('a response with no JSON form is kept as text', async () => {
		const outbox = memoryOutbox([entry('e1')])
		const cyclic: Record<string, unknown> = {}
		cyclic.self = cyclic
		await createOutboxSender({
			entries: outbox,
			holder: 'h',
			now: clock().now,
			send: async () => ({ outcome: 'accepted', response: cyclic }),
		}).runOnce()
		expect(outbox.rows[0]?.responseJson).toContain('unserializable')
	})

	test('a timed-out send is aborted, and the retry waits until it has surely landed', async () => {
		const time = clock(1_000)
		const outbox = memoryOutbox([entry('e1')])
		let aborted = false
		const sender = createOutboxSender({
			entries: outbox,
			holder: 'h',
			now: time.now,
			callTimeoutMs: 5,
			backoff: () => 1,
			send: (_e, signal) =>
				new Promise<OutboxResult>(() => {
					signal.addEventListener('abort', () => {
						aborted = true
					})
				}),
		})
		await sender.runOnce()
		expect(aborted).toBe(true)
		expect(outbox.rows[0]?.nextAttemptAt).toBe(1_005)
	})

	test('strict order stops a run at an entry that is to be retried', async () => {
		const outbox = memoryOutbox([entry('e1'), entry('e2')])
		const sent: string[] = []
		await createOutboxSender({
			entries: outbox,
			holder: 'h',
			now: clock().now,
			strictOrder: true,
			send: async (e) => {
				sent.push(e.id)
				return { outcome: 'retry', error: 'busy' }
			},
		}).runOnce()
		expect(sent).toEqual(['e1'])
	})

	test('the default backoff doubles from 5 seconds to at most 15 minutes', () => {
		expect([1, 2, 3].map(defaultOutboxBackoff)).toEqual([5_000, 10_000, 20_000])
		expect(defaultOutboxBackoff(40)).toBe(15 * 60_000)
	})
})

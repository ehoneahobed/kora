import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { Deadline } from './deadline'

describe('Deadline', () => {
	beforeEach(() => {
		vi.useFakeTimers()
	})
	afterEach(() => {
		vi.useRealTimers()
	})

	test('a later limit brings it forward and never puts it back', async () => {
		const deadline = new Deadline(1_000)
		deadline.bringForward(100)
		deadline.bringForward(5_000)
		expect(deadline.timeoutMs).toBe(100)
		vi.advanceTimersByTime(99)
		expect(deadline.signal.aborted).toBe(false)
		vi.advanceTimersByTime(1)
		expect(deadline.signal.aborted).toBe(true)
		await deadline.elapsed
	})

	test('a shorter limit that would end later changes nothing', () => {
		const deadline = new Deadline(1_000)
		vi.advanceTimersByTime(900)
		deadline.bringForward(500)
		vi.advanceTimersByTime(100)
		expect(deadline.signal.aborted).toBe(true)
	})

	test('a limit longer than a timer can hold does not end at once', () => {
		const deadline = new Deadline(2 ** 40)
		vi.advanceTimersByTime(60_000)
		expect(deadline.signal.aborted).toBe(false)
		deadline.cancel()
		expect(vi.getTimerCount()).toBe(0)
	})
})

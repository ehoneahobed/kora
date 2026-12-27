import { describe, expect, test } from 'vitest'
import { FIRST_LINE_PACE_BYTES, LinePace, LinePaces, linePaceTargetMs } from './receiver-pace'

const MIB = 1024 * 1024

/** Send batches of the current size over a line of `rate` bytes a second that dies after 62.5 s. */
function send(pace: LinePace, rate: number, batches: number): { died: number; sizes: number[] } {
	let died = 0
	const sizes: number[] = []
	for (let i = 0; i < batches; i++) {
		const { bytes } = pace
		const ms = (bytes / rate) * 1000
		sizes.push(bytes)
		if (ms > 62_500) {
			died += 1
			pace.cutOff(bytes, 62_500)
		} else {
			pace.stored(bytes, ms)
		}
	}
	return { died, sizes }
}

describe('how much a device is sent at a time', () => {
	test('a fast line gets the full size after two batches', () => {
		const pace = new LinePace(MIB)
		expect(send(pace, 5 * MIB, 3).sizes).toEqual([FIRST_LINE_PACE_BYTES, 256 * 1024, MIB])
		expect(pace.full).toBe(true)
	})

	test.each([
		[5_000, 0],
		[3_000, 0],
		[1_000, 1],
		[100, 2],
	])('at %i bytes a second it settles near five seconds a batch', (rate, deaths) => {
		const pace = new LinePace(MIB)
		expect(send(pace, rate, 20).died).toBe(deaths)
		expect(pace.bytes / rate).toBeGreaterThan(2)
		expect(pace.bytes / rate).toBeLessThanOrEqual(41)
	})

	test('a line that gets worse is followed down, and up again', () => {
		const pace = new LinePace(MIB)
		send(pace, 5 * MIB, 5)
		expect(send(pace, 3_000, 10).died).toBeLessThanOrEqual(2)
		expect(pace.bytes).toBeLessThan(30_000)
		send(pace, 5 * MIB, 5)
		expect(pace.full).toBe(true)
	})

	test('a small batch that took long says nothing, a fast one that there is room', () => {
		const pace = new LinePace(MIB)
		pace.stored(300, 20_000)
		pace.cutOff(300, 1_500)
		expect(pace.bytes).toBe(FIRST_LINE_PACE_BYTES)
		pace.stored(2_000, 20)
		expect(pace.bytes).toBe(4 * FIRST_LINE_PACE_BYTES)
	})

	test('a record alone may always go, and the configured size is never passed', () => {
		const pace = new LinePace(1_000)
		expect(pace.bytes).toBe(1_000)
		pace.stored(1_000, 1)
		expect(pace.bytes).toBe(1_000)
		for (let i = 0; i < 20; i++) pace.cutOff(pace.bytes, 62_500)
		expect(pace.bytes).toBe(1)
	})

	test('a device is as slow in its next session, and its last one is judged first', () => {
		const paces = new LinePaces(MIB)
		const first = paces.of('phone')
		first.begin(() => first.cutOff(64 * 1024, 62_500))
		const second = paces.of('phone')
		second.begin(() => {})
		expect(second.bytes).toBe(16 * 1024)
		expect(paces.of('other').bytes).toBe(FIRST_LINE_PACE_BYTES)
	})

	test('a session that ended is forgotten, but not the one that replaced it', () => {
		const pace = new LinePace(MIB)
		const told: string[] = []
		const [first, second] = ['first', 'second'].map((name) => () => {
			told.push(name)
		}) as [() => void, () => void]
		pace.begin(first)
		pace.end(first)
		pace.begin(second)
		expect(told).toEqual([])
		// The first one hears late that its line is gone.
		pace.end(first)
		pace.begin(() => {})
		expect(told).toEqual(['second'])
	})

	test('a batch sent more than once only ever makes the next one smaller', () => {
		const pace = new LinePace(MIB)
		pace.storedLate(FIRST_LINE_PACE_BYTES, 4_000)
		expect(pace.bytes).toBe(FIRST_LINE_PACE_BYTES)
		pace.storedLate(FIRST_LINE_PACE_BYTES, 10_000)
		expect(pace.bytes).toBe(FIRST_LINE_PACE_BYTES / 2)
		expect(pace.lastBatchMs).toBe(10_000)
		pace.storedLate(300, 60_000)
		expect(pace.bytes).toBe(FIRST_LINE_PACE_BYTES / 2)
	})

	test('with a shorter heartbeat a client gives up sooner, and batches are shorter', () => {
		expect(linePaceTargetMs(25_000)).toBe(5_000)
		expect(linePaceTargetMs(0)).toBe(5_000)
		expect(linePaceTargetMs(5_000)).toBe(1_000)
	})
})

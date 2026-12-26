import { monotonicNow } from '@korajs/core/internal'

/** Differences between two clocks below this are noise. */
const NOISE_MS = 1_000

/** How far the time may run on before it is stored again. */
const STORE_EVERY_MS = 60_000

/** Where the clock keeps what it knows between two runs of the app. */
export interface SessionClockStorage {
	getClock?(): string | null | Promise<string | null>
	setClock?(value: string): void | Promise<void>
}

/**
 * The time a stored session is judged by, from the auth server's last word on.
 *
 * It never runs backwards. A device whose battery went flat starts in 1970 and one whose
 * clock was put right lies before the last contact: both go on from the latest time this
 * clock has shown, so a session is neither lost for it nor given time back. What a person who
 * sets the clock back can gain is the time the app is closed meanwhile. The time it is in use
 * always counts, because the monotonic clock cannot be set.
 */
export class SessionClock {
	/** Server time minus the device's clock. */
	private offset = 0
	/** The latest time shown, and the monotonic clock then. */
	private shown = 0
	private shownAt = 0
	private storedTime = 0

	constructor(private readonly storage: SessionClockStorage) {}

	/** Whether the storage keeps the clock between runs. */
	get durable(): boolean {
		return this.storage.getClock !== undefined && this.storage.setClock !== undefined
	}

	/** Continue from what an earlier run stored. */
	async load(): Promise<void> {
		const stored = parseClock((await this.storage.getClock?.()) ?? null)
		if (stored === null) return
		this.offset = stored.offset
		this.shown = stored.time
		this.storedTime = stored.time
		this.shownAt = monotonicNow()
	}

	/** The auth server's time now, as far as this device can know it. */
	now(): number {
		const wall = Date.now()
		const monotonic = monotonicNow()
		if (this.shown > 0) {
			const least = this.shown + (monotonic - this.shownAt)
			if (wall + this.offset < least - NOISE_MS) this.offset = least - wall
		}
		const time = Math.round(wall + this.offset)
		if (this.durable) {
			this.shown = Math.max(this.shown, time)
			this.shownAt = monotonic
		}
		return time
	}

	/** The server just said what time it is. */
	async measured(serverTime: number): Promise<void> {
		this.offset = serverTime - Date.now()
		this.shown = this.durable ? serverTime : 0
		this.shownAt = monotonicNow()
		await this.store()
	}

	/** Time has passed at least up to `time`: the server issued something then. */
	passed(time: number): void {
		if (!this.durable || time <= this.shown) return
		this.shown = time
		this.shownAt = monotonicNow()
	}

	/** Store the time when it ran on for a while: what was used up stays used up. */
	async keep(): Promise<void> {
		if (this.now() - this.storedTime >= STORE_EVERY_MS) await this.store()
	}

	private async store(): Promise<void> {
		if (!this.storage.setClock) return
		this.storedTime = this.shown
		await this.storage.setClock(JSON.stringify({ offset: this.offset, time: this.shown }))
	}
}

function parseClock(value: string | null): { offset: number; time: number } | null {
	if (value === null) return null
	try {
		const parsed = JSON.parse(value) as { offset?: unknown; time?: unknown } | null
		return typeof parsed?.offset === 'number' && typeof parsed.time === 'number'
			? { offset: parsed.offset, time: parsed.time }
			: null
	} catch {
		return null
	}
}

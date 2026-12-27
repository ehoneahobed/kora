/** Longest one batch or page should take to be stored by the client. */
const TARGET_MS = 5_000
/** The same as a share of the heartbeat interval: a client gives up after two and a half of these. */
const TARGET_HEARTBEATS = 0.2
/** Size of the first batch to a device nothing is known of: 21 s at 3 KB/s, nothing on a fast line. */
export const FIRST_LINE_PACE_BYTES = 64 * 1024
/** Most the size changes at once, either way. */
const STEP = 4
/** A batch below this says little about a slow line: it took long for some other reason. */
export const TELLING_BYTES = 4 * 1024
/** How many times the target a single record may take. The client gives up at 12.5. */
const HOPELESS = 6
/** A batch cut off sooner than this share of the target says nothing about the line. */
const CUT_TELLS_AFTER = 0.2

/**
 * How much one device takes at a time. A client hears nothing until a message is complete, and
 * closes a line that is silent for too long (62.5 s by default). A message that needs longer than
 * that would start again for ever, so its size follows the line: it is chosen so that the client
 * stores it in about five seconds (less with a shorter heartbeat), from one record up to the
 * configured ceiling.
 */
export class LinePace {
	private target: number
	private lastMs = 0
	private judgeLast: (() => void) | null = null

	/**
	 * @param ceiling - `deliveryBatchBytes`
	 * @param targetMs - How long a batch should take, see {@link linePaceTargetMs}
	 */
	constructor(
		private readonly ceiling: number,
		private readonly targetMs = TARGET_MS,
	) {
		this.target = Math.min(FIRST_LINE_PACE_BYTES, ceiling)
	}

	/** Most bytes of the next batch or page. One record always goes, however large. */
	get bytes(): number {
		return this.target
	}

	/** Whether the device takes batches of the configured size. */
	get full(): boolean {
		return this.target >= this.ceiling
	}

	/** How long the last batch took. */
	get lastBatchMs(): number {
		return this.lastMs
	}

	/** A single record that the line did not carry in this time will hardly fit next time. */
	get hopelessMs(): number {
		return this.targetMs * HOPELESS
	}

	/**
	 * A session of the device begins. The one before it may not know yet that its line is dead: on
	 * a slow line the client's goodbye waits for what is still on its way. So it is asked now.
	 *
	 * @param judge - Reports with {@link cutOff} what the session has outstanding
	 */
	begin(judge: () => void): void {
		this.judgeLast?.()
		this.judgeLast = judge
	}

	/**
	 * The session that began with this `judge` ended, and has reported what it had outstanding. The
	 * pace outlives it by days, and must not keep it in memory. A newer session's stays.
	 */
	end(judge: () => void): void {
		if (this.judgeLast === judge) this.judgeLast = null
	}

	/** The client stored `bytes` in `ms`, counted from when the line was free for them. */
	stored(bytes: number, ms: number): void {
		if (bytes <= 0) return
		this.lastMs = ms
		const fits = Math.floor((bytes * this.targetMs) / Math.max(1, ms))
		if (ms <= this.targetMs) {
			// What it took of a small batch is a lower bound of what it can take.
			this.target = Math.min(this.ceiling, this.target * STEP, Math.max(this.target, fits))
		} else if (bytes >= TELLING_BYTES) {
			this.target = this.lowered(fits)
		}
	}

	/**
	 * The client stored `bytes` that were sent more than once, `ms` after the first time. Which copy
	 * it answered is unknown, so this never raises the size. But it was too much for the line, or
	 * the line is a poor one, and the next batch gets more time before it is sent again.
	 */
	storedLate(bytes: number, ms: number): void {
		if (ms > this.targetMs) this.stored(bytes, ms)
	}

	/** The line went down `ms` after `bytes` were sent, and before the client had stored them. */
	cutOff(bytes: number, ms: number): void {
		if (ms < this.targetMs * (bytes >= TELLING_BYTES ? CUT_TELLS_AFTER : 1)) return
		this.lastMs = ms
		this.target = this.lowered(Math.floor(bytes / STEP))
	}

	private lowered(to: number): number {
		return Math.max(1, Math.floor(this.target / STEP), Math.min(this.target, to))
	}
}

/** How long a batch should take with this `appHeartbeatIntervalMs` (0: no heartbeat). */
export function linePaceTargetMs(heartbeatIntervalMs: number): number {
	if (heartbeatIntervalMs <= 0) return TARGET_MS
	return Math.min(TARGET_MS, heartbeatIntervalMs * TARGET_HEARTBEATS)
}

/** Devices remembered. Forgetting one costs it a few small batches, or one line that dies. */
const MAX_REMEMBERED_LINES = 10_000

/** The pace of every device, across its sessions: a line that just died is as slow as before. */
export class LinePaces {
	private readonly paces = new Map<string, LinePace>()

	constructor(
		private readonly ceiling: number,
		private readonly targetMs = TARGET_MS,
	) {}

	of(nodeId: string): LinePace {
		const pace = this.paces.get(nodeId) ?? new LinePace(this.ceiling, this.targetMs)
		// Newest last, so that the oldest is forgotten first.
		this.paces.delete(nodeId)
		this.paces.set(nodeId, pace)
		if (this.paces.size > MAX_REMEMBERED_LINES) {
			const oldest = this.paces.keys().next().value
			if (oldest !== undefined) this.paces.delete(oldest)
		}
		return pace
	}
}

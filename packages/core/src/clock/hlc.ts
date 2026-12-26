import { InvalidTimestampError, RemoteClockDriftError } from '../errors/errors'
import type { HLCTimestamp, TimeSource } from '../types'

/** Default time source using the system clock */
const systemTimeSource: TimeSource = {
	now: () => Date.now(),
	monotonic: () => (typeof performance === 'undefined' ? null : performance.now()),
}

/** Differences between the wall clock and the monotonic clock below this are noise. */
const CLOCK_STEP_NOISE_MS = 1_000

/**
 * Highest logical counter value that fits the 5-digit zero-padded slot in the
 * serialized timestamp form. The serialized string must sort lexicographically
 * in exactly the same order as {@link HybridLogicalClock.compare}; a 6-digit
 * logical value would shift the padding and silently break that invariant for
 * every stored `_version` column and operation timestamp. When the counter
 * would exceed this cap, the clock carries into wallTime instead
 * (wallTime + 1, logical = 0), which preserves both monotonicity and the
 * serialized ordering.
 */
export const MAX_LOGICAL = 99_999

/** Number of distinct logical values; the modulus used when carrying into wallTime. */
const LOGICAL_MODULUS = MAX_LOGICAL + 1

/**
 * Exclusive upper bound on serializable wallTime: the serialized form
 * zero-pads wallTime to 15 digits, so a 16-digit value would break the
 * lexicographic ordering. 10^15 ms is roughly the year 33658 — unreachable by
 * honest clocks, only by hand-built timestamps.
 */
const WALL_TIME_LIMIT = 10 ** 15

/** Maximum allowed drift before warning (60 seconds) */
const DRIFT_WARN_MS = 60_000

/** Drift beyond which the error-severity callback fires (5 minutes) */
const DRIFT_ERROR_MS = 5 * 60_000

/** Maximum future skew accepted from a remote timestamp before it is rejected (5 minutes) */
const MAX_REMOTE_FUTURE_MS = 5 * 60_000

/**
 * Hybrid Logical Clock implementation based on Kulkarni et al.
 *
 * Provides a total order that respects causality without requiring synchronized clocks.
 * Each call to now() returns a timestamp strictly greater than the previous one.
 *
 * @example
 * ```typescript
 * const clock = new HybridLogicalClock('node-1')
 * const ts1 = clock.now()
 * const ts2 = clock.now()
 * // HybridLogicalClock.compare(ts1, ts2) < 0 (ts1 is earlier)
 * ```
 */
export class HybridLogicalClock {
	private wallTime = 0
	private logical = 0
	/** Whether a timestamp was issued or adopted in this run (see {@link restore}). */
	private observed = false
	private referenceOffsetMs: number | null = null
	/** The newest stamp the reference itself holds, when that lies ahead of its time. */
	private referenceHoldsThrough = Number.NEGATIVE_INFINITY
	/** Both clocks when the offset was measured, to notice the wall clock being set back. */
	private measuredAt: { wall: number; monotonic: number } | null = null

	constructor(
		private readonly nodeId: string,
		private readonly timeSource: TimeSource = systemTimeSource,
		private readonly onDriftWarning?: (driftMs: number) => void,
		private readonly onDriftError?: (driftMs: number) => void,
	) {}

	/**
	 * Records the known offset between an external time reference (usually the
	 * sync server, learned at handshake) and this device's physical clock:
	 * `referenceTime - localPhysicalTime`. Once set, drift evaluation and remote
	 * timestamp validation are performed against reference-corrected time, so a
	 * device with a wrong local clock still validates remote timestamps correctly.
	 *
	 * A device that runs AHEAD of the reference also stamps its new timestamps with the
	 * corrected time: they would otherwise win over later writes of every other device, and a
	 * server refuses them. The correction only ever pulls a timestamp back, never forward, so
	 * a reference that is itself wrong cannot push this device's writes into the future; a
	 * device that runs behind keeps its own time (and still sorts after all it has seen).
	 *
	 * @param offsetMs - `referenceTime - localPhysicalTime`
	 * @param holdsThroughMs - The newest wall time the reference holds, when its clock once ran
	 *   ahead: {@link receive} adopts timestamps up to it, which every device has to replace
	 */
	setReferenceOffset(offsetMs: number, holdsThroughMs?: number): void {
		this.referenceOffsetMs = offsetMs
		this.referenceHoldsThrough = holdsThroughMs ?? Number.NEGATIVE_INFINITY
		const monotonic = this.timeSource.monotonic?.() ?? null
		this.measuredAt = monotonic === null ? null : { wall: this.timeSource.now(), monotonic }
	}

	/**
	 * The offset set by {@link setReferenceOffset}, corrected when this device's clock was
	 * set back since (the person fixed it): the wall clock then advanced less than the
	 * monotonic one. A step forward is not told apart from a sleep, during which some
	 * platforms stop the monotonic clock, so it is left to the next measurement.
	 */
	getReferenceOffset(): number | null {
		return this.offsetAt(this.timeSource.now())
	}

	private offsetAt(physicalTime: number): number | null {
		if (this.referenceOffsetMs === null || this.measuredAt === null) return this.referenceOffsetMs
		const monotonic = this.timeSource.monotonic?.() ?? null
		if (monotonic === null) return this.referenceOffsetMs
		const setBackBy = monotonic - this.measuredAt.monotonic - (physicalTime - this.measuredAt.wall)
		return setBackBy > CLOCK_STEP_NOISE_MS
			? Math.round(this.referenceOffsetMs + setBackBy)
			: this.referenceOffsetMs
	}

	/** The time new timestamps are issued at: this device's, or earlier when it runs ahead. */
	private issueTime(physicalTime: number): number {
		return Math.max(0, Math.round(physicalTime + Math.min(0, this.offsetAt(physicalTime) ?? 0)))
	}

	/** Whether this clock has issued or adopted a timestamp (it is no longer a cold start). */
	hasObservedTime(): boolean {
		return this.observed
	}

	/** Physical time corrected by the known reference offset, when available. */
	private effectiveTime(physicalTime: number): number {
		return physicalTime + (this.offsetAt(physicalTime) ?? 0)
	}

	/**
	 * Generate a new timestamp for a local event.
	 * Guarantees monotonicity: each call returns a timestamp strictly greater than the previous.
	 *
	 * Never throws and never blocks a local write: if the physical clock has
	 * fallen behind the HLC (e.g. the user corrected a fast clock), the HLC
	 * freezes wallTime and advances the logical counter, and drift is reported
	 * through the onDriftWarning / onDriftError callbacks instead.
	 */
	now(): HLCTimestamp {
		const deviceTime = this.timeSource.now()
		this.checkDrift(deviceTime)
		this.observed = true
		const physicalTime = this.issueTime(deviceTime)

		if (physicalTime > this.wallTime) {
			this.wallTime = physicalTime
			this.logical = 0
		} else {
			this.logical++
		}
		this.carryLogicalOverflow()

		return { wallTime: this.wallTime, logical: this.logical, nodeId: this.nodeId }
	}

	/**
	 * Update clock on receiving a remote timestamp.
	 * Merges the remote clock state with the local state to maintain causal ordering.
	 *
	 * @throws {InvalidTimestampError} If the remote timestamp has non-integer or
	 * negative wallTime/logical, or logical beyond {@link MAX_LOGICAL}. Checked
	 * BEFORE any state change, so malformed input cannot corrupt this clock.
	 * @throws {RemoteClockDriftError} If the remote timestamp is more than 5 minutes
	 * ahead of reference-corrected local time. Validation happens BEFORE any state
	 * is adopted, so a rejected timestamp cannot poison this clock. When no
	 * reference offset is known and this clock is uninitialized (cold start with
	 * a possibly-wrong local clock), validation is skipped, matching the previous
	 * cold-start behavior but now without a corrupting failure mode afterward.
	 */
	receive(remote: HLCTimestamp): HLCTimestamp {
		const deviceTime = this.timeSource.now()
		const wasColdStart = !this.observed

		// Validate before adopting anything. Malformed fields would corrupt the
		// clock's arithmetic (NaN/fractional wallTime) or overflow the serialized
		// form's 5-digit logical slot, so they are rejected outright.
		if (
			!Number.isInteger(remote.wallTime) ||
			remote.wallTime < 0 ||
			!Number.isInteger(remote.logical) ||
			remote.logical < 0 ||
			remote.logical > MAX_LOGICAL
		) {
			throw new InvalidTimestampError(
				`Rejected remote HLC timestamp with invalid fields (wallTime=${remote.wallTime}, logical=${remote.logical}). wallTime and logical must be non-negative integers and logical must not exceed ${MAX_LOGICAL}.`,
				remote.wallTime,
				remote.logical,
			)
		}

		// A far-future remote timestamp must never become this clock's state.
		const canValidate = this.referenceOffsetMs !== null || !wasColdStart
		if (canValidate) {
			const reference = this.effectiveTime(deviceTime)
			if (
				remote.wallTime > Math.max(reference + MAX_REMOTE_FUTURE_MS, this.referenceHoldsThrough)
			) {
				throw new RemoteClockDriftError(remote.wallTime, reference)
			}
		}

		this.observed = true
		const physicalTime = this.issueTime(deviceTime)
		if (physicalTime > this.wallTime && physicalTime > remote.wallTime) {
			this.wallTime = physicalTime
			this.logical = 0
		} else if (remote.wallTime > this.wallTime) {
			this.wallTime = remote.wallTime
			this.logical = remote.logical + 1
		} else if (this.wallTime === remote.wallTime) {
			this.logical = Math.max(this.logical, remote.logical) + 1
		} else {
			// this.wallTime > remote.wallTime && this.wallTime >= physicalTime
			this.logical++
		}
		this.carryLogicalOverflow()

		// Report (never throw) drift after merging. Cold start is exempt from
		// reporting to avoid false positives when the local clock is simply wrong.
		if (!wasColdStart) {
			this.checkDrift(deviceTime)
		}

		return { wallTime: this.wallTime, logical: this.logical, nodeId: this.nodeId }
	}

	/**
	 * Advance this clock to at least the given timestamp.
	 *
	 * Used after a timestamp rebase rewrites unsynced operations: future `now()`
	 * timestamps must sort after every rebased operation, otherwise a write issued
	 * immediately after the rebase could interleave with (or precede) rebased ops
	 * and break the log's total order. Never moves the clock backward — a
	 * timestamp at or before the current state is a no-op, preserving the
	 * monotonicity guarantee of `now()`.
	 *
	 * Inputs with logical > MAX_LOGICAL are normalized deterministically by
	 * carrying the excess into wallTime, so the adopted state always leaves room
	 * for the next increment inside the serializable range.
	 */
	advanceTo(ts: HLCTimestamp): void {
		this.observed = true
		this.raiseTo(ts)
	}

	/**
	 * Start from the newest timestamp a device had seen before it was restarted.
	 *
	 * Like {@link advanceTo}, every later `now()` sorts after `ts`. Unlike it, the clock still
	 * counts as a cold start for {@link receive}: a stored timestamp says nothing about
	 * whether this device's physical clock is right today, so it must not make the clock
	 * refuse remote timestamps before a reference offset is known.
	 *
	 * @param ts - The newest timestamp the device's own log holds
	 */
	restore(ts: HLCTimestamp): void {
		this.raiseTo(ts)
	}

	/**
	 * Move this clock to `ts`, also backwards.
	 *
	 * Only after a timestamp rebase: every operation this clock had stamped later than `ts`
	 * was just re-stamped below it, so nothing carries the later times any more. Without it a
	 * clock that once ran ahead would go on stamping new writes in the future, and a server
	 * would refuse each of them until real time caught up.
	 *
	 * @param ts - The newest timestamp left in the log after the rebase
	 */
	resetTo(ts: HLCTimestamp): void {
		this.wallTime = 0
		this.logical = 0
		this.raiseTo(ts)
	}

	/** The wall time of the newest timestamp issued or adopted; 0 for a fresh clock. */
	currentWallTime(): number {
		return this.wallTime
	}

	private raiseTo(ts: HLCTimestamp): void {
		// Deterministic normalization: adopting given values verbatim could plant
		// an unserializable logical counter inside the clock.
		const normalized: HLCTimestamp = {
			wallTime: ts.wallTime + Math.floor(ts.logical / LOGICAL_MODULUS),
			logical: ts.logical % LOGICAL_MODULUS,
			nodeId: ts.nodeId,
		}
		const current: HLCTimestamp = {
			wallTime: this.wallTime,
			logical: this.logical,
			nodeId: this.nodeId,
		}
		if (HybridLogicalClock.compare(normalized, current) > 0) {
			this.wallTime = normalized.wallTime
			this.logical = normalized.logical
		}
	}

	/**
	 * Carry the logical counter into wallTime when an increment pushed it past
	 * MAX_LOGICAL. Bumping wallTime by 1ms keeps the timestamp strictly greater
	 * than everything issued before (monotonicity) while keeping the logical
	 * counter inside the 5-digit slot the serialized form depends on.
	 */
	private carryLogicalOverflow(): void {
		if (this.logical > MAX_LOGICAL) {
			this.wallTime += 1
			this.logical = 0
		}
	}

	/**
	 * Compare two timestamps. Returns negative if a < b, positive if a > b, zero if equal.
	 * Total order: wallTime first, then logical, then nodeId (lexicographic).
	 */
	static compare(a: HLCTimestamp, b: HLCTimestamp): number {
		if (a.wallTime !== b.wallTime) return a.wallTime - b.wallTime
		if (a.logical !== b.logical) return a.logical - b.logical
		if (a.nodeId < b.nodeId) return -1
		if (a.nodeId > b.nodeId) return 1
		return 0
	}

	/**
	 * Serialize an HLC timestamp to a string that sorts lexicographically.
	 * Format: zero-padded wallTime:logical:nodeId
	 *
	 * @throws {InvalidTimestampError} If wallTime does not fit 15 digits or
	 * logical does not fit 5 digits (or either is negative/non-integer). Such a
	 * value would overflow its zero-padded slot and the serialized string would
	 * no longer sort in the same order as {@link HybridLogicalClock.compare} —
	 * silently corrupting every LWW comparison on stored `_version` columns.
	 * Internal clocks can no longer produce such values (the logical counter
	 * carries into wallTime); this guards against hand-built timestamps.
	 */
	static serialize(ts: HLCTimestamp): string {
		if (
			!Number.isInteger(ts.wallTime) ||
			ts.wallTime < 0 ||
			ts.wallTime >= WALL_TIME_LIMIT ||
			!Number.isInteger(ts.logical) ||
			ts.logical < 0 ||
			ts.logical > MAX_LOGICAL
		) {
			throw new InvalidTimestampError(
				`Cannot serialize HLC timestamp (wallTime=${ts.wallTime}, logical=${ts.logical}): wallTime must be an integer in [0, 10^15) and logical an integer in [0, ${MAX_LOGICAL}]. Values outside these ranges overflow the zero-padded serialized form, which must sort lexicographically identically to HybridLogicalClock.compare.`,
				ts.wallTime,
				ts.logical,
			)
		}
		const wall = ts.wallTime.toString().padStart(15, '0')
		const log = ts.logical.toString().padStart(5, '0')
		return `${wall}:${log}:${ts.nodeId}`
	}

	/**
	 * Deserialize an HLC timestamp from its serialized string form.
	 *
	 * @throws {InvalidTimestampError} If the string has fewer than three `:`-separated parts.
	 */
	static deserialize(s: string): HLCTimestamp {
		const parts = s.split(':')
		if (parts.length < 3) {
			throw new InvalidTimestampError(
				`Invalid HLC timestamp string: "${s}". Expected the "wallTime:logical:nodeId" form produced by HybridLogicalClock.serialize.`,
				Number.NaN,
				Number.NaN,
			)
		}
		return {
			wallTime: Number.parseInt(parts[0] ?? '0', 10),
			logical: Number.parseInt(parts[1] ?? '0', 10),
			// nodeId may contain colons, so rejoin remaining parts
			nodeId: parts.slice(2).join(':'),
		}
	}

	/**
	 * Reports drift between the HLC and (reference-corrected) physical time.
	 * Reporting only: local timestamp generation is never blocked, because the
	 * user's data always outranks the quality of its timestamps.
	 */
	private checkDrift(physicalTime: number): void {
		const drift = this.wallTime - this.effectiveTime(physicalTime)
		if (drift > DRIFT_ERROR_MS) {
			this.onDriftError?.(drift)
			return
		}
		if (drift > DRIFT_WARN_MS) {
			this.onDriftWarning?.(drift)
		}
	}
}

/** The longest a Node timer can wait; a longer one would fire at once. */
const MAX_TIMER_MS = 2 ** 31 - 1

/** A time limit that can be made shorter while others wait on it, never longer. */
export class Deadline {
	/** Resolves when the time is up. */
	readonly elapsed: Promise<void>
	/** Aborts when the time is up. */
	readonly signal: AbortSignal
	private readonly controller = new AbortController()
	private timer: ReturnType<typeof setTimeout> | undefined
	private endsAt = Number.POSITIVE_INFINITY
	private shortest = Number.POSITIVE_INFINITY

	constructor(timeoutMs: number) {
		this.signal = this.controller.signal
		this.elapsed = new Promise((resolve) => {
			this.signal.addEventListener('abort', () => resolve(), { once: true })
		})
		this.bringForward(timeoutMs)
	}

	/** The shortest limit asked for so far. */
	get timeoutMs(): number {
		return this.shortest
	}

	/** End `timeoutMs` from now at the latest. Does nothing when it ends sooner already. */
	bringForward(timeoutMs: number): void {
		this.shortest = Math.min(this.shortest, timeoutMs)
		const endsAt = performance.now() + timeoutMs
		if (endsAt >= this.endsAt) return
		this.endsAt = endsAt
		clearTimeout(this.timer)
		this.timer = setTimeout(() => this.controller.abort(), Math.min(timeoutMs, MAX_TIMER_MS))
	}

	/** Drop the timer: nobody waits any more. */
	cancel(): void {
		clearTimeout(this.timer)
	}
}

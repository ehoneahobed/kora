import { InvalidServerConfigError } from '../server/server-config-error'

/** Default of `fullDownloads.maxConcurrent`. */
export const DEFAULT_MAX_FULL_DOWNLOADS = 4
/** Default of `fullDownloads.maxPerStore` on a server that hosts several stores. */
export const DEFAULT_MAX_FULL_DOWNLOADS_PER_STORE = 2

/**
 * How many full downloads run at once. A full download is what a new device gets, or one whose
 * access rules or grants changed, when it takes more than one page; everything else (ordinary
 * sync, small downloads) never waits. The rest wait in turn, stores taking turns with each other,
 * and a device that is slow to store a page lets the next one in.
 */
export interface FullDownloadLimits {
	/** Most full downloads the server sends at once, over every store it hosts. */
	readonly maxConcurrent?: number
	/** Most full downloads one store sends at once. */
	readonly maxPerStore?: number
}

/** A turn to send a full download. */
export interface DownloadTurn {
	/** Give the turn to the next in line. Safe to call again. */
	release(): void
}

/** One store's place in the line for turns. */
export interface StoreDownloadTurns {
	/**
	 * Wait for a turn.
	 *
	 * @param signal - Leaves the line when aborted (the session closed)
	 * @returns The turn, or null when `signal` was aborted first
	 */
	take(signal: AbortSignal): Promise<DownloadTurn | null>
	/** Whether a download is waiting for a turn that this store's are holding up. */
	contended(): boolean
}

interface Waiting {
	give(turn: DownloadTurn): void
}

interface StoreLine {
	running: number
	readonly waiting: Waiting[]
}

/**
 * Turns for full downloads: a bounded number run at once, over the whole server and per store,
 * and the rest wait. Turns go round the stores that have someone waiting, and first come first
 * served within one, so a store with a hundred new devices delays another store's one new
 * device by at most one round. Only full downloads take turns: ordinary sync never does.
 */
export class DownloadTurns {
	private readonly maxConcurrent: number
	private readonly maxPerStore: number
	/** Stores in the order of their next turn: one that was just served goes last. */
	private readonly lines = new Map<string, StoreLine>()
	private running = 0

	constructor(
		limits: FullDownloadLimits = {},
		creator: 'createProductionServer' | 'createSharedServer' = 'createProductionServer',
	) {
		this.maxConcurrent = positive(
			limits.maxConcurrent ?? DEFAULT_MAX_FULL_DOWNLOADS,
			'fullDownloads.maxConcurrent',
			creator,
		)
		this.maxPerStore = positive(
			limits.maxPerStore ?? this.maxConcurrent,
			'fullDownloads.maxPerStore',
			creator,
		)
	}

	/** The turns of one store. */
	forStore(id: string): StoreDownloadTurns {
		return {
			take: (signal) => this.take(id, signal),
			contended: () => this.contended(id),
		}
	}

	private take(id: string, signal: AbortSignal): Promise<DownloadTurn | null> {
		if (signal.aborted) return Promise.resolve(null)
		return new Promise((resolve) => {
			const line = this.lines.get(id) ?? { running: 0, waiting: [] }
			this.lines.set(id, line)
			const leave = (): void => {
				const at = line.waiting.indexOf(waiting)
				if (at >= 0) line.waiting.splice(at, 1)
				this.forget(id, line)
				resolve(null)
			}
			const waiting: Waiting = {
				give: (turn) => {
					signal.removeEventListener('abort', leave)
					resolve(turn)
				},
			}
			signal.addEventListener('abort', leave, { once: true })
			line.waiting.push(waiting)
			this.next()
		})
	}

	private contended(id: string): boolean {
		// A store at its own limit holds up only its own line; a full server holds up everyone.
		if ((this.lines.get(id)?.waiting.length ?? 0) > 0) return true
		if (this.running < this.maxConcurrent) return false
		return [...this.lines.values()].some((line) => line.waiting.length > 0)
	}

	private next(): void {
		while (this.running < this.maxConcurrent) {
			const found = [...this.lines].find(
				([, line]) => line.waiting.length > 0 && line.running < this.maxPerStore,
			)
			if (!found) return
			const [id, line] = found
			const waiting = line.waiting.shift()
			if (!waiting) return
			this.lines.delete(id)
			this.lines.set(id, line)
			line.running += 1
			this.running += 1
			let held = true
			waiting.give({
				release: () => {
					if (!held) return
					held = false
					line.running -= 1
					this.running -= 1
					this.forget(id, line)
					this.next()
				},
			})
		}
	}

	private forget(id: string, line: StoreLine): void {
		if (line.running === 0 && line.waiting.length === 0) this.lines.delete(id)
	}
}

function positive(
	value: number,
	option: string,
	creator: 'createProductionServer' | 'createSharedServer',
): number {
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new InvalidServerConfigError(option, value, 'a whole number of at least 1', creator)
	}
	return value
}

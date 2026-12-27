import { AsyncLocalStorage } from 'node:async_hooks'
import type { SyncMessage, SyncTransport } from '@korajs/sync'
import type { KoraSyncServer } from '../../../packages/server/src/index'
import { createServerTransportPair } from '../../../packages/server/src/internal'

/*
 * One process with a server and several devices, each with its own wall clock: whose code is
 * running decides what `Date.now()` answers.
 */

/** A device's (or the server's) surroundings: how wrong its clock is, and its line. */
export interface World {
	/** Its wall clock minus the true time. */
	offset: number
	line: Line | null
}

/** The connection of a device to the server, which tests cut and mend. */
export interface Line {
	up: boolean
	connects: number
	server: KoraSyncServer
	cut: () => void
	/** Died unnoticed: the changes the device sends arrive nowhere. */
	dead?: boolean
	/** How many batches of changes were sent into a dead line. */
	swallowed?: number
	/** What the server sends does not arrive. */
	deaf?: boolean
}

export const world = new AsyncLocalStorage<World>()
export const SERVER_WORLD: World = { offset: 0, line: null }

/** The process's own clock, for deadlines of the test itself. */
export const realNow = Date.now

const realMonotonic = performance.now.bind(performance)
let elapsed = 0
let awake = 0

/**
 * Let true time pass at once, for everybody. The devices sleep meanwhile: their monotonic
 * clocks stand still, as they do on a phone.
 */
export function sleepAll(ms: number): void {
	elapsed += ms
}

/** Let true time pass at once while every device is awake: monotonic clocks run too. */
export function passAll(ms: number): void {
	elapsed += ms
	awake += ms
}

/** The true time. */
export function trueNow(): number {
	return realNow() + elapsed
}

/** Give each world its own `Date.now()`, and all of them {@link passAll}. Returns the way back. */
export function installClocks(): () => void {
	Date.now = () => trueNow() + (world.getStore()?.offset ?? 0)
	performance.now = () => realMonotonic() + awake
	return () => {
		Date.now = realNow
		performance.now = realMonotonic
		resetClocks()
	}
}

/** Start again at the true time of the process. The monotonic clocks never go back. */
export function resetClocks(): void {
	elapsed = 0
	SERVER_WORLD.offset = 0
}

/** Connects the device whose world it was made in to the server at the end of its line. */
export class LineTransport implements SyncTransport {
	private inner: ReturnType<typeof createServerTransportPair>['client'] | null = null
	private onMsg: (m: SyncMessage) => void = () => {}
	private onCls: (r: string) => void = () => {}
	private readonly device: World
	private readonly line: Line

	constructor() {
		const device = world.getStore()
		if (!device?.line) throw new Error('a transport is made in the world of a device')
		this.device = device
		this.line = device.line
	}

	async connect(): Promise<void> {
		this.line.connects++
		await new Promise((resolve) => setTimeout(resolve, 1))
		if (!this.line.up) throw new Error('no line')
		const pair = createServerTransportPair()
		this.inner = pair.client
		const mine = (): boolean => this.inner === pair.client
		pair.client.onMessage((m) => {
			if (mine() && !this.line.deaf) world.run(this.device, () => this.onMsg(m))
		})
		pair.client.onClose((r) => {
			if (mine()) world.run(this.device, () => this.onCls(r))
		})
		this.line.cut = () => {
			if (!mine()) return
			this.inner = null
			world.run(SERVER_WORLD, () => void pair.client.disconnect())
			world.run(this.device, () => this.onCls('the line was cut'))
		}
		world.run(SERVER_WORLD, () => this.line.server.handleConnection(pair.server))
	}
	async disconnect(): Promise<void> {
		const inner = this.inner
		this.inner = null
		await world.run(SERVER_WORLD, () => inner?.disconnect())
	}
	send(message: SyncMessage): void {
		const inner = this.inner
		if (!inner) throw new Error('not connected')
		if (this.line.dead && message.type === 'operation-batch' && message.operations.length > 0) {
			this.line.swallowed = (this.line.swallowed ?? 0) + 1
			return
		}
		world.run(SERVER_WORLD, () => inner.send(message))
	}
	onMessage(h: (m: SyncMessage) => void): void {
		this.onMsg = h
	}
	onClose(h: (r: string) => void): void {
		this.onCls = h
	}
	onError(): void {}
	isConnected(): boolean {
		return this.inner?.isConnected() ?? false
	}
}

/** A small seeded generator (mulberry32): the same seed gives the same history. */
export function generator(seed: number): () => number {
	let state = seed >>> 0
	return () => {
		state = (state + 0x6d2b79f5) >>> 0
		let z = state
		z = Math.imul(z ^ (z >>> 15), z | 1)
		z ^= z + Math.imul(z ^ (z >>> 7), z | 61)
		return ((z ^ (z >>> 14)) >>> 0) / 4294967296
	}
}

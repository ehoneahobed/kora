import { SyncError } from '@korajs/core'
import type { SyncMessage } from '@korajs/sync'
import { JsonMessageSerializer } from '@korajs/sync'
import type { MessageSerializer } from '@korajs/sync'
import type {
	ServerCloseHandler,
	ServerErrorHandler,
	ServerMessageHandler,
	ServerTransport,
} from './server-transport'

/** WebSocket ready states (mirrors ws constants) */
const WS_OPEN = 1

/**
 * Default interval between WebSocket pings, in ms (SRV-6, LMS #12). Inside the 30-120 s
 * idle windows of carrier NATs, so an idle connection stays mapped, and long enough
 * that a ping rarely wakes a phone's radio on its own.
 */
export const DEFAULT_WS_HEARTBEAT_INTERVAL_MS = 25_000
/** Pings that may go unanswered before the connection is declared dead. */
export const DEFAULT_WS_MAX_MISSED_PONGS = 2
/**
 * Default ceiling on bytes queued for one client and not yet written to the network
 * (32 MiB). Past it the client is too slow (or gone) and the connection is closed
 * instead of growing server memory without bound. The delivery stream itself pauses
 * far below this (backpressure); the ceiling only catches what bypasses it.
 */
export const DEFAULT_WS_MAX_BUFFERED_BYTES = 32 * 1024 * 1024
/**
 * Default largest frame before a handshake is accepted (1 MiB, the same as the largest
 * HTTP request body). A handshake names every device whose writes the client has seen
 * (about 46 bytes each), its scope and its query views: 500 views take 40 to 100 KiB, and
 * ten thousand devices about 550 KiB.
 */
export const DEFAULT_MAX_HANDSHAKE_BYTES = 1024 * 1024
/** Close code for a frame larger than this endpoint takes. */
const CLOSE_CODE_MESSAGE_TOO_BIG = 1009
/** Close code for a connection that missed its pongs or overflowed its send buffer. */
const CLOSE_CODE_GOING_AWAY = 1001
/** Most UTF-8 bytes a WebSocket close frame has room for beside its code. */
const MAX_CLOSE_REASON_BYTES = 123

/**
 * Minimal interface for a ws.WebSocket instance.
 * Allows dependency injection for testing without importing ws directly.
 */
export interface WsWebSocket {
	readyState: number
	send(data: string | Uint8Array, callback?: (err?: Error) => void): void
	close(code?: number, reason?: string): void
	on(event: string, listener: (...args: unknown[]) => void): void
	removeAllListeners(): void
	/** Send a ping frame (ws). Without it, no liveness probing happens. */
	ping?(data?: string): void
	/** Destroy the socket at once, emitting `close` (ws). Falls back to `close()`. */
	terminate?(): void
	/** Bytes queued and not yet written to the network (ws). */
	readonly bufferedAmount?: number
}

/**
 * Options for WsServerTransport.
 */
export interface WsServerTransportOptions {
	/** Message serializer. Defaults to JsonMessageSerializer. */
	serializer?: MessageSerializer
	/**
	 * Interval between WebSocket pings, in ms (SRV-6). A connection that leaves
	 * `maxMissedPongs` pings in a row unanswered (and sends nothing else meanwhile) is
	 * terminated, which runs Kora's normal close path. Defaults to 25 seconds; 0
	 * disables probing. Keep it at 15 seconds or more on mobile networks.
	 */
	heartbeatIntervalMs?: number
	/** Unanswered pings before the connection is terminated. Defaults to 2. */
	maxMissedPongs?: number
	/**
	 * Bytes that may be queued for this client before it is disconnected as a slow
	 * consumer. Defaults to 32 MiB; 0 disables the ceiling.
	 */
	maxBufferedBytes?: number
	/**
	 * Largest frame, in bytes, taken until the session accepts the client's handshake; a
	 * larger one closes the connection (1009) without being decoded. Defaults to no limit
	 * of its own (the WebSocket server's `maxPayload` applies throughout).
	 */
	maxHandshakeBytes?: number
	/** Called when a connection is closed for a frame above `maxHandshakeBytes`. */
	onHandshakeTooLarge?: () => void
}

/**
 * Server-side transport wrapping a ws.WebSocket connection.
 * Created for each incoming client connection.
 *
 * It probes liveness with WebSocket pings (both the standalone server and
 * `createProductionServer` create their connections through it), so a half-open
 * connection, a peer that vanished without a FIN, is detected and closed instead of
 * holding a session forever.
 */
export class WsServerTransport implements ServerTransport {
	private readonly ws: WsWebSocket
	private readonly serializer: MessageSerializer
	private messageHandler: ServerMessageHandler | null = null
	private closeHandler: ServerCloseHandler | null = null
	private errorHandler: ServerErrorHandler | null = null
	private readonly maxMissedPongs: number
	private readonly maxBufferedBytes: number
	private heartbeatTimer: ReturnType<typeof setInterval> | null = null
	private missedPongs = 0
	/** Pings sent, and who waits for the answer to which. Pongs come in the order of the pings. */
	private pings = 0
	private readonly awaitingPong: Array<{ readonly ping: number; readonly callback: () => void }> =
		[]
	private terminated = false
	/** The frame limit in force until the handshake is accepted; null: none (any more). */
	private handshakeLimit: number | null
	/** Gives the socket back the `maxPayload` it was created with. */
	private restoreSocketLimit: () => void = () => {}
	private readonly onHandshakeTooLarge: (() => void) | undefined

	constructor(ws: WsWebSocket, options?: WsServerTransportOptions) {
		this.ws = ws
		this.serializer = options?.serializer ?? new JsonMessageSerializer()
		this.maxMissedPongs = Math.max(1, options?.maxMissedPongs ?? DEFAULT_WS_MAX_MISSED_PONGS)
		this.maxBufferedBytes = options?.maxBufferedBytes ?? DEFAULT_WS_MAX_BUFFERED_BYTES
		this.handshakeLimit = options?.maxHandshakeBytes ?? null
		this.onHandshakeTooLarge = options?.onHandshakeTooLarge
		if (this.handshakeLimit !== null) {
			this.restoreSocketLimit = lowerMaxPayload(ws, this.handshakeLimit)
		}
		this.setupListeners()
		this.startHeartbeat(options?.heartbeatIntervalMs ?? DEFAULT_WS_HEARTBEAT_INTERVAL_MS)
	}

	send(message: SyncMessage): void {
		if (this.ws.readyState !== WS_OPEN) {
			throw new SyncError('Cannot send message: WebSocket is not open', {
				readyState: this.ws.readyState,
				messageType: message.type,
			})
		}

		const encoded = this.serializer.encode(message)
		this.ws.send(encoded)
		if (this.maxBufferedBytes > 0 && this.bufferedAmount() > this.maxBufferedBytes) {
			// The client is not reading (or reads far slower than the server writes).
			// Disconnect it rather than buffer without bound; it resumes from its
			// delivery watermark on reconnect, so nothing is lost.
			this.terminate('slow consumer: send buffer exceeded')
		}
	}

	onMessage(handler: ServerMessageHandler): void {
		this.messageHandler = handler
	}

	onClose(handler: ServerCloseHandler): void {
		this.closeHandler = handler
	}

	onError(handler: ServerErrorHandler): void {
		this.errorHandler = handler
	}

	isConnected(): boolean {
		return this.ws.readyState === WS_OPEN
	}

	close(code?: number, reason?: string): void {
		this.stopHeartbeat()
		this.ws.close(code ?? 1000, closeReason(reason ?? 'server closing'))
	}

	bufferedAmount(): number {
		const amount = this.ws.bufferedAmount
		return typeof amount === 'number' && Number.isFinite(amount) ? amount : 0
	}

	/**
	 * Asks with a ping: the client's WebSocket answers it by itself, and after everything that was
	 * sent before it, for a connection keeps its order.
	 */
	whenReceived(callback: () => void): boolean {
		if (typeof this.ws.ping !== 'function' || this.ws.readyState !== WS_OPEN) return false
		try {
			this.ping()
		} catch {
			// The socket is dying; its close settles everything.
			return true
		}
		this.awaitingPong.push({ ping: this.pings, callback })
		return true
	}

	/** Numbered, so that an answer to an earlier ping is not taken for one to a later. */
	private ping(): void {
		this.pings += 1
		this.ws.ping?.(String(this.pings))
	}

	private receivedPong(data: unknown): void {
		this.missedPongs = 0
		const answered = Number.parseInt(String(data ?? ''), 10)
		while (this.awaitingPong[0] && this.awaitingPong[0].ping <= answered) {
			this.awaitingPong.shift()?.callback()
		}
	}

	handshakeAccepted(): void {
		this.handshakeLimit = null
		this.restoreSocketLimit()
	}

	/**
	 * Ping every `intervalMs`; terminate once `maxMissedPongs` pings in a row went
	 * unanswered. A pong or any inbound message proves the peer alive.
	 */
	private startHeartbeat(intervalMs: number): void {
		if (intervalMs <= 0 || typeof this.ws.ping !== 'function') return
		this.heartbeatTimer = setInterval(() => {
			if (this.ws.readyState !== WS_OPEN) {
				this.stopHeartbeat()
				return
			}
			if (this.missedPongs >= this.maxMissedPongs) {
				this.terminate('heartbeat timeout: no pong')
				return
			}
			this.missedPongs += 1
			try {
				this.ping()
			} catch {
				// A ping on a dying socket throws; the next tick (or its close) settles it.
			}
		}, intervalMs)
		// A heartbeat must never keep a Node process alive on its own.
		;(this.heartbeatTimer as { unref?: () => void }).unref?.()
	}

	private stopHeartbeat(): void {
		if (this.heartbeatTimer !== null) {
			clearInterval(this.heartbeatTimer)
			this.heartbeatTimer = null
		}
	}

	/**
	 * Drop the connection at once. ws emits `close` from `terminate()`, which runs
	 * Kora's normal close path (session, relays and side channels are released).
	 */
	private terminate(reason: string): void {
		if (this.terminated) return
		this.terminated = true
		this.stopHeartbeat()
		if (typeof this.ws.terminate === 'function') {
			this.ws.terminate()
		} else {
			this.ws.close(CLOSE_CODE_GOING_AWAY, reason)
		}
	}

	private setupListeners(): void {
		this.ws.on('message', (data: unknown) => {
			this.missedPongs = 0
			try {
				if (
					typeof data !== 'string' &&
					!(data instanceof Uint8Array) &&
					!(data instanceof ArrayBuffer)
				) {
					throw new SyncError('Unsupported WebSocket payload type', {
						payloadType: typeof data,
					})
				}

				const frameBytes = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength
				// The socket refuses such a frame itself where its limit could be lowered; this
				// holds for any other socket, before the cost of parsing.
				if (this.handshakeLimit !== null && frameBytes > this.handshakeLimit) {
					this.onHandshakeTooLarge?.()
					this.close(CLOSE_CODE_MESSAGE_TOO_BIG, 'handshake too large')
					throw new SyncError('A frame before the handshake was too large', {
						frameBytes,
						maxHandshakeBytes: this.handshakeLimit,
					})
				}
				const decoded = this.serializer.decode(data)
				this.messageHandler?.(decoded, frameBytes)
			} catch (err) {
				this.errorHandler?.(err instanceof Error ? err : new Error(String(err)))
			}
		})

		this.ws.on('pong', (data: unknown) => this.receivedPong(data))

		this.ws.on('close', (code: unknown, reason: unknown) => {
			this.stopHeartbeat()
			this.closeHandler?.(Number(code) || 1006, String(reason || 'connection closed'))
		})

		this.ws.on('error', (err: unknown) => {
			if (
				this.handshakeLimit !== null &&
				err instanceof Error &&
				Reflect.get(err, 'code') === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH'
			) {
				this.onHandshakeTooLarge?.()
			}
			this.errorHandler?.(err instanceof Error ? err : new Error(String(err)))
		})
	}
}

/**
 * Lower what a `ws` socket buffers for one message, inflated size included, and return how
 * to undo it. `ws` has no public setting per connection (`maxPayload` belongs to the whole
 * server), so this sets the receiver's own fields when they are there, and does nothing for
 * a socket that has none: the transport's own check still refuses the frame, only later.
 */
function lowerMaxPayload(ws: WsWebSocket, limit: number): () => void {
	const receiver = objectAt(ws, '_receiver')
	const inflater = objectAt(objectAt(receiver, '_extensions'), 'permessage-deflate')
	const undo: Array<() => void> = []
	for (const target of [receiver, inflater]) {
		const configured: unknown = target ? Reflect.get(target, '_maxPayload') : undefined
		// 0 is no limit to ws.
		if (!target || typeof configured !== 'number') continue
		if (configured > 0 && configured <= limit) continue
		Reflect.set(target, '_maxPayload', limit)
		undo.push(() => Reflect.set(target, '_maxPayload', configured))
	}
	return () => {
		for (const restore of undo.splice(0)) restore()
	}
}

function objectAt(holder: object | null, key: string): object | null {
	const value: unknown = holder ? Reflect.get(holder, key) : null
	return typeof value === 'object' && value !== null ? value : null
}

/**
 * A close reason cut to what a close frame holds. `ws` throws on a longer one and leaves the
 * socket open, and a reason can be any error's message (a database error quotes its whole query).
 */
function closeReason(reason: string): string {
	if (Buffer.byteLength(reason) <= MAX_CLOSE_REASON_BYTES) return reason
	let cut = ''
	let bytes = 0
	for (const character of reason) {
		bytes += Buffer.byteLength(character)
		if (bytes > MAX_CLOSE_REASON_BYTES) break
		cut += character
	}
	return cut
}

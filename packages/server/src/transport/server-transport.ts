import type { SyncMessage } from '@korajs/sync'

/**
 * Handler for incoming sync messages on the server side.
 */
/**
 * Handles one decoded message. `frameBytes`: the size of the frame it came in, when the
 * transport knows it (the session bounds what it holds queued with it).
 */
export type ServerMessageHandler = (message: SyncMessage, frameBytes?: number) => void

/**
 * Handler for connection close events on the server side.
 */
export type ServerCloseHandler = (code: number, reason: string) => void

/**
 * Handler for transport errors on the server side.
 */
export type ServerErrorHandler = (error: Error) => void

/**
 * Server-side transport interface. Unlike SyncTransport (client-side),
 * the server does not connect outward — it receives connections.
 * Each ServerTransport represents one already-established client connection.
 */
export interface ServerTransport {
	/** Send a sync message to the connected client */
	send(message: SyncMessage): void

	/** Register a handler for incoming messages from the client */
	onMessage(handler: ServerMessageHandler): void

	/** Register a handler for connection close events */
	onClose(handler: ServerCloseHandler): void

	/** Register a handler for transport errors */
	onError(handler: ServerErrorHandler): void

	/** Returns true if the transport connection is active */
	isConnected(): boolean

	/** Close the connection to the client */
	close(code?: number, reason?: string): void

	/**
	 * Bytes queued for the client but not yet written to the network. The delivery
	 * stream pauses while this is above its high-water mark (backpressure), so a slow
	 * client cannot make the server buffer its whole backlog. Optional: transports
	 * that cannot tell are treated as always drained.
	 */
	bufferedAmount?(): number

	/**
	 * Call `callback` once the client's end of the connection has received everything sent so
	 * far. That is not an acknowledgment: the client may still have to store it. It tells a
	 * message that is lost from one that is on its way over a slow line, which only then is sent
	 * again. Optional: without it, or when it returns false, only the time since the message was
	 * sent decides.
	 *
	 * @returns Whether `callback` will be called (or the connection ends)
	 */
	whenReceived?(callback: () => void): boolean

	/**
	 * The session is about to accept this client's handshake. A transport that holds
	 * strangers to a smaller frame takes full-size ones from here on. Optional: called
	 * once, before the response is sent, so the client's first upload is never refused.
	 */
	handshakeAccepted?(): void
}

/** WebSocket close code for a server that is going away and will be back ("service restart"). */
export const CLOSE_CODE_SERVICE_RESTART = 1012

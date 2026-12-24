import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'

/** A fixed answer: the same bytes to everyone, so it tells nothing about what the server holds. */
export interface PlainAnswer {
	readonly status: number
	readonly reason: string
	readonly headers: Readonly<Record<string, string>>
	readonly body: string
}

/** What a missing path answers. */
export const NOT_FOUND_ANSWER: PlainAnswer = {
	status: 404,
	reason: 'Not Found',
	headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
	body: 'Not Found',
}

/**
 * Send a fixed answer. The request's body, if any, is not waited for: past this answer the
 * connection is closed when one was announced.
 */
export function sendPlainAnswer(
	req: IncomingMessage,
	res: ServerResponse,
	answer: PlainAnswer,
): void {
	const hasBody =
		req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) > 0
	res.writeHead(answer.status, answer.reason, {
		...answer.headers,
		'Content-Length': String(Buffer.byteLength(answer.body)),
		...(hasBody ? { Connection: 'close' } : {}),
	})
	res.end(req.method === 'HEAD' ? undefined : answer.body)
	req.resume()
}

/** Answer as a path that does not exist. */
export function answerNotFound(req: IncomingMessage, res: ServerResponse): void {
	sendPlainAnswer(req, res, NOT_FOUND_ANSWER)
}

/**
 * Refuse a WebSocket upgrade with a real HTTP answer, then close. Node hands the raw socket to the
 * upgrade listener with no error handler on it: a client that is already gone would otherwise
 * crash the process with an uncaught `ECONNRESET`.
 */
export function refuseUpgrade(socket: Duplex, answer: PlainAnswer): void {
	socket.on('error', () => socket.destroy())
	const headers = Object.entries({
		...answer.headers,
		'Content-Length': String(Buffer.byteLength(answer.body)),
		Connection: 'close',
	})
	socket.end(
		`HTTP/1.1 ${answer.status} ${answer.reason}\r\n${headers
			.map(([name, value]) => `${name}: ${value}\r\n`)
			.join('')}\r\n${answer.body}`,
	)
	// `end` closes our half only; the peer has nothing more to say to us.
	socket.once('finish', () => socket.destroy())
}

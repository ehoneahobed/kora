import { once } from 'node:events'
import { connect } from 'node:net'
import type { Operation } from '@korajs/core'
import {
	type HandshakeMessage,
	JsonMessageSerializer,
	SYNC_PROTOCOL_VERSION,
	type SyncMessage,
} from '@korajs/sync'
import { WebSocket } from 'ws'
import type { AuthProvider } from '../../src/types'

/** One request written byte for byte. Resolves with everything the server sent back. */
export function rawRequest(port: number, lines: string[], body = ''): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = connect(port, '127.0.0.1', () => {
			const closing = lines.some((line) => /^connection:/i.test(line)) ? [] : ['Connection: close']
			socket.write(`${[...lines, ...closing].join('\r\n')}\r\n\r\n${body}`)
		})
		let reply = ''
		socket.setEncoding('utf8')
		socket.on('data', (chunk) => {
			reply += chunk
		})
		socket.on('error', reject)
		socket.on('close', () => resolve(reply))
	})
}

/** The reply without its `Date`, the one header that differs between two equal answers. */
export const withoutDate = (reply: string): string => reply.replace(/^Date: .*\r\n/m, '')

export interface Reply {
	readonly status: number
	readonly headers: Record<string, string>
	readonly body: string
}

/** A request for one host name of a server on this machine. */
export async function request(
	port: number,
	host: string,
	path: string,
	options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Reply> {
	const body = options.body ?? ''
	const raw = await rawRequest(
		port,
		[
			`${options.method ?? 'GET'} ${path} HTTP/1.1`,
			`Host: ${host}`,
			...Object.entries(options.headers ?? {}).map(([name, value]) => `${name}: ${value}`),
			...(body ? ['Content-Type: application/json', `Content-Length: ${body.length}`] : []),
		],
		body,
	)
	const [head = '', ...rest] = raw.split('\r\n\r\n')
	const [statusLine = '', ...headerLines] = head.split('\r\n')
	const headers = Object.fromEntries(
		headerLines.map((line) => {
			const colon = line.indexOf(':')
			return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()]
		}),
	)
	const sent = rest.join('\r\n\r\n')
	return {
		status: Number(statusLine.split(' ')[1]),
		headers,
		body: headers['transfer-encoding'] === 'chunked' ? joinChunks(sent) : sent,
	}
}

/** The body of a chunked reply (ASCII: a chunk's size is its length). */
function joinChunks(sent: string): string {
	let body = ''
	let rest = sent
	for (;;) {
		const line = rest.indexOf('\r\n')
		const size = Number.parseInt(rest.slice(0, line), 16)
		if (!(size > 0)) return body
		body += rest.slice(line + 2, line + 2 + size)
		rest = rest.slice(line + 2 + size + 2)
	}
}

export const upgradeLines = (target: string, hosts: string[]): string[] => [
	`GET ${target} HTTP/1.1`,
	...hosts.map((host) => `Host: ${host}`),
	'Connection: Upgrade',
	'Upgrade: websocket',
	'Sec-WebSocket-Version: 13',
	'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
]

/** Accepts exactly the tokens given: `token -> userId`. */
export function tokenAuth(tokens: Record<string, string>): AuthProvider {
	return {
		async authenticate(token) {
			const userId = tokens[token]
			return userId === undefined ? null : { userId }
		},
	}
}

/** A sync client that speaks the wire protocol itself, so a test sees every message. */
export class WireClient {
	readonly received: SyncMessage[] = []
	readonly closed: Promise<{ code: number }>
	private readonly serializer = new JsonMessageSerializer()
	private waiting: (() => void)[] = []

	private constructor(
		private readonly ws: WebSocket,
		private readonly nodeId: string,
	) {
		this.closed = new Promise((resolve) => ws.once('close', (code) => resolve({ code })))
		ws.on('message', (data: Buffer) => {
			this.received.push(this.serializer.decode(data.toString('utf8')))
			for (const wake of this.waiting.splice(0)) wake()
		})
		ws.once('close', () => {
			for (const wake of this.waiting.splice(0)) wake()
		})
		ws.on('error', () => {})
	}

	/** Connect and send the handshake; does not wait for its answer. */
	static async connect(
		port: number,
		host: string,
		nodeId: string,
		authToken?: string,
		capabilities: Partial<HandshakeMessage> = {},
	): Promise<WireClient> {
		const ws = new WebSocket(`ws://127.0.0.1:${port}/kora-sync`, { headers: { Host: host } })
		const client = new WireClient(ws, nodeId)
		await once(ws, 'open')
		client.send({
			type: 'handshake',
			messageId: `hs-${nodeId}`,
			nodeId,
			versionVector: {},
			schemaVersion: 1,
			protocolVersion: SYNC_PROTOCOL_VERSION,
			...(authToken !== undefined ? { authToken } : {}),
			...capabilities,
		})
		return client
	}

	send(message: SyncMessage): void {
		this.ws.send(this.serializer.encode(message))
	}

	upload(messageId: string, operations: Operation[]): void {
		this.send({
			type: 'operation-batch',
			messageId,
			operations: operations.map((op) => this.serializer.encodeOperation(op)),
			isFinal: true,
			batchIndex: 0,
		})
	}

	/** The first message received that matches, past or future. Null when the socket closed first. */
	async next(matches: (message: SyncMessage) => boolean): Promise<SyncMessage | null> {
		for (;;) {
			const found = this.received.find(matches)
			if (found) return found
			if (this.ws.readyState !== WebSocket.OPEN) return null
			await new Promise<void>((resolve) => this.waiting.push(resolve))
		}
	}

	acknowledged(messageId: string): Promise<SyncMessage | null> {
		return this.next(
			(message) => message.type === 'acknowledgment' && message.acknowledgedMessageId === messageId,
		)
	}

	/** Every record id the server has sent this client. */
	recordIds(): string[] {
		return this.received.flatMap((message) =>
			message.type === 'operation-batch' ? message.operations.map((op) => op.recordId) : [],
		)
	}

	close(): void {
		this.ws.terminate()
	}

	/** Stop reading: the client is there, but answers nothing any more. */
	freeze(): void {
		this.ws.pause()
	}
}
